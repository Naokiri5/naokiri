import { auditRecord } from '../core/audit.js';
import { uid } from '../core/util.js';
import { P } from '../db/db.js';
import type { DecisionReport } from '../decision/engine.js';
import type { LeaseFence } from '../ops/leaseContract.js';
import { lockPostgresFence } from '../ops/postgresLease.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { toUnits } from '../portfolio/money.js';
import { QUALITY_LIMITS } from '../market/quality.js';
import { DEFAULT_POLICY } from '../risk/policy.js';
import { buildPaperFillEvent, PAPER_FILL_TOPIC, paperFillSnapshotId } from './fillEvents.js';
import { approvalBounds, matchesApproval, PAPER_STOP_TYPE, readApproval, UNFILLED_APPROVAL, VENUE, type ApprovalOrder } from './paperOrders.js';
import { entryFillDenial, planEntrySettlement, planExitSettlement, settleableExitPosition, sizeExitQuantity,
  type EntrySizing, type EntryTarget, type ExitFillInput, type ExitPositionInput } from './settlementContract.js';
import { readLocked } from '../ops/postgresDurableSession.js';
import { sessionBoundToLease, type DurableBrainosSession } from '../ops/sessionContract.js';
import { completeMandate, LANE_SCOPE, type EntryScope, type TradingMandate } from '../ops/tradingMandateContract.js';

import { mandateCapitalVerdict } from '../ops/tradingMandate.js';
import { foldSessionCapital, sessionCapitalSql, SESSION_CAPITAL_PARAMS, type Booking } from '../portfolio/sessionCapital.js';
import { checkedUnits, LEDGER_BALANCE_PROJECTION } from '../portfolio/money.js';
import { RiskPolicy } from '../risk/policy.js';
import type { PgQuery } from '../ops/postgresMigration.js';

/** A request clock may lag the database by the executable quote-age bound, but never run ahead of it. */
const FUTURE_SKEW_MS = 5_000;
export const requestClockDenial = (at: number, dbNow: number) =>
  !Number.isSafeInteger(at) || at - dbNow > FUTURE_SKEW_MS || dbNow - at > QUALITY_LIMITS.maxExecQuoteAgeMs;

/** Same identity scope the SQLite OMS uses for every active-stop mutation. */
const ACTIVE_STOP_SCOPE = `position_id=$1 AND account=$2 AND client_order_id=$3 AND instrument=$4 AND venue=$5 AND type=$6
  AND side='SELL' AND purpose='PROTECTIVE_STOP' AND status='ACTIVE'`;

/** Append one hash-chained audit row under the caller's audit_log lock (same record shape as core/audit.ts). */
async function appendPostgresAudit(query: PgQuery, actor: string, action: string, detail: unknown, unverified: string) {
  const previous = (await query('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1'))[0];
  if (previous && (typeof previous.hash !== 'string' || !/^[a-f0-9]{64}$/.test(previous.hash))) throw new Error(unverified);
  const audit = auditRecord(previous ? String(previous.hash) : null, await postgresClock(query), actor, action, detail);
  await query('INSERT INTO audit_log(ts,actor,action,detail,prev_hash,hash) VALUES($1,$2,$3,$4,$5,$6)',
    [audit.ts, audit.actor, audit.action, audit.detail, audit.prev_hash, audit.hash]);
}

export interface PostgresExitRequest {
  positionId: string; wantQty: number; reason: string; feeRate: number; fence: LeaseFence;
  /** Open quantity the caller observed. A different locked quantity means another exit (or a retry of this one)
   * already settled: write nothing. This is the PostgreSQL counterpart of monitorPositions' compare-and-set. */
  expectedQty: number;
  lot: { stepSize: number; minQty: number };
  /**
   * Pure, synchronous market read (no I/O), called after every lock is held: the full-size fill against a fresh
   * book at `nowTs` (database clock), walking past `consumedQty` already sold in this pass, or null.
   */
  priceExit: (qty: number, stopFillBufferPct: number, nowTs: number, consumedQty: number) => ExitFillInput | null;
  consumedQty?: number;
  /** Execution timestamp; must be within the executable quote-age bound of the database clock. */
  at: number;
}
export type PostgresExitResult = { price: number; pnl: number; closed: boolean; qty: number; orderId?: string; fillId?: string } | null;

/**
 * Isolated PostgreSQL rehearsal port of the SQLite exit write unit (oms.ts applyExit), F1 slice 1.
 * Not wired to the runtime, routes or workers: SQLite stays the only authoritative writer until the F2
 * single-writer switch. One unit of work, lock order engine fence -> position -> ledger -> audit, the shared
 * pure plan, and a second fence check before COMMIT. A lost acknowledgement poisons the session; reconcile in
 * a new session and never resend blindly.
 */
export class PostgresExitSettlement {
  constructor(private readonly session: PostgresRehearsalSession) {}

