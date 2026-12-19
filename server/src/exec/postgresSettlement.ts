import { uid } from '../core/util.js';
import { lossUnits } from '../choice/bundlePlanner.js';
import type { BundleLegReceipt } from './bundleContract.js';
import { P } from '../db/db.js';
import type { DecisionReport } from '../decision/engine.js';
import { QUALITY_LIMITS } from '../market/quality.js';
import type { LeaseFence } from '../ops/leaseContract.js';
import { lockPostgresFence } from '../ops/postgresLease.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { executablePortfolioMarks } from '../portfolio/executableMarks.js';
import { valueOpenPositions, type ValuedPosition } from '../portfolio/marksContract.js';
import { checkedUnits, fromUnits, LEDGER_BALANCE_PROJECTION, toUnits } from '../portfolio/money.js';
import { aggregateOpenRisk, entryLossPerUnit, positionCapacityDenials } from '../risk/exposure.js';
import { DEFAULT_POLICY, RiskPolicy } from '../risk/policy.js';
import { evaluateRiskPostgresLocked, type PostgresGateHost } from '../risk/postgresGate.js';
import { issueEntryAuthorization } from './authorization.js';
import type { Mode } from '../core/mode.js';
import { buildPaperFillEvent, PAPER_FILL_TOPIC, paperFillSnapshotId } from './fillEvents.js';
import { approvalBounds, matchesApproval, PAPER_STOP_TYPE, readApproval, UNFILLED_APPROVAL, VENUE, type ApprovalOrder } from './paperOrders.js';
import { readPostgresEntryReceipt } from './postgresEntryReceipt.js';
import { postgresDecisionEvidenceDenial } from '../decision/postgresCommitment.js';
import { appendPostgresJournal } from '../journal/postgresJournal.js';
import { autopsyRecord, exitJournalSummary } from './exitJournal.js';
import { paperRecoveryQueries } from './recoveryContract.js';
import { entryFillDenial, planEntrySettlement, planExitSettlement, settleableExitPosition, sizeExitQuantity,
  type EntrySizing, type EntryTarget, type ExitFillInput, type ExitPositionInput } from './settlementContract.js';
import { readLocked } from '../ops/postgresDurableSession.js';
import { postgresEntryDenial, readPostgresAuthorityFacts } from '../ops/postgresEntryAuthority.js';
import { sessionBoundToLease, type DurableBrainosSession } from '../ops/sessionContract.js';
import { completeMandate, LANE_SCOPE, type EntryScope, type TradingMandate } from '../ops/tradingMandateContract.js';

import { mandateCapitalVerdict } from '../ops/tradingMandate.js';
import { foldSessionCapital, sessionCapitalSql, SESSION_CAPITAL_PARAMS, type Booking } from '../portfolio/sessionCapital.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { appendPostgresAudit, lockFinancialTables, requestClockDenial } from './postgresUnit.js';

/** Same identity scope the SQLite OMS uses for every active-stop mutation. */
const ACTIVE_STOP_SCOPE = `position_id=$1 AND account=$2 AND client_order_id=$3 AND instrument=$4 AND venue=$5 AND type=$6
  AND side='SELL' AND purpose='PROTECTIVE_STOP' AND status='ACTIVE'`;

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
/** `notice` is the closed position's autopsy notice, returned for delivery after COMMIT (no network I/O in the unit). */
export type PostgresExitResult = { price: number; pnl: number; closed: boolean; qty: number; orderId?: string; fillId?: string;
  notice?: { level: 'INFO' | 'WARNING'; title: string; body: string } } | null;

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
    validateExitRequest(request);
    return this.session.transaction(async query => {
      await lockPostgresFence(query, request.fence);
      const outcome = await postgresExitUnit(query, request);
      return outcome.kind === 'settled' ? outcome.result : null;
    });
  }
}

export function validateExitRequest(request: PostgresExitRequest) {
  if (request.fence.name !== 'engine') throw new Error('Engine lease lost');
  const consumedQty = request.consumedQty ?? 0;
  if (!Number.isFinite(request.expectedQty) || !Number.isFinite(consumedQty) || consumedQty < 0) throw new Error('EXIT_REQUEST_INVALID');
}

/**
 * What one exit unit did: 'stale' (the position is no longer open at the observed quantity, nothing written),
 * 'unpriced' (still open, but no fresh executable book absorbs the exit, nothing written: invariant #4) or 'settled'
 * (the order, fill, ledger, position and stop rows are written, or a sub-lot slice sold nothing).
 */
