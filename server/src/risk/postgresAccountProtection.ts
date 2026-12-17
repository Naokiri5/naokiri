/**
 * PostgreSQL rehearsal reader for the account protection facts (BrainOS G2). All four reads run in one read-only
 * snapshot with a statement timeout, so the verdict sees one consistent account and a stuck read fails closed instead
 * of hanging the gate. SQLite stays the authoritative writer; this reader is not wired into any runtime path.
 */
import type { PgQuery } from '../ops/postgresMigration.js';
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { readRiskSnapshot } from './postgresRiskRead.js';
import { accountProtectionFacts, accountProtectionParams, accountProtectionQueries, type AccountProtectionArgs, type AccountProtectionFacts } from './accountProtectionContract.js';

const Q = accountProtectionQueries('postgres');
export { RISK_READ_TIMEOUT_MS } from './postgresRiskRead.js';

export async function readAccountProtectionPostgres(session: PostgresRehearsalSession, args: AccountProtectionArgs): Promise<AccountProtectionFacts> {
  return readRiskSnapshot(session, query => postgresAccountProtection(query, args));
}

/** The same reads on the caller's query, for a gate evaluation inside one snapshot or locked unit. */
export async function postgresAccountProtection(query: PgQuery, args: AccountProtectionArgs): Promise<AccountProtectionFacts> {
  const p = accountProtectionParams(args);
  const first = async (sql: string, params: unknown[]) => (await query(sql, params))[0];
  return accountProtectionFacts({
    control: await first(Q.control, p.control) as { value: unknown } | undefined,
    unresolved: await first(Q.unresolved, p.unresolved) as { count: unknown } | undefined,
    incident: await first(Q.incident, p.incident) as { id: unknown } | undefined,
    unprotected: await query(Q.unprotected, p.unprotected) as Array<{ id: unknown }>,
  });
}