  async settle(request: PostgresExitRequest): Promise<PostgresExitResult> {
    if (request.fence.name !== 'engine') throw new Error('Engine lease lost');
    const consumedQty = request.consumedQty ?? 0;
    if (!Number.isFinite(request.expectedQty) || !Number.isFinite(consumedQty) || consumedQty < 0) throw new Error('EXIT_REQUEST_INVALID');
    return this.session.transaction(async query => {
      await lockPostgresFence(query, request.fence);
      const row = (await query(`SELECT id,instrument,direction,status,qty,entry_price,realized_pnl,decision_id,strategy
        FROM positions WHERE id=$1 AND account=$2 FOR UPDATE`, [request.positionId, PAPER_ACCOUNT]))[0];
      const position = row ? {
        id: String(row.id), instrument: String(row.instrument), direction: String(row.direction), status: String(row.status),
        qty: Number(row.qty), entry_price: Number(row.entry_price), realized_pnl: Number(row.realized_pnl),
      } satisfies ExitPositionInput : null;
      if (!settleableExitPosition(position) || position.qty !== request.expectedQty) return null;
      const { qty, remaining } = sizeExitQuantity(position.qty, request.wantQty, request.lot.stepSize, request.lot.minQty);
      if (!(qty > 0)) return { price: 0, pnl: 0, closed: false, qty: 0 };

      // Serialize with every ledger/audit writer (same order as the allocation port) BEFORE pricing, so a fill is
      // never priced and then held behind a lock wait.
      await query('LOCK TABLE ledger_entries IN SHARE ROW EXCLUSIVE MODE');
      await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
      const dbNow = await postgresClock(query);
      if (requestClockDenial(request.at, dbNow)) throw new Error('EXIT_CLOCK_UNVERIFIED');
      // Exits read only the stop-fill buffer from the accepted policy. Like the SQLite OMS, an older stored policy
      // shape must not block protective exits; only a missing or invalid buffer is refused.
      const policyRow = (await query('SELECT version::text AS version, policy FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0];
      let stopFillBufferPct = DEFAULT_POLICY.stopFillBufferPct, policyVersion: number | undefined;
      if (policyRow) {
        let stored: unknown;
        try { stored = P(String(policyRow.policy)); } catch { stored = undefined; }
        const buffer = (stored as { stopFillBufferPct?: unknown } | undefined)?.stopFillBufferPct;
        if (typeof buffer !== 'number' || !Number.isFinite(buffer) || buffer < 0) throw new Error('EXIT_POLICY_UNVERIFIED');
        stopFillBufferPct = buffer; policyVersion = postgresInteger(policyRow.version);
      }
      const fill = request.priceExit(qty, stopFillBufferPct, dbNow, consumedQty);
      // Never invent a fill from a ticker fallback: keep the position open (invariant #4).
      if (!fill || fill.basis !== 'BOOK') return null;
      const seq = postgresInteger((await query(`SELECT COUNT(*)::text AS n FROM orders WHERE position_id=$1 AND purpose LIKE 'EXIT_%'`,
        [position.id]))[0]?.n) + 1;
      const plan = planExitSettlement({ position, qty, remaining, fill, feeRate: request.feeRate, reason: request.reason, seq, at: request.at });

      const orderId = uid('ord'), fillId = uid('fil');
      await query(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,limit_price,stop_price,status,purpose,
        position_id,decision_id,reject_reason,created_at,updated_at,filled_qty,avg_price,fees)
        VALUES($1,$2,$3,$4,$5,'SELL','MARKET',$6,NULL,NULL,'FILLED',$7,$8,NULL,NULL,$9,$9,$6,$10,$11)`,
      [orderId, plan.clientOrderId, PAPER_ACCOUNT, VENUE, plan.instrument, plan.qty, plan.purpose, plan.positionId, plan.at, plan.price, plan.fee]);
      await query(`INSERT INTO fills(id,order_id,qty,price,fee,liquidity,ts) VALUES($1,$2,$3,$4,$5,'TAKER',$6)`,
        [fillId, orderId, plan.qty, plan.price, plan.fee, plan.at]);
      for (const [kind, amount, note] of [['SELL', plan.sellAmount, plan.sellNote], ['FEE', plan.feeAmount, plan.feeNote]] as const)
        await query(`INSERT INTO ledger_entries(id,account,ts,kind,amount,amount_units,ref,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [uid('led'), PAPER_ACCOUNT, plan.at, kind, amount, toUnits(amount), orderId, note]);
      await query(`UPDATE positions SET qty=$1, realized_pnl=realized_pnl+$2, fees=fees+$3, status=$4, closed_at=$5, exit_price=$6,
        exit_reason=$7 WHERE id=$8`, [plan.remaining, plan.pnl, plan.fee, plan.closed ? 'CLOSED' : 'OPEN',
        plan.closed ? plan.at : null, plan.closed ? plan.price : null, plan.closed ? plan.reason : null, plan.positionId]);
      const stopScope = [plan.positionId, PAPER_ACCOUNT, `stop-${plan.positionId}`, plan.instrument, VENUE, PAPER_STOP_TYPE];
      if (plan.closed) await query(`UPDATE orders SET status='CANCELLED', updated_at=$7 WHERE ${ACTIVE_STOP_SCOPE}`, [...stopScope, plan.at]);
      else await query(`UPDATE orders SET qty=$7, updated_at=$8 WHERE ${ACTIVE_STOP_SCOPE}`, [...stopScope, plan.remaining, plan.at]);

      const decisionId = row.decision_id == null ? null : String(row.decision_id);
      let report: DecisionReport | undefined;
      if (decisionId) {
        const json = (await query('SELECT report FROM decisions WHERE id=$1', [decisionId]))[0]?.report;
        try { report = P<DecisionReport | undefined>(json == null ? undefined : String(json), undefined); } catch { /* unreadable legacy report */ }
      }
      const stored = decisionId ? (await query(`SELECT snapshot_id FROM ditas_events WHERE dedupe_key=$1 AND kind='DECISION'`,
        [`decision:${decisionId}`]))[0]?.snapshot_id : null;
      const event = buildPaperFillEvent({ fillId, orderId, positionId: plan.positionId, instrumentId: plan.instrument, decisionId,
        side: 'SELL', qty: plan.qty, price: plan.price, fee: plan.fee, impactBps: plan.impactBps, at: plan.at, closed: plan.closed,
        strategy: row.strategy as string, netPnlAfterFill: plan.netPnlAfterFill, policyVersion },
      { report, snapshotId: paperFillSnapshotId(stored == null ? null : String(stored)), session: null });
      await appendPostgresAudit(query, 'oms', PAPER_FILL_TOPIC, event, 'EXIT_AUDIT_UNVERIFIED');
      // Same as the SQLite path's closing assertWriteFence: a lease lost mid-unit rolls everything back.
      await lockPostgresFence(query, request.fence);
      return { price: plan.price, pnl: plan.pnl, closed: plan.closed, qty: plan.qty, orderId, fillId };
    });
  }
}

export interface PostgresEntryRequest {
  fence: LeaseFence;
  /** Execution timestamp; must be within the executable quote-age bound of the database clock. */
  at: number;
  /** The decision being executed; the consensus expiry and strategy identity come from it. */
  report: DecisionReport;
  /**
   * Exact output of the canonical risk gate and entry authorization (still SQLite-evaluated, F6.04), bound to this
   * decision, instrument and expiry. Re-running the gate on PostgreSQL state is an F2 prerequisite.
   */
  authorization: { decisionId: string; instrumentId: string; expiresAt: number; qty: number; policyVersion: number; sizing: EntrySizing;
    /** Execution ceilings of the issued authorization (exec/authorization.ts entryExecutionDenial). */
    limitPrice: number; maxCost: number };
  /**
   * Admission evaluated by the incumbent runtime that has no PostgreSQL port yet (F6.03/F6.04): reconciliation,
   * protection checkpoint, runtime integrity, owner control and the current strategy configuration version.
   */
  admission: { scope: EntryScope; strategyConfigVersion: string };
  /**
   * Pure, synchronous market read called after every lock is held: the full-size fill walked on a fresh book
   * (`basis: 'BOOK'`, invariant #4), or a reason.
   */
  priceEntry: (qty: number, nowTs: number) => { price: number; impactBps: number; basis: string } | { reason: string };
  /**
   * 'bot' (default) books a PAPER_TRADE decision. 'owner' executes the owner's approval: it requires the matching
   * PENDING_APPROVAL order and the stored decision behind it, and books or rejects that same order (oms.decideApproval).
   */
  actor?: 'bot' | 'owner';
}
export type PostgresEntryResult = { ok: true; orderId: string; positionId: string; costUnits: number } | { ok: false; reason: string; recorded?: true };

const lower = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]));
const intOrNull = (v: unknown) => (v == null ? v : postgresInteger(String(v)));
/** Session-era bookings from PostgreSQL, typed exactly as the SQLite projection (exact unit sums as bigint). */
async function postgresBookings(query: PgQuery, since: number): Promise<Booking[]> {
  const rows = await query(sessionCapitalSql(n => `$${n}`), SESSION_CAPITAL_PARAMS(PAPER_ACCOUNT, since));
  return rows.map(lower).map(r => ({
    positionId: String(r.positionid), status: String(r.status), remaining: Number(r.remaining),
    orderId: r.orderid == null ? null : String(r.orderid), side: String(r.side), qty: Number(r.qty),
    filledAt: intOrNull(r.filledat) as number, fills: intOrNull(r.fills) as number,
    principalUnits: r.principalunits == null ? null : BigInt(String(r.principalunits)),
    feeUnits: r.feeunits == null ? null : BigInt(String(r.feeunits)),
    principalRows: intOrNull(r.principalrows) as number, feeRows: intOrNull(r.feerows) as number,
    ledgerAt: intOrNull(r.ledgerat) as number, ledgerLastAt: intOrNull(r.ledgerlastat) as number,
  }));
}

