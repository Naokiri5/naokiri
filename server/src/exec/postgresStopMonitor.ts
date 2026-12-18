/**
 * PostgreSQL port of the paper stop monitor (oms.ts monitorPositions), BrainOS G3. Not wired to the runtime: SQLite
 * stays the only authoritative writer until the owner's switch.
 *
 * Per open position, in open order, exactly as SQLite does:
 * - the shared pure plan (exec/protectionPlan.ts) decides the trailed stop, the targets hit, a time exit and the fills;
 *   an unusable quote, an unsupported direction or damaged exit metadata opens (or refreshes) the protection incident;
 * - before any write, a fresh executable book must absorb the COMBINED exit size, after what this pass already sold on
 *   the same instrument (invariant #4: never a ticker fill); otherwise nothing is sold and the incident is opened;
 * - ONE transaction under the engine fence: compare-and-set the exit state against the snapshot the plan used (a
 *   position changed by another writer is skipped and re-evaluated next pass), move the active stop, journal a trailed
 *   stop, then settle every fill through the shared PostgreSQL exit unit; if any fill cannot execute the whole pass
 *   rolls back, so a target is never marked done without its quantity sold;
 * - after COMMIT the protection is re-checked: a closed position, or a canonical stop whose full open size a fresh book
 *   absorbs, recovers the incident; anything else reports it.
 * Market reads are synchronous callbacks; notices and alerts are returned for delivery after COMMIT (no network I/O in a
 * transaction). A lost engine lease is raised, never reported as an incident.
 */
import type { LeaseFence } from '../ops/leaseContract.js';
import { lockPostgresFence } from '../ops/postgresLease.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresClock, type PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { J } from '../db/db.js';
import { appendPostgresJournal } from '../journal/postgresJournal.js';
import { PAPER_ACCOUNT, type PositionRow } from '../portfolio/ledger.js';
import { postgresOpenPositions } from '../risk/postgresGate.js';
import { PAPER_STOP_TYPE, VENUE } from './paperOrders.js';
import { PostgresProtectionIncidents, type ReportResult } from './postgresIncidents.js';
import { postgresExitFeeRate } from './postgresManualClose.js';
import { lockFinancialTables } from './postgresUnit.js';
import { NO_EXECUTABLE_EXIT_REASON } from './postgresProtectedExit.js';
import { canonicalActiveStopPostgres } from './postgresRecovery.js';
import { postgresExitUnit, validateExitRequest, type PostgresExitRequest, type PostgresExitResult } from './postgresSettlement.js';
import { planProtectionPass, quoteAgeOk, STOP_TIGHTENED_SUMMARY, triggeredTargets, type ProtectionPass, type ProtectionQuote } from './protectionPlan.js';

/** The market reads a pass needs, from the same in-process market store the SQLite monitor reads. */
export interface StopMonitorMarket {
  quote(instrument: string): ProtectionQuote | null | undefined;
  lot(instrument: string): { stepSize: number; minQty: number };
  priceExit(instrument: string): PostgresExitRequest['priceExit'];
  /** A fresh executable book that absorbs a SELL of `qty` at `nowTs` (bookFreshForExecution and a full walkBook). */
  bookAbsorbs(instrument: string, qty: number, nowTs: number): boolean;
}
export interface StopMonitorContext { fence: LeaseFence; market: StopMonitorMarket }

export interface StopMonitorPositionResult {
  positionId: string;
  outcome: 'held' | 'exited' | 'closed' | 'stale' | 'unprotected';
  /** The incident reason when the position could not be verified protected. */
  reason?: string;
  incident?: ReportResult;
  recovered?: boolean;
}
export interface StopMonitorReport {
  positions: StopMonitorPositionResult[];
  /** Autopsy notices of closed positions, for delivery after COMMIT. */
  notices: NonNullable<NonNullable<PostgresExitResult>['notice']>[];
}

class StaleSnapshot extends Error {}
class ExitUnavailable extends Error {}

const ACTIVE_STOP = `position_id=$1 AND account=$2 AND client_order_id=$3 AND instrument=$4 AND venue=$5 AND type=$6
  AND side='SELL' AND purpose='PROTECTIVE_STOP' AND status='ACTIVE'`;
