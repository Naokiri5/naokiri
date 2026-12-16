/**
 * PostgreSQL rehearsal reader for the account protection facts (BrainOS G2). All four reads run in one read-only
 * snapshot with a statement timeout, so the verdict sees one consistent account and a stuck read fails closed instead
 * of hanging the gate. SQLite stays the authoritative writer; this reader is not wired into any runtime path.
 */
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { accountProtectionFacts, accountProtectionParams, accountProtectionQueries, type AccountProtectionArgs, type AccountProtectionFacts } from './accountProtectionContract.js';

const Q = accountProtectionQueries('postgres');
/** Upper bound for any one risk-input read; exceeding it throws, which denies the gate. */
export const RISK_READ_TIMEOUT_MS = 2_000;

export async function readAccountProtectionPostgres(session: PostgresRehearsalSession, args: AccountProtectionArgs): Promise<AccountProtectionFacts> {
  const p = accountProtectionParams(args);
  return session.readSnapshot(async query => {
    await query(`SET LOCAL statement_timeout = ${RISK_READ_TIMEOUT_MS}`);
    const first = async (sql: string, params: unknown[]) => (await query(sql, params))[0];
    return accountProtectionFacts({
      control: await first(Q.control, p.control) as { value: unknown } | undefined,
      unresolved: await first(Q.unresolved, p.unresolved) as { count: unknown } | undefined,
      incident: await first(Q.incident, p.incident) as { id: unknown } | undefined,
      unprotected: await query(Q.unprotected, p.unprotected) as Array<{ id: unknown }>,
    });
  });
}
