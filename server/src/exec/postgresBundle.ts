import { budgetUnits, identifyPaperBundle, PaperBundleIntent } from '../choice/bundlePlanner.js';
import { QUALITY_LIMITS } from '../market/quality.js';
import type { LeaseFence } from '../ops/leaseContract.js';
import { lockPostgresFence } from '../ops/postgresLease.js';
import { readLocked } from '../ops/postgresDurableSession.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { completeMandate } from '../ops/tradingMandateContract.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { fromUnits, LEDGER_BALANCE_PROJECTION } from '../portfolio/money.js';
import type { DecisionReport } from '../decision/engine.js';
import { bundleDecision, bundleDecisionSuperseded, bundleExpiredAtCommit, bundleLegEvidenceValid, bundleReceiptDenial,
  type BundleLegReceipt, type PaperBundleReceipt } from './bundleContract.js';
import { VENUE } from './paperOrders.js';
import { settlePostgresEntryUnit, type PostgresBundleLegScope, type PostgresEntryRequest } from './postgresSettlement.js';
import { appendPostgresAudit, lockFinancialTables, requestClockDenial } from './postgresUnit.js';

/**
 * One leg, in plan order. The decision itself is read from the PostgreSQL `decisions` table, never taken from the caller.
 * Like the single-entry port, the gate output and admission are still evaluated by the incumbent SQLite runtime (F6.04).
 */
export interface PostgresBundleLeg extends Omit<PostgresEntryRequest, 'fence' | 'at' | 'actor' | 'report'> {
  /** Open time of the incumbent scanner's last 1h candle for this instrument (source-candle supersession). */
  lastCandleAt: number | undefined;
  /** Pure, synchronous: the full quantity has fresh executable sell depth at `nowTs` (database clock). */
  exitDepthVerified: (qty: number, nowTs: number) => boolean;
  /** Pure, synchronous: the instrument's executable quote is still fresh at `nowTs` (oms.ts quoteAgeOk at commit). */
  quoteFresh: (nowTs: number) => boolean;
}

export interface PostgresBundleRequest {
  fence: LeaseFence;
  /** Execution timestamp; must be within the executable quote-age bound of the database clock. */
  at: number;
  /** Unvalidated plan, parsed here exactly as oms.ts submitPaperBundle parses it. */
  plan: unknown;
  legs: readonly PostgresBundleLeg[];
  /**
   * The canonical gate's per-trade risk budget and remaining open-risk headroom for the first leg (oms.ts derives the
   * same from evaluateRisk). One bundle may never multiply the per-trade budget by its number of legs.
   */
  riskBudget: {
    riskBudget: number; remainingOpenRisk: number;
    /** Bound to the first leg's decision, the policy version it was evaluated under and when, like an authorization. */
    decisionId: string; policyVersion: number; evaluatedAt: number;
  };
}
export type PostgresBundleResult = { ok: true; replayed: boolean; receipt: PaperBundleReceipt } | { ok: false; reason: string };

class BundleDenied extends Error {}
/** Pure form of classifyEntryScope's BINANCE_SPOT rule on the stored decision (no in-memory instrument registry). */
const binanceSpotDecision = (r: DecisionReport) =>
  r.market === 'crypto' && r.venue === 'binance' && /^crypto:binance:[A-Z0-9]+$/.test(r.instrumentId);
const integer = (value: unknown) => postgresInteger(String(value));