/** Lock order shared by every financial unit after the fence and session: ledger, then audit. */
export async function lockFinancialTables(query: PgQuery) {
  await query('LOCK TABLE ledger_entries IN SHARE ROW EXCLUSIVE MODE');
  await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
}

/** PostgreSQL order row as the shared approval checks read it (bigint columns arrive as text). */
const approvalRow = (r: Record<string, unknown>): ApprovalOrder => ({
  id: String(r.id), status: String(r.status), client_order_id: String(r.client_order_id), account: String(r.account),
  venue: String(r.venue), side: String(r.side), purpose: String(r.purpose), decision_id: r.decision_id == null ? null : String(r.decision_id),
  instrument: String(r.instrument), qty: Number(r.qty), limit_price: r.limit_price == null ? null : Number(r.limit_price),
  stop_price: r.stop_price == null ? null : Number(r.stop_price), created_at: Number(r.created_at),
});

/** Same evidence time the SQLite OMS checks: the decision and its approval request, both no later than now. */
function entryEvidenceAt(report: DecisionReport, at: number, approvalAt = at) {
  const decisionAt = Date.parse(report.createdAt);
  return decisionAt <= at && approvalAt <= at ? Math.min(decisionAt, approvalAt) : NaN;
}

/**
 * Session, mandate, fence and owner-control admission under the caller's locks, in paperSpotEntryDenial order with its
 * exact reasons (conflicts: nothing is recorded). Reconciliation, protection checkpoint and runtime integrity are still
 * supplied by the incumbent runtime (F6.03/F6.04). `approvalMode` admits APPROVAL mode as SQLite does for approval
 * queueing and owner execution; automatic entries require PAPER.
 */
