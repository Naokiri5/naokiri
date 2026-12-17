import { verifyAuditChain } from '../core/audit.js';
import { postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { PAPER_ACCOUNT } from './accountIdentity.js';
import { reconciliationQueries, reconciliationVerdict } from './reconciliationContract.js';

import { PAPER_STOP_TYPE, VENUE } from '../exec/paperOrders.js';
import { paperRecoveryQueries } from '../exec/recoveryContract.js';

const sql = reconciliationQueries('postgres');
const recovery = paperRecoveryQueries('postgres');
const count = (n: unknown) => {
  const value = postgresInteger(n);
  if (value < 0) throw new Error('Invalid reconciliation count');
  return value;
};
const real = (n: unknown) => {
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error('Invalid reconciliation amount');
  return n;
};

/** The reconciliation facts on the caller's query (a snapshot, or a unit that holds the financial locks). */
export async function postgresReconciliationFacts(query: PgQuery) {
  const account = [PAPER_ACCOUNT];
  const closed = (await query(`SELECT s,n::text FROM (${sql.closed}) t`, account))[0];
  const flows = (await query(sql.flows, account))[0];
  const cash = (await query(`SELECT s::text,missing::text,diverged::text FROM (${sql.cash}) t`, account))[0];
  const mismatched = (await query(`SELECT n::text FROM (${sql.mismatched}) t`, account))[0];
  const orphans = (await query(`SELECT n::text FROM (${sql.orphanPrincipal}) t`, account))[0];
  const fillEvidence = (await query(`SELECT n::text FROM (${sql.fillEvidence}) t`, [PAPER_ACCOUNT, PAPER_ACCOUNT]))[0];
  const ledger = reconciliationVerdict({
    positionsRealized: real(closed.s), ledgerFlows: real(flows.s), closedPositions: count(closed.n),
    cashUnits: postgresInteger(cash.s), unitsMissing: count(cash.missing), unitsDivergence: count(cash.diverged),
    mismatchedClosedPositions: count(mismatched.n), orphanPrincipalEntries: count(orphans.n),
  });
  const positions = (await query(`SELECT n::text FROM (${sql.positionEvidence}) t`, [PAPER_ACCOUNT, PAPER_ACCOUNT]))[0];
  const unassigned = (await query(`SELECT n::text FROM (${sql.orphanFill}) t`))[0];
  const fillEvidenceMismatches = count(fillEvidence.n) + count(positions.n) + count(unassigned.n);
  const args = [PAPER_ACCOUNT, VENUE, PAPER_STOP_TYPE];
  const unresolvedOrders = count((await query(`SELECT count::text FROM (${recovery.unresolved}) q`, args))[0].count);
  const missingProtection = count((await query(`SELECT count::text FROM (${recovery.missingStops}) q`, args))[0].count);
  return { ledger, fillEvidenceMismatches, unresolvedOrders, missingProtection };
}

/** Reuse the incumbent reconciliation verdict against a repeatable, read-only PostgreSQL snapshot.
 * This is an isolated qualification tool, not a replacement for runtime or full venue reconciliation. */
export class PostgresPaperReconciliation {
  constructor(private readonly session: PostgresRehearsalSession) {}
  async check() {
    return this.session.readSnapshot(async query => {
      const { ledger, fillEvidenceMismatches, unresolvedOrders, missingProtection } = await postgresReconciliationFacts(query);
      const auditIntact = verifyAuditChain(await query('SELECT * FROM audit_log ORDER BY id')).ok;
      return { ok: ledger.ok && fillEvidenceMismatches === 0 && unresolvedOrders === 0 && missingProtection === 0 && auditIntact,
        ledger, fillEvidenceMismatches, unresolvedOrders, missingProtection, auditIntact };
    });
  }
}
