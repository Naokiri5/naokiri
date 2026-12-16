import { get } from '../db/db.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { PAPER_STOP_TYPE, VENUE } from './paperOrders.js';

import { paperRecoveryQueries } from './recoveryContract.js';

const sql = paperRecoveryQueries('sqlite');
export function canonicalActiveStop(positionId: string): boolean {
  return !!get(sql.activeStop,
    PAPER_ACCOUNT, positionId, VENUE, PAPER_STOP_TYPE);
}

/**
 * PAPER fills settle atomically. Any surviving transitional or unknown state is
 * quarantined, including PENDING_RESERVE, SUBMITTED and PARTIALLY_FILLED.
 * Do not resolve or refund on missing venue evidence. The only nonterminal
 * exceptions are an unfilled approval request and a genuine active protective stop.
 * Read-only: used by the risk gate, OMS, readiness and release reporting.
 */
export function unreconciledPaperOrders(): number {
  const count = get<{ count: number }>(sql.unresolved, PAPER_ACCOUNT, VENUE, PAPER_STOP_TYPE)?.count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
    throw new Error('PAPER_ORDER_RECOVERY_UNAVAILABLE');
  return count;
}


/** Open positions with no canonical active stop, using the same predicate as the OMS. */
export function missingPaperStops(): number {
  const count = get<{ count: number }>(sql.missingStops, PAPER_ACCOUNT, VENUE, PAPER_STOP_TYPE)?.count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
    throw new Error('PAPER_PROTECTION_RECOVERY_UNAVAILABLE');
  return count;
}