async function entryAdmission(query: PgQuery, session: DurableBrainosSession | null, input: {
  report: DecisionReport; fence: LeaseFence; admission: PostgresEntryRequest['admission']; at: number; judgedAt: number;
  entryCreatedAt: number; approvalMode: boolean;
}): Promise<{ reason: string } | { session: DurableBrainosSession; mandate: TradingMandate }> {
  const { report, fence, admission, at, judgedAt } = input;
  if (!session) return { reason: 'PAPER_SPOT_SESSION_REQUIRED' };
  if (session.state !== 'RUNNING') return { reason: 'SESSION_NOT_RUNNING' };
  if (session.environment !== 'PAPER' || session.mind !== 'SPOT_PAPER') return { reason: 'SESSION_NOT_SPOT_PAPER' };
  const mandate = completeMandate(session);
  if (!mandate) return { reason: 'SESSION_MANDATE_MISSING' };
  if (session.started_at !== mandate.authorized_at) return { reason: 'SESSION_MANDATE_NOT_BOUND' };
  if (mandate.market_scope !== LANE_SCOPE.SPOT_PAPER) return { reason: 'SESSION_MANDATE_SCOPE_INVALID' };
  if (at < mandate.authorized_at) return { reason: 'SESSION_MANDATE_CLOCK_INVALID' };
  if (judgedAt >= mandate.expires_at) return { reason: 'SESSION_MANDATE_EXPIRED' };
  if (mandate.strategy_config_version !== admission.strategyConfigVersion) return { reason: 'SESSION_STRATEGY_CONFIG_CHANGED' };
  if (admission.scope !== mandate.market_scope)
    return { reason: `MARKET_OUTSIDE_SESSION_MANDATE: ${admission.scope} entry in a ${mandate.market_scope} session` };
  if (!report.strategy || !mandate.strategy_config_version.split(',').includes(`${report.strategy.id}@${report.strategy.version}`))
    return { reason: 'SESSION_STRATEGY_OUTSIDE_MANDATE' };
  if (!sessionBoundToLease(session, fence)) return { reason: 'STALE_OR_LOST_ENGINE_FENCE' };
  // Owner control read in this transaction (same rules as paperSpotEntryDenial and the OMS mode check).
  const controlRow = (await query(`SELECT value FROM settings WHERE key='control' FOR SHARE`))[0];
  let control: { mode?: unknown; pausedNewOrders?: unknown; emergency?: unknown; updatedAt?: unknown } = {};
  try { control = controlRow ? P(String(controlRow.value)) : {}; } catch { return { reason: 'SESSION_OWNER_ENTRY_HALT' }; }
  const modeAllowed = control.mode === 'PAPER' || (input.approvalMode && control.mode === 'APPROVAL');
  if (control.pausedNewOrders !== false || control.emergency !== false || !modeAllowed) return { reason: 'SESSION_OWNER_ENTRY_HALT' };
  const started = session.started_at ?? 0;
  if (typeof control.updatedAt !== 'number' || control.updatedAt > started) return { reason: 'SESSION_OWNER_CONTROL_CHANGED' };
  const createdAt = input.entryCreatedAt;
  if (!Number.isSafeInteger(createdAt) || createdAt < started || createdAt > at) return { reason: 'ENTRY_EVIDENCE_OUTSIDE_SESSION' };
  return { session, mandate };
}

/**
 * Isolated PostgreSQL rehearsal port of the SQLite entry write unit (oms.ts submitEntryInternal after its risk gate),
 * F1 increment 2. Not wired to the runtime: SQLite stays the only authoritative writer. Lock order engine fence ->
 * session -> ledger -> audit, then every money gate is re-checked under those locks: duplicate client order, policy
 * version, running session bound to this fence, mandate expiry/scope/strategy/policy, consensus expiry, executable
 * fill limits, exact cash units and the session capital ceiling. Competing entries serialize on the same locks and
 * cannot overspend. Execution refusals are recorded as REJECTED orders like SQLite reject(); admission conflicts write nothing.
 */