export type PostgresExitOutcome =
  | { kind: 'stale' }
  | { kind: 'unpriced'; position: { id: string; instrument: string } }
  | { kind: 'settled'; position: { id: string; instrument: string }; result: NonNullable<PostgresExitResult> };

/**
 * The exit write unit under the caller's engine fence. `afterPositionLock` runs once the open position is locked and
 * before the ledger and audit locks, so a caller can take further per-position locks in the shared order
 * (fence -> position -> incident -> ledger -> audit).
 */
export async function postgresExitUnit(query: PgQuery, request: PostgresExitRequest,
  afterPositionLock?: (position: { id: string; instrument: string }) => Promise<void>): Promise<PostgresExitOutcome> {
  const consumedQty = request.consumedQty ?? 0;
  const row = (await query(`SELECT id,instrument,direction,status,qty,entry_price,realized_pnl,decision_id,strategy
    FROM positions WHERE id=$1 AND account=$2 FOR UPDATE`, [request.positionId, PAPER_ACCOUNT]))[0];
  const position = row ? {
    id: String(row.id), instrument: String(row.instrument), direction: String(row.direction), status: String(row.status),
    qty: Number(row.qty), entry_price: Number(row.entry_price), realized_pnl: Number(row.realized_pnl),
  } satisfies ExitPositionInput : null;
  if (!settleableExitPosition(position) || position.qty !== request.expectedQty) return { kind: 'stale' };
  const locked = { id: position.id, instrument: position.instrument };
  const { qty, remaining } = sizeExitQuantity(position.qty, request.wantQty, request.lot.stepSize, request.lot.minQty);
  if (!(qty > 0)) return { kind: 'settled', position: locked, result: { price: 0, pnl: 0, closed: false, qty: 0 } };
  await afterPositionLock?.(locked);

  // Serialize with every ledger/audit writer (same order as the allocation port) BEFORE pricing, so a fill is
  // never priced and then held behind a lock wait.
  await lockFinancialTables(query);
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
  if (!fill || fill.basis !== 'BOOK') return { kind: 'unpriced', position: locked };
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
  // The journal rows SQLite writes after its exit commits (EXIT, then AUTOPSY on close), here inside the unit, so they
  // commit or roll back with the exit they describe. Same wording (exec/exitJournal.ts).
  await appendPostgresJournal(query, 'EXIT', exitJournalSummary(plan.instrument, plan.qty, plan.price, plan.reason, plan.pnl, fill.basis),
    plan.at, plan.positionId, { fill, fee: plan.fee, reason: plan.reason });
  let notice: NonNullable<PostgresExitResult>['notice'];
  if (plan.closed) {
    const closedRow = (await query(`SELECT instrument, strategy, planned_risk, realized_pnl, exit_reason, closed_at::text AS closed_at,
      opened_at::text AS opened_at, mfe, mae, fees FROM positions WHERE id=$1`, [plan.positionId]))[0];
    const closedPosition = { instrument: String(closedRow.instrument), strategy: String(closedRow.strategy),
      planned_risk: Number(closedRow.planned_risk), realized_pnl: Number(closedRow.realized_pnl), exit_reason: String(closedRow.exit_reason),
      closed_at: Number(closedRow.closed_at), opened_at: Number(closedRow.opened_at), mfe: Number(closedRow.mfe),
      mae: Number(closedRow.mae), fees: Number(closedRow.fees) };
    // The autopsy is narrative. SQLite writes it after its exit commits, so it can never block an exit; here it is
    // inside the unit, so a malformed stored decision falls back to "decision record unavailable" and any other
    // failure leaves the row out. A protective exit must never fail because of its autopsy.
    let autopsy: ReturnType<typeof autopsyRecord> | null = null;
    try { autopsy = autopsyRecord(closedPosition, report ?? null); } catch {
      try { autopsy = autopsyRecord(closedPosition, null); } catch { autopsy = null; }
    }
    if (autopsy) {
      await appendPostgresJournal(query, 'AUTOPSY', autopsy.summary, plan.at, plan.positionId, autopsy.detail);
      notice = autopsy.notice;
    }
  }
  // Same as the SQLite path's closing assertWriteFence: a lease lost mid-unit rolls everything back.
  await lockPostgresFence(query, request.fence);
  return { kind: 'settled', position: locked, result: { price: plan.price, pnl: plan.pnl, closed: plan.closed, qty: plan.qty, orderId, fillId,
    ...(notice ? { notice } : {}) } };
}

