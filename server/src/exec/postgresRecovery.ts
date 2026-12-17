/**
 * PostgreSQL rehearsal of exec/recovery.ts (BrainOS G2): the same quarantine and protection reads, from the same
 * canonical predicates (recoveryContract.ts), on one read-only snapshot. Not wired to the runtime.
 * Fails closed with the SQLite error codes when a count cannot be read as a non-negative integer.
 */
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { PAPER_STOP_TYPE, VENUE } from './paperOrders.js';
import { paperRecoveryQueries } from './recoveryContract.js';

const sql = paperRecoveryQueries('postgres');

export interface PaperRecoveryFacts {
  /** Orders in a transitional or unknown state: quarantined, never resolved or refunded without venue evidence. */
  unresolvedOrders: number;
  /** Open positions with no canonical active stop, in openPositions() order. */
  unprotectedPositionIds: string[];
}

function count(value: unknown, code: string): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(code);
  return n;
}

export async function readPaperRecoveryPostgres(session: PostgresRehearsalSession): Promise<PaperRecoveryFacts> {
  return session.readSnapshot(async query => {
    const args = [PAPER_ACCOUNT, VENUE, PAPER_STOP_TYPE];
    const unresolvedOrders = count((await query(`SELECT count::text FROM (${sql.unresolved}) q`, args))[0]?.count,
      'PAPER_ORDER_RECOVERY_UNAVAILABLE');
    const missing = count((await query(`SELECT count::text FROM (${sql.missingStops}) q`, args))[0]?.count,
      'PAPER_PROTECTION_RECOVERY_UNAVAILABLE');
    const unprotectedPositionIds = (await query(sql.unprotectedPositions, args)).map(row => String(row.id));
    // Both reads use the same predicate on one snapshot; a disagreement means the predicate or the data is broken.
    if (unprotectedPositionIds.length !== missing) throw new Error('PAPER_PROTECTION_RECOVERY_UNAVAILABLE');
    return { unresolvedOrders, unprotectedPositionIds };
  });
}

/** canonicalActiveStop on PostgreSQL: whether this position has exactly the canonical active protective stop. */
export async function canonicalActiveStopPostgres(session: PostgresRehearsalSession, positionId: string): Promise<boolean> {
  return session.readSnapshot(async query =>
    (await query(sql.activeStop, [PAPER_ACCOUNT, positionId, VENUE, PAPER_STOP_TYPE])).length > 0);
}