export class PostgresEntrySettlement {
  constructor(private readonly session: PostgresRehearsalSession) {}

  async settle(request: PostgresEntryRequest): Promise<PostgresEntryResult> {
    if (request.fence.name !== 'engine') throw new Error('Engine lease lost');
    const { report, authorization: auth } = request;
    const actor = request.actor ?? 'bot';
    if (report.source === 'MANUAL') return { ok: false, reason: 'MANUAL_ANALYSIS_HAS_NO_ENTRY_AUTHORITY' };
    return this.session.transaction(async query => {
      await lockPostgresFence(query, request.fence);
      const locked = await readLocked(query);
      await query('LOCK TABLE ledger_entries IN SHARE ROW EXCLUSIVE MODE');
      await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
      const dbNow = await postgresClock(query), at = request.at;
      if (requestClockDenial(at, dbNow)) return { ok: false, reason: 'ENTRY_CLOCK_UNVERIFIED' };
      // Every expiry is judged at the later of the request and database clocks: a lagging caller cannot revive it.
      const judgedAt = Math.max(at, dbNow);
      if (auth.decisionId !== report.id || auth.instrumentId !== report.instrumentId || !Number.isFinite(auth.qty) || !(auth.qty > 0) ||
          !Number.isSafeInteger(auth.expiresAt) || auth.expiresAt <= judgedAt || !(auth.limitPrice > 0) || !Number.isFinite(auth.limitPrice) ||
          !(auth.maxCost > 0) || !Number.isFinite(auth.maxCost)) return { ok: false, reason: 'ENTRY_AUTHORIZATION_UNBOUND_OR_EXPIRED' };
      const coid = `entry-${report.candidateId}`;
      // Existing order first, exactly as submitEntryInternal: only the owner may execute a matching pending approval.
      const row = (await query('SELECT * FROM orders WHERE client_order_id=$1', [coid]))[0];
      const pending = row ? approvalRow(row) : null;
      if (pending && pending.status !== 'PENDING_APPROVAL') return { ok: false, reason: `DUPLICATE: order ${pending.id} already ${pending.status}` };
      if (pending && (actor !== 'owner' || !matchesApproval(pending, report))) return { ok: false, reason: 'PENDING_APPROVAL_MISMATCH' };
      if (actor === 'owner' && !pending) return { ok: false, reason: 'PENDING_APPROVAL_REQUIRED' };
      if (actor === 'bot' && report.decision !== 'PAPER_TRADE') return { ok: false, reason: `decision ${report.decision} does not permit automatic entry` };
      if (pending) {
        // The owner executes the stored decision the approval was raised for, never a caller-substituted report.
        const stored = (await query('SELECT report FROM decisions WHERE id=$1', [pending.decision_id]))[0];
        const approved = readApproval(pending, stored?.report == null ? null : String(stored.report));
        if (!approved || JSON.stringify(approved) !== JSON.stringify(report)) return { ok: false, reason: 'PENDING_APPROVAL_MISMATCH' };
        // The owner's decision is audited before execution, whatever its outcome (oms.decideApproval).
        await appendPostgresAudit(query, 'owner', 'order.approve', { orderId: pending.id }, 'APPROVAL_AUDIT_UNVERIFIED');
      }
      /**
       * Execution refusals are recorded exactly like SQLite reject(): a REJECTED entry order under the same client
       * order id (the pending approval itself when the owner executes one), so a retry answers DUPLICATE in both
       * stores. Admission conflicts (duplicate, session, mandate, owner control, unbound request) write nothing.
       */
      const reject = async (reason: string): Promise<PostgresEntryResult> => {
        if (pending) {
          const changed = await query(`UPDATE orders SET status='REJECTED', reject_reason=$1, updated_at=$2 WHERE id=$3 AND ${UNFILLED_APPROVAL} RETURNING id`,
            [reason, dbNow, pending.id]);
          if (changed.length !== 1) return { ok: false, reason: 'ORDER_STATE_CHANGED: entry order changed before rejection' };
        } else {
          await query(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,limit_price,stop_price,status,purpose,
            position_id,decision_id,reject_reason,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'BUY','MARKET',0,NULL,NULL,'REJECTED','ENTRY',NULL,$6,$7,$8,$8)`,
          [uid('ord'), coid, PAPER_ACCOUNT, VENUE, report.instrumentId, report.id, reason, dbNow]);
        }
        // Same fence re-check as the fill path: a lease lost during the unit rolls the recorded refusal back too.
        await lockPostgresFence(query, request.fence);
        return { ok: false, reason, recorded: true };
      };
      const admitted = await entryAdmission(query, locked, { report, fence: request.fence, admission: request.admission, at, judgedAt,
        entryCreatedAt: entryEvidenceAt(report, at, pending?.created_at), approvalMode: actor === 'owner' });
      if ('reason' in admitted) return { ok: false, reason: admitted.reason };
      const { session, mandate } = admitted;
      // Mandate-policy agreement is an admission check (SQLite mandateEntryDenial, a conflict with no row), so it is
      // judged before any refusal that records: a changed or missing policy never leaves a REJECTED order.
      const policyRow = (await query('SELECT version::text AS version, policy FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0];
      const policyVersion = policyRow ? postgresInteger(policyRow.version) : null;
      if (policyVersion === null || mandate.risk_policy_version !== policyVersion) return { ok: false, reason: 'SESSION_RISK_POLICY_CHANGED' };
      const expiresAt = Date.parse(report.consensus?.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= judgedAt) return await reject('CONSENSUS_EXPIRED: re-evaluate from fresh data');
      // The pending approval's execution ceilings, recovered from its verified decision (oms.approvalBounds).
      const bounds = pending ? approvalBounds(report, judgedAt) : null;
      if (pending && (!bounds || pending.qty !== bounds.qty || pending.stop_price !== report.stopLoss ||
          (pending.limit_price !== null && pending.limit_price !== bounds.limitPrice)))
        return { ok: false, reason: 'APPROVAL_BOUNDS_UNVERIFIED: re-evaluate before approving this entry' };
      // The owner approved under one policy; a different one at execution needs a fresh evaluation (as SQLite).
      if (bounds && bounds.policyVersion !== policyVersion)
        return await reject('APPROVAL_POLICY_VERSION_CHANGED: re-evaluate under the current risk policy');
      if (policyVersion !== auth.policyVersion) return await reject(`POLICY_VERSION_MISMATCH: authorized v${auth.policyVersion}, current v${policyVersion}`);
      let stored: unknown;
      try { stored = P(String(policyRow.policy)); } catch { stored = undefined; }
      const parsed = RiskPolicy.safeParse(stored);
      if (!parsed.success) return await reject('POLICY_INVALID: stored risk policy fails validation');
      const pol = parsed.data;

      const qty = auth.qty;
      if (bounds && qty > bounds.qty) return await reject('APPROVAL_QTY_EXCEEDED: re-evaluate before approving a larger entry');
      const priced = request.priceEntry(qty, dbNow);
      if ('reason' in priced) return await reject(priced.reason);
      // Never book an entry from a ticker fallback or a partial walk (invariant #4).
      if (priced.basis !== 'BOOK') return await reject('ENTRY_FILL_NOT_EXECUTABLE_BOOK');
      if (bounds && priced.price > bounds.limitPrice) return await reject('APPROVAL_PRICE_EXCEEDED: re-evaluate before approving a higher entry price');
      const checked = entryFillDenial({ fill: priced, qty, stopLoss: report.stopLoss, takeProfit: report.takeProfit as EntryTarget[],
        maxSlippageBps: pol.maxSlippageBps, feeRate: pol.feeRate, sizing: auth.sizing });
      if ('reason' in checked) return await reject(checked.reason);
      const { notional, plannedMaxLoss } = checked;
      const fee = notional * pol.feeRate;
      let costUnits: number, availableUnits: number;
      try {
        costUnits = checkedUnits(toUnits(notional) + toUnits(fee));
        const balance = (await query(`SELECT s::text, missing::text, diverged::text FROM (SELECT ${LEDGER_BALANCE_PROJECTION}
          FROM ledger_entries WHERE account=$1) balance`, [PAPER_ACCOUNT]))[0];
        if (!balance || postgresInteger(balance.missing) !== 0 || postgresInteger(balance.diverged) !== 0) throw new Error('CASH_UNITS_UNVERIFIED');
        availableUnits = postgresInteger(balance.s);
      } catch { return await reject('CASH_UNITS_UNVERIFIED'); }
      if (bounds && costUnits > bounds.maxCostUnits) return await reject('APPROVAL_COST_EXCEEDED: re-evaluate before approving a higher entry cost');
      if (costUnits <= 0 || availableUnits < costUnits) return await reject('INSUFFICIENT_CASH: exact BUY and FEE debits exceed available units');
      // The authorization's own execution ceilings, with SQLite's reasons (entryExecutionDenial).
      if (priced.price > auth.limitPrice) return await reject(`AUTHORIZATION_LIMIT_PRICE: fill ${priced.price} above limit ${auth.limitPrice}`);
      const authorizedCost = qty * priced.price + fee;
      if (!(authorizedCost <= auth.maxCost)) return await reject(`AUTHORIZATION_MAX_COST: cost ${authorizedCost.toFixed(2)} above ${auth.maxCost.toFixed(2)}`);
      let bookings: Booking[] | null = null;
      try { bookings = await postgresBookings(query, mandate.authorized_at); } catch { bookings = null; }
      const capital = mandateCapitalVerdict(mandate, () => {
        if (!bookings) throw new Error('CAPITAL_BOOKING_UNVERIFIED');
        return foldSessionCapital(bookings, mandate.authorized_at, at);
      }, costUnits);
      if (capital) return await reject(capital);

      const plan = planEntrySettlement({ qty, fillPrice: priced.price, stopLoss: report.stopLoss, takeProfit: report.takeProfit as EntryTarget[],
        strategyId: report.strategy.id, asset: report.asset, notional, fee });
      const orderId = pending ? pending.id : uid('ord'), positionId = uid('pos'), fillId = uid('fil');
      if (pending) {
        // The approved order itself becomes the filled entry (SQLite updates the same row).
        const filled = await query(`UPDATE orders SET status='FILLED', qty=$1, filled_qty=$1, avg_price=$2, fees=$3, position_id=$4, updated_at=$5
          WHERE id=$6 AND ${UNFILLED_APPROVAL} RETURNING id`, [qty, priced.price, fee, positionId, at, orderId]);
        if (filled.length !== 1) throw new Error('ORDER_STATE_CHANGED: entry order changed before submission');
      } else await query(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,limit_price,stop_price,status,purpose,
        position_id,decision_id,reject_reason,created_at,updated_at,filled_qty,avg_price,fees)
        VALUES($1,$2,$3,$4,$5,'BUY','MARKET',$6,NULL,NULL,'FILLED','ENTRY',$7,$8,NULL,$9,$9,$6,$10,$11)`,
      [orderId, coid, PAPER_ACCOUNT, VENUE, report.instrumentId, qty, positionId, report.id, at, priced.price, fee]);
      await query(`INSERT INTO fills(id,order_id,qty,price,fee,liquidity,ts) VALUES($1,$2,$3,$4,$5,'TAKER',$6)`, [fillId, orderId, qty, priced.price, fee, at]);
      await query(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,
        opened_at,realized_pnl,fees,max_hold_ms,decision_id,planned_risk) VALUES($1,$2,$3,$4,'LONG',$5,$6,$7,$8,$8,$9,'OPEN',$10,$11,$12,$13,$14,$15)`,
      [positionId, PAPER_ACCOUNT, report.instrumentId, report.market, report.strategy.id, qty, priced.price, report.stopLoss,
        JSON.stringify(plan.targetsState), at, -fee, fee, plan.maxHoldMs, report.id, plannedMaxLoss]);
      await query(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,limit_price,stop_price,status,purpose,
        position_id,decision_id,reject_reason,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'SELL',$6,$7,NULL,$8,'ACTIVE','PROTECTIVE_STOP',$9,NULL,NULL,$10,$10)`,
      [uid('ord'), `stop-${positionId}`, PAPER_ACCOUNT, VENUE, report.instrumentId, PAPER_STOP_TYPE, qty, report.stopLoss, positionId, at]);
      for (const [kind, amount, note] of [['BUY', plan.buyAmount, plan.buyNote], ['FEE', plan.feeAmount, plan.feeNote]] as const)
        await query(`INSERT INTO ledger_entries(id,account,ts,kind,amount,amount_units,ref,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [uid('led'), PAPER_ACCOUNT, at, kind, amount, toUnits(amount), orderId, note]);

      const stored2 = (await query(`SELECT snapshot_id FROM ditas_events WHERE dedupe_key=$1 AND kind='DECISION'`, [`decision:${report.id}`]))[0]?.snapshot_id;
      const event = buildPaperFillEvent({ fillId, orderId, positionId, instrumentId: report.instrumentId, decisionId: report.id, side: 'BUY',
        qty, price: priced.price, fee, impactBps: priced.impactBps, at, closed: false, strategy: report.strategy.id,
        netPnlAfterFill: plan.netPnlAfterFill, policyVersion, report },
      { report, snapshotId: paperFillSnapshotId(stored2 == null ? null : String(stored2)),
        session: { sessionId: session.session_id, sessionVersion: session.version, fencingEpoch: session.fence_epoch } });
      await appendPostgresAudit(query, 'oms', PAPER_FILL_TOPIC, event, 'ENTRY_AUDIT_UNVERIFIED');
      await lockPostgresFence(query, request.fence);
      return { ok: true, orderId, positionId, costUnits };
    });
  }
}

export interface PostgresApprovalRequest {
  fence: LeaseFence;
  /** Request timestamp; must be within the executable quote-age bound of the database clock. */
  at: number;
  report: DecisionReport;
  admission: PostgresEntryRequest['admission'];
}
export type PostgresApprovalResult = { ok: true; orderId: string } | { ok: false; reason: string };

/**
 * Isolated PostgreSQL rehearsal port of the SQLite approval lifecycle (oms.ts queueForApproval, decideApproval reject
 * and expireApprovals), F1. Owner approval executes through PostgresEntrySettlement with actor 'owner'. Every mutation
 * takes the same lock order as the settlements (engine fence where SQLite asserts one, ledger, audit), so approvals and
 * entries serialize. Not wired to the runtime: SQLite stays the only authoritative writer. Reconciliation and decision
 * evidence admission stay caller-supplied (F6.03/F6.04), as for entries.
 */
export class PostgresApprovals {
  constructor(private readonly session: PostgresRehearsalSession) {}

  /** APPROVAL mode: queue the pending owner approval (one per candidate). */
  async queue(request: PostgresApprovalRequest): Promise<PostgresApprovalResult> {
    if (request.fence.name !== 'engine') throw new Error('Engine lease lost');
    const { report } = request;
    if (report.source === 'MANUAL') return { ok: false, reason: 'MANUAL_ANALYSIS_HAS_NO_ENTRY_AUTHORITY' };
    if (report.decision !== 'APPROVED_FOR_USER_CONFIRMATION') return { ok: false, reason: `decision ${report.decision} does not request approval` };
    return this.session.transaction(async query => {
      await lockPostgresFence(query, request.fence);
      const locked = await readLocked(query);
      await lockFinancialTables(query);
      const dbNow = await postgresClock(query), at = request.at;
      if (requestClockDenial(at, dbNow)) return { ok: false, reason: 'ENTRY_CLOCK_UNVERIFIED' };
      const admitted = await entryAdmission(query, locked, { report, fence: request.fence, admission: request.admission, at,
        judgedAt: Math.max(at, dbNow), entryCreatedAt: entryEvidenceAt(report, at), approvalMode: true });
      if ('reason' in admitted) return { ok: false, reason: admitted.reason };
      // The queued order records the approval's quantity and limit price, bound to the current policy (oms.queueForApproval).
      const bounds = approvalBounds(report, at);
      const current = (await query('SELECT version::text AS version FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0];
      if (!bounds || !current || bounds.policyVersion !== postgresInteger(current.version))
        return { ok: false, reason: 'APPROVAL_BOUNDS_UNVERIFIED: re-evaluate before approving this entry' };
      const coid = `entry-${report.candidateId}`;
      const existing = (await query('SELECT id, status FROM orders WHERE client_order_id=$1', [coid]))[0];
      if (existing) return { ok: false, reason: `DUPLICATE: order ${existing.id} already ${existing.status}` };
      const orderId = uid('ord');
      await query(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,limit_price,stop_price,status,purpose,
        position_id,decision_id,reject_reason,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'BUY','MARKET',$6,$7,$8,'PENDING_APPROVAL','ENTRY',NULL,$9,NULL,$10,$10)`,
      [orderId, coid, PAPER_ACCOUNT, VENUE, report.instrumentId, bounds.qty, bounds.limitPrice, report.stopLoss, report.id, at]);
      await lockPostgresFence(query, request.fence);
      return { ok: true, orderId };
    });
  }

