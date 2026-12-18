/**
 * BrainOS G3: the engine's protection lane (bot.ts protectionLane) composed over the PostgreSQL rehearsal store.
 * Not wired to the runtime: SQLite stays the only authoritative writer (ops/financialWriter.ts).
 *
 * Same order and the same containment as the incumbent lane:
 *   1. the stop monitor (any failure but a lost lease marks the monitor failing and ends the lane);
 *   2. an expired mandate revokes entry authority (contained: a failure here never skips the close or the marks);
 *   3. a draining session closes once everything is settled (an unsettled drain is not a failure);
 *   4. the portfolio marks checkpoint (a failure marks the monitor failing, so entries stay denied).
 * A lost engine lease always propagates: the caller must stop acting for this generation.
 */
import type { ExecutableMark } from '../portfolio/marksContract.js';
import { PostgresPortfolioMarks } from '../portfolio/postgresMarks.js';
import type { LeaseFence } from '../ops/leaseContract.js';
import { PostgresDurableSessions } from '../ops/postgresDurableSession.js';
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import type { BrainosSessionState } from '../ops/sessionContract.js';
import { isLeaseLost, PostgresStopMonitor, type StopMonitorMarket, type StopMonitorReport } from './postgresStopMonitor.js';

export interface PostgresProtectionLaneInput {
  fence: LeaseFence;
  market: StopMonitorMarket;
  /** Executable mark for the marks checkpoint (portfolio/executableMarks.ts executableMarkFor in process). */
  markFor: (instrument: string, qty: number, nowTs: number) => ExecutableMark | null;
  /** Valuation clock for the marks checkpoint; app time, bounded against the database clock by the checkpoint. */
  clock?: () => number;
}

export interface PostgresProtectionLaneReport {
  status: 'COMPLETED' | 'FAILED';
  /** bot.ts botStatus.monitorFailing: true denies entries until a later lane completes cleanly. */
  monitorFailing: boolean;
  reason: string | null;
  monitor: StopMonitorReport | null;
  /** Session state after the lane, or null when the store has no session row. */
  sessionState: BrainosSessionState | null;
  /** Contained, non-failing problems (the mandate expiry step), for the operator log. */
  notes: string[];
}

const DRAIN_PENDING = new Set(['SESSION_DRAIN_RECONCILIATION_INCOMPLETE', 'SESSION_NOT_DRAINING']);
const message = (e: unknown) => String((e as { message?: unknown })?.message ?? e);

export class PostgresProtectionLane {
  private readonly monitor: PostgresStopMonitor;
  private readonly sessions: PostgresDurableSessions;
  private readonly marks: PostgresPortfolioMarks;
  constructor(session: PostgresRehearsalSession) {
    this.monitor = new PostgresStopMonitor(session);
    this.sessions = new PostgresDurableSessions(session);
    this.marks = new PostgresPortfolioMarks(session);
  }

  async run(input: PostgresProtectionLaneInput): Promise<PostgresProtectionLaneReport> {
    if (input.fence.name !== 'engine') throw new Error('Engine lease required');
    const notes: string[] = [];
    const failed = (reason: string, monitor: StopMonitorReport | null, sessionState: BrainosSessionState | null = null)
      : PostgresProtectionLaneReport => ({ status: 'FAILED', monitorFailing: true, reason, monitor, sessionState, notes });

    let monitor: StopMonitorReport;
    try { monitor = await this.monitor.run({ fence: input.fence, market: input.market }); }
    catch (e) { if (isLeaseLost(e)) throw e; return failed(`stop monitor: ${message(e)}`, null); }

    let state: BrainosSessionState | null = null;
    try { state = (await this.sessions.drainExpiredMandate(input.fence))?.state ?? null; }
    catch (e) { if (isLeaseLost(e)) throw e; notes.push(`mandate expiry: ${message(e)}`); }

    if (state === 'CLOSING_DRAINING_ENTRIES') {
      try { state = (await this.sessions.finishClose(input.fence))?.state ?? state; }
      catch (e) { if (isLeaseLost(e)) throw e; if (!DRAIN_PENDING.has(message(e))) return failed(`session close: ${message(e)}`, monitor, state); }
    }

    try {
      const result = await this.marks.checkpoint({ fence: input.fence, at: (input.clock ?? Date.now)(), markFor: input.markFor });
      if (!result.ok) return failed(`portfolio marks: ${result.reason}`, monitor, state);
    } catch (e) { if (isLeaseLost(e)) throw e; return failed(`portfolio marks: ${message(e)}`, monitor, state); }

    return { status: 'COMPLETED', monitorFailing: false, reason: null, monitor, sessionState: state, notes };
  }
}