/** The committed receipt, verified against the canonical order/position/fill/ledger rows, or null when absent. */
async function committedPostgresBundle(query: PgQuery, bundleId: string, intentHash: string, plan: PaperBundleIntent): Promise<PaperBundleReceipt | null> {
  const [raw] = await query('SELECT * FROM paper_bundle_receipts WHERE bundle_id=$1', [bundleId]);
  if (!raw) return null;
  const row = { thesis_id: String(raw.thesis_id), intent_hash: String(raw.intent_hash), capital_units: integer(raw.capital_units),
    risk_units: integer(raw.risk_units), cost_units: integer(raw.cost_units), planned_loss_units: integer(raw.planned_loss_units) };
  const legs: BundleLegReceipt[] = (await query(`SELECT decision_id, order_id, position_id, cost_units::text AS cost_units,
    planned_loss_units::text AS planned_loss_units FROM paper_bundle_legs WHERE bundle_id=$1 ORDER BY ordinal`, [bundleId])).map(l => ({
    decisionId: String(l.decision_id), orderId: String(l.order_id), positionId: String(l.position_id),
    costUnits: integer(l.cost_units), plannedLossUnits: integer(l.planned_loss_units),
  }));
  const denial = bundleReceiptDenial(row, legs, plan, intentHash);
  if (denial === 'conflict') throw new BundleDenied('BUNDLE_INTENT_CONFLICT');
  if (denial) throw new Error('BUNDLE_RECEIPT_INTEGRITY');
  for (const leg of legs) {
    const [settledRow] = await query(`SELECT o.filled_qty,o.avg_price,o.fees,p.planned_risk FROM orders o JOIN positions p ON p.id=o.position_id
      WHERE o.id=$1 AND p.id=$2 AND o.decision_id=$3 AND p.decision_id=$3 AND o.account=$4 AND p.account=$4
      AND o.venue=$5 AND o.side='BUY' AND o.purpose='ENTRY' AND o.status='FILLED' AND o.instrument=p.instrument`,
    [leg.orderId, leg.positionId, leg.decisionId, PAPER_ACCOUNT, VENUE]);
    const settled = settledRow && { filled_qty: Number(settledRow.filled_qty), avg_price: Number(settledRow.avg_price),
      fees: Number(settledRow.fees), planned_risk: Number(settledRow.planned_risk) };
    const fills = (await query('SELECT qty,price,fee FROM fills WHERE order_id=$1', [leg.orderId]))
      .map(f => ({ qty: Number(f.qty), price: Number(f.price), fee: Number(f.fee) }));
    const debits = (await query('SELECT kind, amount_units::text AS amount_units FROM ledger_entries WHERE ref=$1 AND account=$2',
      [leg.orderId, PAPER_ACCOUNT])).map(d => ({ kind: String(d.kind), amount_units: integer(d.amount_units) }));
    if (!bundleLegEvidenceValid(leg, { settled, fills, debits })) throw new Error('BUNDLE_RECEIPT_INTEGRITY');
  }
  return { bundleId, thesisId: row.thesis_id, capitalUnits: row.capital_units, riskUnits: row.risk_units,
    costUnits: row.cost_units, plannedLossUnits: row.planned_loss_units, legs };
}

/**
 * Isolated PostgreSQL rehearsal port of oms.ts submitPaperBundle (PHOENIX PH04, F1). Not wired to the runtime: SQLite
 * stays the only authoritative writer until the F2 single-writer switch. One transaction holds the engine fence,
 * session, ledger and audit locks while every leg settles through the same entry unit as single entries; any leg
 * refusal, budget overrun or expiry before commit rolls back every leg. A retry of a committed bundle returns its
 * verified receipt. A lost COMMIT acknowledgement poisons the session: reconcile in a new session, never resend blindly.
 */
export class PostgresBundleSettlement {
  constructor(private readonly session: PostgresRehearsalSession) {}

  async settle(request: PostgresBundleRequest): Promise<PostgresBundleResult> {
    if (request.fence.name !== 'engine') throw new Error('Engine lease lost');
    const parsed = PaperBundleIntent.safeParse(request.plan);
    if (!parsed.success) return { ok: false, reason: 'INVALID_BUNDLE_INTENT' };
    const plan = parsed.data, { bundleId, intentHash } = identifyPaperBundle(plan);
    if (request.legs.length !== plan.decisionIds.length || request.legs.some((leg, i) => leg.authorization.decisionId !== plan.decisionIds[i]))
      return { ok: false, reason: 'BUNDLE_LEGS_MISMATCH' };
    try {
      return await this.session.transaction(query => this.unit(query, request, plan, bundleId, intentHash));
    } catch (error) {
      if (error instanceof BundleDenied) return { ok: false, reason: error.message };
      throw error;
    }
  }