  /**
   * Owner rejection of a pending approval (oms.decideApproval with approve=false). No fence, as in SQLite: it only
   * closes an unfilled order. As in SQLite the owner's action is audited once the order is pending, before the
   * guarded close; an approval carrying execution evidence stays open (ORDER_STATE_CHANGED) for reconciliation.
   */
  async ownerReject(orderId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.session.transaction(async query => {
      await lockFinancialTables(query);
      const order = (await query(`SELECT id, status FROM orders WHERE id=$1 AND account=$2 AND venue=$3 AND purpose='ENTRY' AND side='BUY'`,
        [orderId, PAPER_ACCOUNT, VENUE]))[0];
      if (!order || order.status !== 'PENDING_APPROVAL') return { ok: false, reason: 'NOT_PENDING_APPROVAL: order is not pending approval' };
      await appendPostgresAudit(query, 'owner', 'order.reject', { orderId }, 'APPROVAL_AUDIT_UNVERIFIED');
      const changed = await query(`UPDATE orders SET status='CANCELLED', reject_reason='rejected by owner', updated_at=$1 WHERE id=$2 AND ${UNFILLED_APPROVAL} RETURNING id`,
        [await postgresClock(query), orderId]);
      if (changed.length !== 1) return { ok: false, reason: 'ORDER_STATE_CHANGED: entry is no longer pending approval' };
      return { ok: true };
    });
  }