const stopScope = (p: PositionRow) => [p.id, PAPER_ACCOUNT, `stop-${p.id}`, p.instrument, VENUE, PAPER_STOP_TYPE];
const failure = (e: unknown) => `exit failed: ${String((e as { message?: unknown })?.message ?? e).slice(0, 160)}`;
/** Market and book timestamps come from the app clock; the database clock may judge them only while the two agree. */
export const MAX_DB_CLOCK_SKEW_MS = 1_000;
export const CLOCK_SKEW_REASON = 'database clock disagrees with the market clock — stop cannot be evaluated';
/** Messages thrown by lockPostgresFence, the fenced session units and the lease module when this generation lost the engine. */
export const isLeaseLost = (e: unknown) => /Engine lease (lost|required)|lease epoch|lease identity/i.test(String((e as { message?: unknown })?.message ?? e));

export class PostgresStopMonitor {
  private readonly incidents: PostgresProtectionIncidents;
  constructor(private readonly session: PostgresRehearsalSession) { this.incidents = new PostgresProtectionIncidents(session); }

  async run(ctx: StopMonitorContext): Promise<StopMonitorReport> {
    if (ctx.fence.name !== 'engine') throw new Error('Engine lease required');
    await this.incidents.sweepClosedPositions(ctx.fence);
    const open = await this.session.readSnapshot(query => postgresOpenPositions(query, PAPER_ACCOUNT));
    const report: StopMonitorReport = { positions: [], notices: [] };
    const consumedByInstrument = new Map<string, number>();
    for (const p of open) report.positions.push(await this.pass(p, ctx, consumedByInstrument, report.notices));
    return report;
  }

  private async unprotected(ctx: StopMonitorContext, p: PositionRow, reason: string): Promise<StopMonitorPositionResult> {
    return { positionId: p.id, outcome: 'unprotected', reason, incident: await this.incidents.report(ctx.fence, p, reason) };
  }

  private async pass(p: PositionRow, ctx: StopMonitorContext, consumedByInstrument: Map<string, number>,
    notices: StopMonitorReport['notices']): Promise<StopMonitorPositionResult> {
    const nowTs = await this.session.readSnapshot(postgresClock);
    if (Math.abs(nowTs - Date.now()) > MAX_DB_CLOCK_SKEW_MS) return this.unprotected(ctx, p, CLOCK_SKEW_REASON);
    const previouslyConsumed = consumedByInstrument.get(p.instrument) ?? 0;
    const quote = ctx.market.quote(p.instrument);
    let pass: ProtectionPass;
    try { pass = planProtectionPass(p, quote, nowTs); } catch (e) { return this.unprotected(ctx, p, failure(e)); }
    if (pass.kind === 'unprotected') return this.unprotected(ctx, p, pass.reason);
    if (pass.exitQty > 0 && !ctx.market.bookAbsorbs(p.instrument, previouslyConsumed + Math.min(pass.exitQty, p.qty), nowTs))
      return this.unprotected(ctx, p, NO_EXECUTABLE_EXIT_REASON);

    let consumed = previouslyConsumed, closed = false, exited = false;
    const settledNotices: StopMonitorReport['notices'] = [];
    try {
      await this.session.transaction(async query => {
        consumed = previouslyConsumed; closed = false; exited = false; settledNotices.length = 0;
        await lockPostgresFence(query, ctx.fence);
        await this.settlePass(query, p, pass, ctx, quote!.ts, () => consumed, qty => { consumed += qty; }, result => {
          exited ||= result.qty > 0; closed ||= result.closed;
          if (result.notice) settledNotices.push(result.notice);
        });
        await lockPostgresFence(query, ctx.fence);
      });
    } catch (e) {
      if (e instanceof StaleSnapshot) return { positionId: p.id, outcome: 'stale' };
      if (isLeaseLost(e)) throw e;
      return this.unprotected(ctx, p, e instanceof ExitUnavailable ? NO_EXECUTABLE_EXIT_REASON : failure(e));
    }
    consumedByInstrument.set(p.instrument, consumed);
    notices.push(...settledNotices);
    const outcome = closed ? 'closed' : exited ? 'exited' : 'held';
    return { positionId: p.id, outcome, ...(await this.verify(p, ctx, consumed, closed)) };
  }

