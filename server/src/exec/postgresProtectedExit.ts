import { lockPostgresFence } from '../ops/postgresLease.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresClock, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import type { Incident } from './incidentContract.js';
import { lockActiveIncident, recoverIncidentUnit, reportIncidentUnit, type ReportResult } from './postgresIncidents.js';
import { postgresExitUnit, validateExitRequest, type PostgresExitRequest, type PostgresExitResult } from './postgresSettlement.js';

/** Same incident reason the SQLite OMS records when an exit finds no executable book (oms.ts executeExit). */
export const NO_EXECUTABLE_EXIT_REASON = 'no fresh executable price for exit';

export interface PostgresProtectedExitResult {
  exit: PostgresExitResult;
  /** The incident opened or refreshed because the exit could not be priced; null otherwise. */
  incident: ReportResult | null;
  /** Whether closing the position moved its OPEN incident to RECOVERED in the same transaction. */
  recovered: boolean;
}

/**
 * F6.02: the PostgreSQL rehearsal exit with its protection-incident latch in ONE transaction. Not wired to the
 * runtime: SQLite stays the only authoritative writer until the F2 single-writer switch.
 *
 * The incumbent SQLite OMS settles the exit and records the incident in separate transactions (oms.ts executeExit,
 * then exec/incidents.ts), so a crash between them can leave an unpriceable position without its entry block, or a
 * closed position still flagged. Here the outcome and the latch commit together:
 * - no fresh executable book (invariant #4): nothing is sold, and the incident is opened or refreshed atomically;
 * - the exit closes the position: its OPEN incident becomes RECOVERED atomically;
 * - a stale request (position closed or quantity changed by another writer) writes nothing at all.
 * Lock order: engine fence -> position -> incident -> ledger -> audit, compatible with the standalone latch
 * (fence -> incident) and owner acknowledgement (incident -> audit). The incident uses the database clock. Alerts are
 * returned, not sent: no network I/O inside a transaction; durable delivery stays F6.06.
 * An exit that throws (unverified request clock or exit policy, lost lease, database fault) rolls back whole, incident
 * included: the caller must then record the incident through the standalone fenced latch, as oms.ts executeExit does.
 * A sub-lot slice sells nothing and leaves the incident unchanged.
 */
export class PostgresProtectedExit {
  constructor(private readonly session: PostgresRehearsalSession) {}

  /**
   * `afterSettled` runs inside the same transaction once the exit has settled (never for a stale or unpriced exit),
   * before the final fence check, so rows it writes commit only with the exit (the manual close's journal row).
   */
  async settle(request: PostgresExitRequest, afterSettled?: (query: PgQuery, result: NonNullable<PostgresExitResult>) => Promise<void>):
    Promise<PostgresProtectedExitResult> {
    validateExitRequest(request);
    return this.session.transaction(async query => {
      await lockPostgresFence(query, request.fence);
      let active: Incident | null = null;
      const outcome = await postgresExitUnit(query, request, async position => { active = await lockActiveIncident(query, position.id); });
      if (outcome.kind === 'stale') return { exit: null, incident: null, recovered: false };
      const now = await postgresClock(query);
      let incident: ReportResult | null = null, recovered = false;
      if (outcome.kind === 'unpriced') incident = await reportIncidentUnit(query, active, outcome.position, NO_EXECUTABLE_EXIT_REASON, now);
      else if (outcome.result.closed) recovered = await recoverIncidentUnit(query, outcome.position.id, now);
      if (outcome.kind === 'settled' && afterSettled) {
        await afterSettled(query, outcome.result);
        await lockPostgresFence(query, request.fence);
      }
      // The latch is part of the unit: a lease lost after it rolls the exit and the incident back together.
      if (incident || recovered) await lockPostgresFence(query, request.fence);
      return { exit: outcome.kind === 'settled' ? outcome.result : null, incident, recovered };
    });
  }
}