  /** Expire pending approvals whose consensus window elapsed or whose stored decision is missing or invalid. */
  async expire(fence: LeaseFence, at: number): Promise<{ ok: true; expired: string[] } | { ok: false; reason: string }> {
    if (fence.name !== 'engine') throw new Error('Engine lease lost');
    return this.session.transaction(async query => {
      await lockPostgresFence(query, fence);
      await lockFinancialTables(query);
      const dbNow = await postgresClock(query);
      if (requestClockDenial(at, dbNow)) return { ok: false, reason: 'ENTRY_CLOCK_UNVERIFIED' };
      // Expired at the later of the two clocks: a lagging caller cannot keep a stale approval alive.
      const judgedAt = Math.max(at, dbNow);
      const pending = await query(`SELECT o.*, d.report AS decision_report FROM orders o LEFT JOIN decisions d ON d.id=o.decision_id
        WHERE o.account=$1 AND o.venue=$2 AND o.status='PENDING_APPROVAL' ORDER BY o.id`, [PAPER_ACCOUNT, VENUE]);
      const expired: string[] = [];
      for (const row of pending) {
        const report = readApproval(approvalRow(row), row.decision_report == null ? null : String(row.decision_report));
        const expiresAt = report ? Date.parse(report.consensus.expiresAt) : NaN;
        if (Number.isFinite(expiresAt) && expiresAt > judgedAt) continue;
        const reason = Number.isFinite(expiresAt) ? 'consensus validity window elapsed' : 'approval evidence is missing or invalid';
        const changed = await query(`UPDATE orders SET status='EXPIRED', reject_reason=$1, updated_at=$2 WHERE id=$3 AND ${UNFILLED_APPROVAL} RETURNING id`,
          [reason, at, String(row.id)]);
        if (changed.length === 1) expired.push(String(row.id));
      }
      await lockPostgresFence(query, fence);
      return { ok: true, expired };
    });
  }
}