export interface PostgresEntryRequest {
  fence: LeaseFence;
  /** Execution timestamp; must be within the executable quote-age bound of the database clock. */
  at: number;
  /** The decision being executed; the consensus expiry and strategy identity come from it. */
  report: DecisionReport;
  /**
   * Exact output of the canonical risk gate and entry authorization (SQLite-evaluated, F6.04), bound to this decision,
   * instrument and expiry. The gate is also re-run on PostgreSQL state under this unit's locks (`riskGate`) and this
   * authorization must fit inside the one it issues.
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
   * (`basis: 'BOOK'`, invariant #4) with that exact book's timestamp, or a reason.
   */
  priceEntry: (qty: number, nowTs: number) => { price: number; impactBps: number; basis: string; bookAt?: number } | { reason: string };
  /**
   * 'bot' (default) books a PAPER_TRADE decision. 'owner' executes the owner's approval: it requires the matching
   * PENDING_APPROVAL order and the stored decision behind it, and books or rejects that same order (oms.decideApproval).
   */
  actor?: 'bot' | 'owner';
  /**
   * Required: the canonical risk gate is re-run on PostgreSQL state inside this unit, under its fence and financial
   * locks (BrainOS G2), exactly where SQLite re-runs it under its write lock. A request without it is refused. The booking needs the gate to allow it
   * now, and the supplied authorization must fit inside the one the gate issues (same policy version, no larger
   * quantity, limit price or cost). Host inputs: storage capacity of the PostgreSQL host.
   */
  riskGate: PostgresGateHost;
  /**
   * The rest of the entry authority judged on this store under the unit's locks (ops/postgresEntryAuthority.ts, the shared
   * paperSpotEntryDenial rule): reconciliation, protection checkpoint and runtime integrity, besides the session checks.
   * Required: a request without it is refused with STORE_AUTHORITY_REQUIRED. `offline` is the runtime's own setting
   * (config.offline), as the incumbent reads it.
   */
  storeAuthority: { offline: boolean };
}
export type PostgresEntryResult = { ok: true; orderId: string; positionId: string; costUnits: number } | { ok: false; reason: string; recorded?: true };