  private async unit(query: PgQuery, request: PostgresBundleRequest, plan: PaperBundleIntent, bundleId: string,
    intentHash: string): Promise<PostgresBundleResult> {
    const { fence, at } = request;
    await lockPostgresFence(query, fence);
    const locked = await readLocked(query);
    await lockFinancialTables(query);
    const prior = await committedPostgresBundle(query, bundleId, intentHash, plan);
    if (prior) return { ok: true, replayed: true, receipt: prior };

    const [controlRow] = await query(`SELECT value FROM settings WHERE key='control' FOR SHARE`);
    let mode: unknown;
    try { mode = controlRow ? JSON.parse(String(controlRow.value))?.mode : undefined; } catch { mode = undefined; }
    if (mode !== 'PAPER') throw new BundleDenied('BUNDLE_PAPER_AUTHORITY_REQUIRED');
    const dbNow = await postgresClock(query);
    if (requestClockDenial(at, dbNow)) throw new BundleDenied('BUNDLE_CLOCK_UNVERIFIED');
    // Every expiry is judged at the later of the request and database clocks: a lagging caller cannot revive it.
    const startedAt = Math.max(at, dbNow);
    if (plan.expiresAt <= startedAt) throw new BundleDenied('BUNDLE_EXPIRED');

    const reports: DecisionReport[] = [];
    for (const [i, id] of plan.decisionIds.entries()) {
      const leg = request.legs[i];
      const [raw] = await query('SELECT report, decision, candidate_id, instrument, created_at::text AS created_at FROM decisions WHERE id=$1', [id]);
      const row = raw && { report: String(raw.report), decision: String(raw.decision), candidate_id: String(raw.candidate_id),
        instrument: String(raw.instrument), created_at: Number(raw.created_at) };
      // The scope comes from the stored decision itself; the caller's admission scope must agree with it.
      const report = bundleDecision(id, row, startedAt, r => (leg.admission.scope === 'BINANCE_SPOT' && binanceSpotDecision(r) ? 'BINANCE_SPOT' : 'UNSUPPORTED'));
      if (!report) throw new BundleDenied('BUNDLE_DECISION_INVALID_OR_EXPIRED');
      if (bundleDecisionSuperseded(report, leg.lastCandleAt)) throw new BundleDenied('BUNDLE_DECISION_SUPERSEDED');
      reports.push(report);
    }
    if (new Set(reports.map(r => r.instrumentId)).size !== reports.length ||
        new Set(reports.map(r => r.candidateId)).size !== reports.length)
      throw new BundleDenied('BUNDLE_DUPLICATE_INSTRUMENT_OR_CANDIDATE');

    const { riskBudget, remainingOpenRisk, decisionId, policyVersion, evaluatedAt } = request.riskBudget;
    const [policyRow] = await query('SELECT version::text AS version FROM risk_policy_versions ORDER BY version DESC LIMIT 1');
    const currentPolicyVersion = policyRow ? integer(policyRow.version) : null;
    // A stale, foreign or differently governed budget cannot widen the bundle's risk share.
    if (![riskBudget, remainingOpenRisk].every(x => Number.isFinite(x) && x > 0) || decisionId !== plan.decisionIds[0] ||
        policyVersion !== currentPolicyVersion || !Number.isSafeInteger(evaluatedAt) || evaluatedAt > startedAt ||
        startedAt - evaluatedAt > QUALITY_LIMITS.maxExecQuoteAgeMs || request.legs.some(leg => leg.authorization.policyVersion !== policyVersion))
      throw new BundleDenied('BUNDLE_RISK_BUDGET_UNAVAILABLE');
    const [balance] = await query(`SELECT s::text, missing::text, diverged::text FROM (SELECT ${LEDGER_BALANCE_PROJECTION}
      FROM ledger_entries WHERE account=$1) balance`, [PAPER_ACCOUNT]);
    if (!balance || integer(balance.missing) !== 0 || integer(balance.diverged) !== 0) throw new BundleDenied('CASH_UNITS_UNVERIFIED');
    const riskUnits = Math.min(plan.riskUnits, budgetUnits(Math.min(riskBudget, remainingOpenRisk)));
    const capitalUnits = Math.min(plan.capitalUnits, budgetUnits(fromUnits(integer(balance.s))));
    const receipts: BundleLegReceipt[] = [];
    const bookAt: number[] = [];
    const share = { riskUnits: Math.floor(riskUnits / reports.length), costUnits: Math.floor(capitalUnits / reports.length) };
    if (share.riskUnits <= 0 || share.costUnits <= 0) throw new BundleDenied('BUNDLE_BUDGET_EXHAUSTED');

    for (const [i, report] of reports.entries()) {
      const leg = request.legs[i];
      const scope: PostgresBundleLegScope = { ...share, receipts, exitDepthVerified: leg.exitDepthVerified };
      // Every leg re-enters the shared entry unit under the same locks. The earlier legs' ledger debits, positions and
      // open risk are visible to the later legs' capacity checks, but nothing is committed until the whole bundle is.
      const result = await settlePostgresEntryUnit(query, {
        fence, at, report, actor: 'bot', authorization: leg.authorization, admission: leg.admission, riskGate: leg.riskGate,
        storeAuthority: leg.storeAuthority,
        priceEntry: (qty, nowTs) => {
          const priced = leg.priceEntry(qty, nowTs);
          if (!('reason' in priced) && typeof priced.bookAt === 'number') bookAt[i] = priced.bookAt;
          return priced;
        },
      }, locked, scope);
      if ('recoverOrderId' in result) throw new BundleDenied(`DUPLICATE: order ${result.recoverOrderId} already FILLED`);
      if (!result.ok) throw new BundleDenied(result.reason);
    }
    const costUnits = receipts.reduce((sum, r) => sum + r.costUnits, 0);
    const plannedLossUnits = receipts.reduce((sum, r) => sum + r.plannedLossUnits, 0);
    if (receipts.length !== reports.length || costUnits > capitalUnits || plannedLossUnits > riskUnits ||
        !Number.isSafeInteger(costUnits) || !Number.isSafeInteger(plannedLossUnits))
      throw new BundleDenied('BUNDLE_AGGREGATE_LIMIT');

    // Each leg verified its own authority and book at its own end; the whole bundle must still hold at one commit instant.
    const commitAt = Math.max(at, await postgresClock(query));
    if (bundleExpiredAtCommit(plan, reports, startedAt, commitAt)) throw new BundleDenied('BUNDLE_EXPIRED_BEFORE_COMMIT');
    const mandate = locked ? completeMandate(locked) : null;
    if (!mandate || commitAt >= mandate.expires_at) throw new BundleDenied('SESSION_MANDATE_EXPIRED');
    if (request.legs.some((leg, i) => leg.authorization.expiresAt <= commitAt || !leg.quoteFresh(commitAt) ||
        !(bookAt[i] + QUALITY_LIMITS.maxExecBookAgeMs >= commitAt)))
      throw new BundleDenied('BUNDLE_MARKET_EXPIRED_BEFORE_COMMIT');

    const receipt: PaperBundleReceipt = { bundleId, thesisId: plan.thesisId, capitalUnits, riskUnits, costUnits, plannedLossUnits, legs: receipts };
    await query(`INSERT INTO paper_bundle_receipts(bundle_id,thesis_id,intent_hash,created_at,intent_json,
      capital_units,risk_units,cost_units,planned_loss_units) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [bundleId, plan.thesisId, intentHash, startedAt, JSON.stringify(plan), capitalUnits, riskUnits, costUnits, plannedLossUnits]);
    for (const [i, leg] of receipts.entries())
      await query(`INSERT INTO paper_bundle_legs(bundle_id,ordinal,decision_id,order_id,position_id,cost_units,planned_loss_units)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [bundleId, i, leg.decisionId, leg.orderId, leg.positionId, leg.costUnits, leg.plannedLossUnits]);
    await appendPostgresAudit(query, 'oms', 'paper.bundle.committed.v1', receipt, 'BUNDLE_AUDIT_UNVERIFIED');
    const { lease, now } = await lockPostgresFence(query, fence);
    if (Math.max(at, now) >= lease.expires_at) throw new Error('Engine lease lost');
    return { ok: true, replayed: false, receipt };
  }
}