  /** The write half of one pass, inside the caller's transaction (lock order: fence -> position -> ledger -> audit). */
  private async settlePass(query: PgQuery, p: PositionRow, pass: Extract<ProtectionPass, { kind: 'pass' }>, ctx: StopMonitorContext,
    quoteTs: number, consumed: () => number, addConsumed: (qty: number) => void,
    onSettled: (result: NonNullable<PostgresExitResult>) => void) {
    const { state: st, metadata: meta, fills } = pass;
    // Same order as the exit unit (position, then ledger): the gate's position reads rely on the ledger lock.
    await query(`SELECT id FROM positions WHERE id=$1 AND account=$2 FOR UPDATE`, [p.id, PAPER_ACCOUNT]);
    await lockFinancialTables(query);
    // The plan's quote must still be executable after the lock waits (monitorPositions re-reads the clock in tx()).
    const nowTs = await postgresClock(query);
    if (Math.abs(nowTs - Date.now()) > MAX_DB_CLOCK_SKEW_MS || !quoteAgeOk(quoteTs, nowTs)) throw new ExitUnavailable();
    // Compare-and-set against the snapshot the plan was computed from (monitorPositions' CAS).
    const cas = await query(`UPDATE positions SET stop_price=$1, targets=$2, mfe=$3, mae=$4 WHERE id=$5 AND account=$6
      AND status='OPEN' AND qty=$7 AND stop_price=$8 AND targets=$9 RETURNING id`,
    [st.stop, J(meta), st.mfe, st.mae, p.id, PAPER_ACCOUNT, p.qty, p.stop_price, p.targets]);
    if (cas.length !== 1) throw new StaleSnapshot();
    if (st.stop !== p.stop_price) {
      await query(`UPDATE orders SET stop_price=$7, updated_at=$8 WHERE ${ACTIVE_STOP}`, [...stopScope(p), st.stop, nowTs]);
      await appendPostgresJournal(query, 'EXIT', STOP_TIGHTENED_SUMMARY(p.instrument, st.stop), nowTs, p.id);
    }
    const feeRate = fills.length ? await postgresExitFeeRate(query) : 0;
    const triggered = triggeredTargets(pass);
    let targetIndex = 0, targetsChanged = false;
    for (const f of fills) {
      const [row] = await query(`SELECT qty FROM positions WHERE id=$1 AND account=$2 AND status='OPEN'`, [p.id, PAPER_ACCOUNT]);
      if (!row) throw new StaleSnapshot();
      const request: PostgresExitRequest = { positionId: p.id, wantQty: f.reason === 'TIME' ? Infinity : f.qty, reason: f.reason, feeRate,
        fence: ctx.fence, expectedQty: Number(row.qty), lot: ctx.market.lot(p.instrument), priceExit: ctx.market.priceExit(p.instrument),
        consumedQty: consumed(), at: nowTs };
      validateExitRequest(request);
      const outcome = await postgresExitUnit(query, request);
      if (outcome.kind === 'stale') throw new StaleSnapshot();
      if (outcome.kind === 'unpriced') throw new ExitUnavailable();
      const result = outcome.result;
      addConsumed(result.qty);
      onSettled(result);
      if (f.reason === 'TARGET') {
        const target = triggered[targetIndex++];
        if (result.qty === 0 && target) { target.done = false; targetsChanged = true; }
      }
      if (result.closed) {
        // A target can absorb an unsellable remainder. Later targets have no corresponding fill.
        for (const target of triggered.slice(targetIndex)) { target.done = false; targetsChanged = true; }
        break;
      }
    }
    if (targetsChanged) await query('UPDATE positions SET targets=$1 WHERE id=$2', [J(meta), p.id]);
  }

  /** After COMMIT: recover the incident when the position is closed or verifiably protected, otherwise report it. */
  private async verify(p: PositionRow, ctx: StopMonitorContext, consumed: number, closed: boolean)
    : Promise<Pick<StopMonitorPositionResult, 'reason' | 'incident' | 'recovered'>> {
    if (closed) return { recovered: await this.incidents.markRecovered(ctx.fence, p.id) };
    const checkedAt = await this.session.readSnapshot(postgresClock);
    const left = await this.session.readSnapshot(async query =>
      (await query(`SELECT status FROM positions WHERE id=$1 AND account=$2`, [p.id, PAPER_ACCOUNT]))[0]);
    if (left?.status === 'CLOSED') return { recovered: await this.incidents.markRecovered(ctx.fence, p.id) };
    const report = async (reason: string) => ({ reason, incident: await this.incidents.report(ctx.fence, p, reason) });
    if (!left || !(await canonicalActiveStopPostgres(this.session, p.id))) return report('canonical protective stop missing or invalid');
    const quote = ctx.market.quote(p.instrument);
    const quoteFresh = !!quote && quoteAgeOk(quote.ts, checkedAt);
    const openQty = (await this.session.readSnapshot(query => postgresOpenPositions(query, PAPER_ACCOUNT)))
      .filter(o => o.instrument === p.instrument).reduce((sum, o) => sum + o.qty, 0);
    if (quoteFresh && ctx.market.bookAbsorbs(p.instrument, consumed + openQty, checkedAt))
      return { recovered: await this.incidents.markRecovered(ctx.fence, p.id) };
    return report(quoteFresh ? 'order book missing, stale or too thin to execute the stop' : 'price expired while evaluating protection');
  }
}