const lower = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]));
const intOrNull = (v: unknown) => (v == null ? v : postgresInteger(String(v)));
/** Session-era bookings from PostgreSQL, typed exactly as the SQLite projection (exact unit sums as bigint). */
export async function postgresBookings(query: PgQuery, since: number): Promise<Booking[]> {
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

/** SQLite reject() for a new entry: a REJECTED entry order under the candidate's client order id, journaled with it. */
export async function insertPostgresEntryRejection(query: PgQuery, report: DecisionReport, reason: string, at: number) {
  await query(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,limit_price,stop_price,status,purpose,
    position_id,decision_id,reject_reason,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'BUY','MARKET',0,NULL,NULL,'REJECTED','ENTRY',NULL,$6,$7,$8,$8)`,
  [uid('ord'), `entry-${report.candidateId}`, PAPER_ACCOUNT, VENUE, report.instrumentId, report.id, reason, at]);
  await appendPostgresJournal(query, 'ORDER', `Entry rejected for ${report.asset}: ${reason}`, at, report.id);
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

type EntryControl = { mode?: unknown; pausedNewOrders?: unknown; emergency?: unknown; updatedAt?: unknown };

async function lockEntryControl(query: PgQuery): Promise<EntryControl | null> {
  const [row] = await query(`SELECT value FROM settings WHERE key='control' FOR SHARE`);
  try { return row ? P<EntryControl>(String(row.value)) : null; }
  catch { return null; }
}

/**
 * Session, mandate, fence and owner-control admission under the caller's locks, in paperSpotEntryDenial order with its
 * exact reasons (conflicts: nothing is recorded). Reconciliation, protection checkpoint and runtime integrity are still
 * supplied by the incumbent runtime (F6.03/F6.04). `approvalMode` admits APPROVAL mode as SQLite does for approval
 * queueing and owner execution; automatic entries require PAPER.
 */
function entryAdmission(session: DurableBrainosSession | null, control: EntryControl | null, input: {
  report: DecisionReport; fence: LeaseFence; admission: PostgresEntryRequest['admission']; at: number; judgedAt: number;
  entryCreatedAt: number; approvalMode: boolean;
}): { reason: string } | { session: DurableBrainosSession; mandate: TradingMandate } {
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
  const modeAllowed = control?.mode === 'PAPER' || (input.approvalMode && control?.mode === 'APPROVAL');
  if (!control || control.pausedNewOrders !== false || control.emergency !== false || !modeAllowed)
    return { reason: 'SESSION_OWNER_ENTRY_HALT' };
  const started = session.started_at ?? 0;
  if (typeof control.updatedAt !== 'number' || control.updatedAt > started) return { reason: 'SESSION_OWNER_CONTROL_CHANGED' };
  const createdAt = input.entryCreatedAt;
  if (!Number.isSafeInteger(createdAt) || createdAt < started || createdAt > at) return { reason: 'ENTRY_EVIDENCE_OUTSIDE_SESSION' };
  return { session, mandate };
}

const paperRecovery = paperRecoveryQueries('postgres');

/** Read account capacity while the caller holds the same financial locks as settlement and exits. */
async function portfolioEntryDenial(query: PgQuery, input: {
  instrument: string; cashUnits: number; prospectiveLoss: number; policy: RiskPolicy;
}): Promise<{ reason: string } | { valuationAt: number; bookValidUntil: number }> {
  const { instrument, cashUnits, prospectiveLoss, policy } = input;
  const [protection] = await query(`SELECT (${paperRecovery.unresolved})::text AS unresolved,
    (${paperRecovery.missingStops})::text AS missing_stops`, [PAPER_ACCOUNT, VENUE, PAPER_STOP_TYPE]);
  if (postgresInteger(protection?.unresolved) !== 0) return { reason: 'UNRECONCILED_PAPER_ORDERS' };
  if (postgresInteger(protection?.missing_stops) !== 0) return { reason: 'POSITION_PROTECTION_INVALID' };
  const positions: ValuedPosition[] = (await query(`SELECT instrument,direction,qty,entry_price,stop_price FROM positions
    WHERE account=$1 AND status='OPEN' ORDER BY opened_at,id`, [PAPER_ACCOUNT])).map(row => ({
    instrument: String(row.instrument), direction: String(row.direction), qty: Number(row.qty),
    entry_price: Number(row.entry_price), stop_price: Number(row.stop_price),
  }));
  const [capacityDenial] = positionCapacityDenials(positions, instrument, policy.maxConcurrentPositions);
  if (capacityDenial) return { reason: capacityDenial };
  const valuationAt = await postgresClock(query);
  const marks = executablePortfolioMarks(positions, valuationAt);
  const valuation = valueOpenPositions(fromUnits(cashUnits), 0, positions, marks);
  if (valuation.marksMissing.length) return { reason: `POSITION_MARKS_MISSING:${valuation.marksMissing.join(',')}` };
  if (valuation.stopsCrossed.length) return { reason: `POSITION_STOP_CROSSED:${valuation.stopsCrossed.join(',')}` };
  if (![valuation.equity, valuation.openRisk, prospectiveLoss].every(Number.isFinite) ||
      valuation.equity <= 0 || valuation.openRisk < 0 || prospectiveLoss <= 0) return { reason: 'ACCOUNT_RISK_UNVERIFIED' };
  const { denial } = aggregateOpenRisk(valuation.equity, valuation.openRisk, prospectiveLoss, policy.maxOpenRiskPct);
  if (denial) return { reason: denial };
  return { valuationAt, bookValidUntil: Math.min(...[...marks.values()].map(mark => mark.bookAt + QUALITY_LIMITS.maxExecBookAgeMs)) };
}

/**
 * Isolated PostgreSQL rehearsal port of the SQLite entry write unit (oms.ts submitEntryInternal after its risk gate),
 * F1 increment 2. Not wired to the runtime: SQLite stays the only authoritative writer. Lock order engine fence ->
 * session -> ledger -> audit, then every money gate is re-checked under those locks: duplicate client order, policy
 * version, running session bound to this fence, mandate expiry/scope/strategy/policy, consensus expiry, executable
 * fill limits, exact cash units and the session capital ceiling. Competing entries serialize on the same locks and
 * cannot spend the same cash, position slot or aggregate risk capacity. Execution refusals are recorded as REJECTED
 * orders like SQLite reject(); automatic admission conflicts write nothing.
 */
export class PostgresEntrySettlement {
  constructor(private readonly session: PostgresRehearsalSession) {}

  async settle(request: PostgresEntryRequest): Promise<PostgresEntryResult> {
    if (request.fence.name !== 'engine') throw new Error('Engine lease lost');
    const { report, authorization: auth } = request;
    if (report.source === 'MANUAL') return { ok: false, reason: 'MANUAL_ANALYSIS_HAS_NO_ENTRY_AUTHORITY' };
    const result = await this.session.transaction(async query => {
      await lockPostgresFence(query, request.fence);
      const locked = await readLocked(query);
      await lockFinancialTables(query);
      return settlePostgresEntryUnit(query, request, locked);
    });
    if (!('recoverOrderId' in result)) return result;
    return this.session.readSnapshot(async query => {
      const [row] = await query('SELECT * FROM orders WHERE id=$1', [result.recoverOrderId]);
      const receipt = row && row.qty === auth.qty ? await readPostgresEntryReceipt(query, report, row, auth.policyVersion) : null;
      return receipt ?? { ok: false, reason: `DUPLICATE: order ${result.recoverOrderId} already FILLED` };
    });
  }
}

/**
 * One leg of an atomic PAPER bundle inside the bundle's transaction (oms.ts BundleExecutionScope). Refusals are not
 * recorded: the bundle rolls back as a whole. The leg must fit its equal share of the bundle's cost and risk budgets
 * and have fresh executable exit depth for its full quantity, judged at the same database instant as its pricing.
 */
export interface PostgresBundleLegScope {
  costUnits: number; riskUnits: number;
  exitDepthVerified: (qty: number, nowTs: number) => boolean;
  receipts: BundleLegReceipt[];
}

/** The locked owner-control mode; anything unrecognised reads as OBSERVE, which cannot be authorized. */
const lockedMode = (control: EntryControl | null): Mode =>
  (['OBSERVE', 'PAPER', 'APPROVAL', 'BOUNDED_LIVE'] as const).find(m => m === control?.mode) ?? 'OBSERVE';

/**
 * Last-moment canonical risk gate on PostgreSQL state under the unit's locks, as submitEntryInternal runs evaluateRisk
 * under SQLite's write lock: the same proposal, bundle reduction and allow rule, then the supplied authorization must fit
 * inside the one this decision issues. Returns the refusal reason, or the gate's sizing for the fill checks.
 */
async function postgresGateDenial(query: PgQuery, request: PostgresEntryRequest, actor: 'bot' | 'owner', control: EntryControl | null,
  consensusExpiresAt: number, bundle?: PostgresBundleLegScope): Promise<{ reason: string } | { sizing: EntrySizing }> {
  const { report, authorization: auth, at } = request;
  const fresh = await evaluateRiskPostgresLocked(query, {
    instrumentId: report.instrumentId, strategyId: report.strategy.id, strategyVersion: report.strategy.version, side: 'buy',
    entryPrice: report.entryRef, stopPrice: report.stopLoss, idempotencyKey: `entry-${report.candidateId}`, traceId: report.traceId,
    ...(bundle ? { reduction: { maxCost: fromUnits(bundle.costUnits), maxLoss: fromUnits(bundle.riskUnits) } } : {}),
  }, at, request.riskGate);
  const allowed = fresh.decision === 'ALLOW' || (fresh.decision === 'NEEDS_REVIEW' && actor === 'owner');
  if (!allowed || !fresh.sizing) return { reason: `LAST_MOMENT_RISK_${fresh.decision}: ${fresh.reasonCodes.join('; ')}` };
  const issued = issueEntryAuthorization(fresh, { account: PAPER_ACCOUNT, instrumentId: report.instrumentId, decisionId: report.id,
    actor, mode: lockedMode(control), issuedAt: at, expiresAt: consensusExpiresAt });
  if ('reason' in issued) return { reason: issued.reason };
  const gate = issued.authorization;
  if (gate.policyVersion !== auth.policyVersion || auth.qty > gate.qty || auth.limitPrice > gate.limitPrice || auth.maxCost > gate.maxCost)
    return { reason: `AUTHORIZATION_EXCEEDS_POSTGRES_GATE: authorized ${auth.qty} at ${auth.limitPrice} (v${auth.policyVersion}), gate allows ${gate.qty} at ${gate.limitPrice} (v${gate.policyVersion})` };
  return { sizing: fresh.sizing };
}

/**
 * The entry write unit under the caller's fence, session and financial locks. Shared by the single entry above and
 * the bundle port, so both book exactly the same order, fill, position, protective stop, ledger and fill evidence.
 */
export async function settlePostgresEntryUnit(query: PgQuery, request: PostgresEntryRequest, locked: DurableBrainosSession | null,
  bundle?: PostgresBundleLegScope): Promise<PostgresEntryResult | { recoverOrderId: string }> {
  const { report, authorization: auth } = request;
  const actor = request.actor ?? 'bot';
  if (report.source === 'MANUAL') return { ok: false, reason: 'MANUAL_ANALYSIS_HAS_NO_ENTRY_AUTHORITY' };
  if (bundle && actor !== 'bot') return { ok: false, reason: 'BUNDLE_REQUIRES_AUTOMATIC_ENTRY' };
  // Required: a request without it (an untyped caller) is refused before anything is judged or written.
  if (typeof request.storeAuthority?.offline !== 'boolean') return { ok: false, reason: 'STORE_AUTHORITY_REQUIRED: the entry authority must be judged on PostgreSQL inside the unit' };
  const coid = `entry-${report.candidateId}`;
  const row = (await query('SELECT * FROM orders WHERE client_order_id=$1', [coid]))[0];
  const pending = row ? approvalRow(row) : null;
  // Identify a committed entry while fenced. Verify its historical receipt after releasing financial locks.
  if (row && pending?.status === 'FILLED') {
    const matchingActor = (actor === 'bot' && report.decision === 'PAPER_TRADE') ||
      (actor === 'owner' && report.decision === 'APPROVED_FOR_USER_CONFIRMATION');
    if (!bundle && matchingActor && auth.decisionId === report.id && auth.instrumentId === report.instrumentId && auth.qty === pending.qty) {
      await lockPostgresFence(query, request.fence);
      return { recoverOrderId: pending.id };
    }
    return { ok: false, reason: `DUPLICATE: order ${pending.id} already FILLED` };
  }
  const control = await lockEntryControl(query);
  const dbNow = await postgresClock(query), at = request.at;
  if (requestClockDenial(at, dbNow)) return { ok: false, reason: 'ENTRY_CLOCK_UNVERIFIED' };
  // Every expiry is judged at the later of the request and database clocks: a lagging caller cannot revive it.
  const judgedAt = Math.max(at, dbNow);
  if (auth.decisionId !== report.id || auth.instrumentId !== report.instrumentId || !Number.isFinite(auth.qty) || !(auth.qty > 0) ||
      !Number.isSafeInteger(auth.expiresAt) || auth.expiresAt <= judgedAt || !(auth.limitPrice > 0) || !Number.isFinite(auth.limitPrice) ||
      !(auth.maxCost > 0) || !Number.isFinite(auth.maxCost)) return { ok: false, reason: 'ENTRY_AUTHORIZATION_UNBOUND_OR_EXPIRED' };
  // Existing order first, exactly as submitEntryInternal: only the owner may execute a matching pending approval.
  if (pending && pending.status !== 'PENDING_APPROVAL') return { ok: false, reason: `DUPLICATE: order ${pending.id} already ${pending.status}` };
  if (pending && (actor !== 'owner' || !matchesApproval(pending, report))) return { ok: false, reason: 'PENDING_APPROVAL_MISMATCH' };
  if (actor === 'owner' && !pending) return { ok: false, reason: 'PENDING_APPROVAL_REQUIRED' };
  if (actor === 'bot' && report.decision !== 'PAPER_TRADE') return { ok: false, reason: `decision ${report.decision} does not permit automatic entry` };
  if (pending) {
    // The owner executes the stored decision the approval was raised for, never a caller-substituted report.
    const stored = (await query('SELECT report FROM decisions WHERE id=$1', [pending.decision_id]))[0];
    const approved = readApproval(pending, stored?.report == null ? null : String(stored.report));
    if (!approved || JSON.stringify(approved) !== JSON.stringify(report)) return { ok: false, reason: 'PENDING_APPROVAL_MISMATCH' };
    const unfilled = await query(`SELECT id FROM orders WHERE id=$1 AND ${UNFILLED_APPROVAL}`, [pending.id]);
    if (unfilled.length !== 1) throw new Error('ORDER_STATE_CHANGED: entry order changed before submission');
    // The owner's decision is audited before execution, whatever its outcome (oms.decideApproval).
    await appendPostgresAudit(query, 'owner', 'order.approve', { orderId: pending.id }, 'APPROVAL_AUDIT_UNVERIFIED');
  }
  /**
   * Execution refusals are recorded exactly like SQLite reject(): a REJECTED entry order under the same client
   * order id (the pending approval itself when the owner executes one), so a retry answers DUPLICATE in both
   * stores. Admission conflicts (duplicate, session, mandate, owner control, unbound request) write nothing.
   */
  const reject = async (reason: string): Promise<PostgresEntryResult> => {
    if (bundle) return { ok: false, reason };
    if (pending) {
      const changed = await query(`UPDATE orders SET status='REJECTED', reject_reason=$1, updated_at=$2 WHERE id=$3 AND ${UNFILLED_APPROVAL} RETURNING id`,
        [reason, dbNow, pending.id]);
      if (changed.length !== 1) return { ok: false, reason: 'ORDER_STATE_CHANGED: entry order changed before rejection' };
      // Journaled like SQLite reject(), but inside the unit, so the row commits only with the recorded refusal.
      await appendPostgresJournal(query, 'ORDER', `Entry rejected for ${report.asset}: ${reason}`, dbNow, report.id);
    } else await insertPostgresEntryRejection(query, report, reason, dbNow);
    // Same fence re-check as the fill path: a lease lost during the unit rolls the recorded refusal back too.
    await lockPostgresFence(query, request.fence);
    return { ok: false, reason, recorded: true };
  };
  const admitted = entryAdmission(locked, control, { report, fence: request.fence, admission: request.admission, at, judgedAt,
    entryCreatedAt: entryEvidenceAt(report, at, pending?.created_at), approvalMode: actor === 'owner' });
  if ('reason' in admitted) return { ok: false, reason: admitted.reason };
  const denial = postgresEntryDenial(await readPostgresAuthorityFacts(query, judgedAt, request.storeAuthority.offline), request.fence,
    entryEvidenceAt(report, at, pending?.created_at), { scope: request.admission.scope, strategy: report.strategy });
  if (denial) return { ok: false, reason: denial };
  const { session, mandate } = admitted;
  // Mandate-policy agreement is an admission check (SQLite mandateEntryDenial, a conflict with no row), so it is
  // judged before any refusal that records: a changed or missing policy never leaves a REJECTED order.
  const policyRow = (await query('SELECT version::text AS version, policy FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0];
  const policyVersion = policyRow ? postgresInteger(policyRow.version) : null;
  if (policyVersion === null || mandate.risk_policy_version !== policyVersion) return { ok: false, reason: 'SESSION_RISK_POLICY_CHANGED' };
  const expiresAt = Date.parse(report.consensus?.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= judgedAt) return await reject('CONSENSUS_EXPIRED: re-evaluate from fresh data');
  // The decision and its committed consensus must still be the stored, verified evidence (SQLite
  // entryDecisionEvidenceDenial at the same point): an admission conflict, so nothing is recorded.
  const evidenceDenial = await postgresDecisionEvidenceDenial(query, report, at);
  if (evidenceDenial) return { ok: false, reason: evidenceDenial };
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
  // The PostgreSQL gate's own sizing bounds the fill checks below, as SQLite uses its fresh gate's sizing. No booking
  // without it: a caller that omits the gate (untyped code) is refused, never booked on the supplied sizing alone.
  if (!request.riskGate || typeof request.riskGate !== 'object') return await reject('RISK_GATE_REQUIRED: the PostgreSQL gate must re-run inside the booking unit');
  const gated = await postgresGateDenial(query, request, actor, control, expiresAt, bundle);
  if ('reason' in gated) return await reject(gated.reason);
  const sizing = gated.sizing;

  const qty = auth.qty;
  if (bounds && qty > bounds.qty) return await reject('APPROVAL_QTY_EXCEEDED: re-evaluate before approving a larger entry');
  const pricingAt = await postgresClock(query);
  if (pricingAt < dbNow) throw new Error('ENTRY_CLOCK_REGRESSED');
  const authorityExpiresAt = Math.min(auth.expiresAt, expiresAt, mandate.expires_at);
  if (Math.max(at, pricingAt) >= authorityExpiresAt) return await reject('ENTRY_AUTHORITY_EXPIRED_BEFORE_PRICING');
  const priced = request.priceEntry(qty, pricingAt);
  if ('reason' in priced) return await reject(priced.reason);
  // Never book an entry from a ticker fallback or a partial walk (invariant #4).
  if (priced.basis !== 'BOOK') return await reject('ENTRY_FILL_NOT_EXECUTABLE_BOOK');
  const bookAt = priced.bookAt;
  if (typeof bookAt !== 'number' || !Number.isFinite(bookAt) || bookAt < 0 || bookAt > pricingAt ||
      pricingAt - bookAt > QUALITY_LIMITS.maxExecBookAgeMs) return await reject('ENTRY_BOOK_TIME_UNVERIFIED_OR_STALE');
  if (bounds && priced.price > bounds.limitPrice) return await reject('APPROVAL_PRICE_EXCEEDED: re-evaluate before approving a higher entry price');
  const checked = entryFillDenial({ fill: priced, qty, stopLoss: report.stopLoss, takeProfit: report.takeProfit as EntryTarget[],
    maxSlippageBps: pol.maxSlippageBps, feeRate: pol.feeRate, sizing });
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
  if (bundle) {
    // No bundle leg unless its entire quantity has fresh executable exit depth now (oms.ts BUNDLE_EXIT_DEPTH_UNVERIFIED).
    if (!bundle.exitDepthVerified(qty, pricingAt)) return await reject('BUNDLE_EXIT_DEPTH_UNVERIFIED');
    // The exact amounts the ledger will debit, not rounded sizing.
    if (costUnits > bundle.costUnits || lossUnits(plannedMaxLoss) > bundle.riskUnits) return await reject('BUNDLE_ALLOCATION_EXCEEDED');
  }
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

  const conservativeStopFill = report.stopLoss * (1 - pol.stopFillBufferPct / 100);
  const prospectiveLoss = Math.max(plannedMaxLoss, qty * entryLossPerUnit(auth.limitPrice, conservativeStopFill, pol.feeRate));
  const capacity = await portfolioEntryDenial(query, {
    instrument: report.instrumentId, cashUnits: availableUnits, prospectiveLoss, policy: pol,
  });
  if ('reason' in capacity) return pending ? await reject(capacity.reason) : { ok: false, reason: capacity.reason };
  if (capacity.valuationAt < pricingAt) throw new Error('ENTRY_CLOCK_REGRESSED');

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
  await appendPostgresJournal(query, 'FILL', `BUY ${qty} ${report.asset} @ ${priced.price.toPrecision(6)} (${report.strategy.id}) — stop ${report.stopLoss.toPrecision(6)}, slippage ${priced.impactBps.toFixed(1)}bps`,
    at, positionId, { decisionId: report.id, fill: { price: priced.price, impactBps: priced.impactBps, basis: priced.basis }, fee, actor, policyVersion });
  const { lease, now } = await lockPostgresFence(query, request.fence);
  if (now < capacity.valuationAt) throw new Error('ENTRY_CLOCK_REGRESSED');
  const finalTime = Math.max(at, now);
  if (finalTime >= lease.expires_at) throw new Error('Engine lease lost');
  if (finalTime >= authorityExpiresAt) throw new Error('ENTRY_AUTHORITY_EXPIRED_DURING_SETTLEMENT');
  if (finalTime > Math.min(bookAt + QUALITY_LIMITS.maxExecBookAgeMs, capacity.bookValidUntil))
    throw new Error('ENTRY_BOOK_EXPIRED_DURING_SETTLEMENT');
  bundle?.receipts.push({ decisionId: report.id, orderId, positionId, costUnits, plannedLossUnits: lossUnits(plannedMaxLoss) });
  return { ok: true, orderId, positionId, costUnits };
}

export interface PostgresApprovalRequest {
  fence: LeaseFence;
  /** Request timestamp; must be within the executable quote-age bound of the database clock. */
  at: number;
  report: DecisionReport;
  admission: PostgresEntryRequest['admission'];
  /** As PostgresEntryRequest.storeAuthority: the full entry authority on this store under the queue's locks. */
  storeAuthority: { offline: boolean };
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
    if (typeof request.storeAuthority?.offline !== 'boolean') return { ok: false, reason: 'STORE_AUTHORITY_REQUIRED: the entry authority must be judged on PostgreSQL inside the unit' };
    return this.session.transaction(async query => {
      await lockPostgresFence(query, request.fence);
      const locked = await readLocked(query);
      await lockFinancialTables(query);
      const control = await lockEntryControl(query);
      const dbNow = await postgresClock(query), at = request.at;
      if (requestClockDenial(at, dbNow)) return { ok: false, reason: 'ENTRY_CLOCK_UNVERIFIED' };
      const judgedAt = Math.max(at, dbNow);
      const admitted = entryAdmission(locked, control, { report, fence: request.fence, admission: request.admission, at,
        judgedAt, entryCreatedAt: entryEvidenceAt(report, at), approvalMode: true });
      if ('reason' in admitted) return { ok: false, reason: admitted.reason };
      const denial = postgresEntryDenial(await readPostgresAuthorityFacts(query, judgedAt, request.storeAuthority.offline), request.fence,
        entryEvidenceAt(report, at), { scope: request.admission.scope, strategy: report.strategy });
      if (denial) return { ok: false, reason: denial };
      // SQLite queueForApproval: the stored decision and its consensus must verify before anything is queued.
      const evidenceDenial = await postgresDecisionEvidenceDenial(query, report, at);
      if (evidenceDenial) return { ok: false, reason: evidenceDenial };
      // The queued order records the approval's quantity and limit price, bound to the current policy (oms.queueForApproval).
      const bounds = approvalBounds(report, judgedAt);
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
      const { lease, now } = await lockPostgresFence(query, request.fence);
      if (now < dbNow) throw new Error('ENTRY_CLOCK_REGRESSED');
      const finalTime = Math.max(at, now);
      if (finalTime >= lease.expires_at) throw new Error('Engine lease lost');
      if (finalTime >= Math.min(Date.parse(report.consensus.expiresAt), admitted.mandate.expires_at))
        throw new Error('ENTRY_AUTHORITY_EXPIRED_DURING_APPROVAL_QUEUE');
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
