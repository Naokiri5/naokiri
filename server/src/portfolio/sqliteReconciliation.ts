import type { DatabaseSync } from 'node:sqlite';
import { PAPER_ACCOUNT } from './accountIdentity.js';
import { reconciliationQueries, reconciliationVerdict } from './reconciliationContract.js';

const sql = reconciliationQueries('sqlite');
const protectionSql = reconciliationQueries('sqlite', 'protection');

/** The caller supplies an already-open, consistent snapshot (runtime or isolated restore).
 * No database selection, mutation, or additional accounting authority. */
export function reconcileSqliteSnapshot(db: DatabaseSync, account = PAPER_ACCOUNT) {
  const closed = db.prepare(sql.closed).get(account) as { s: number; n: number };
  const flows = db.prepare(sql.flows).get(account) as { s: number };
  const cash = db.prepare(sql.cash).get(account)!;
  const mismatched = db.prepare(sql.mismatched).get(account)!.n as number;
  const orphanPrincipal = db.prepare(sql.orphanPrincipal).get(account)!.n as number;
  return reconciliationVerdict({ positionsRealized: closed.s, ledgerFlows: flows.s, closedPositions: closed.n,
    cashUnits: cash.s, unitsMissing: cash.missing, unitsDivergence: cash.diverged,
    mismatchedClosedPositions: mismatched, orphanPrincipalEntries: orphanPrincipal });
}

export function sqliteFillEvidenceMismatches(db: DatabaseSync, account = PAPER_ACCOUNT, scope: 'all' | 'protection' = 'all'): number {
  const orderEvidence = scope === 'protection' ? protectionSql.fillEvidence : sql.fillEvidence;
  return (db.prepare(orderEvidence).get(account, account)!.n as number) +
    (db.prepare(sql.positionEvidence).get(account, account)!.n as number) +
    (db.prepare(sql.orphanFill).get()!.n as number);
}
