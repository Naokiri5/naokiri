/**
 * One read-only snapshot for the PostgreSQL rehearsal's risk-gate inputs (BrainOS G2), bounded by a statement timeout
 * so a stuck read throws, and the gate denies, instead of hanging. Not wired into any runtime path.
 */
import type { PgQuery } from '../ops/postgresMigration.js';
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';

/** Upper bound for any one risk-input read; exceeding it throws, which denies the gate. */
export const RISK_READ_TIMEOUT_MS = 2_000;

export function readRiskSnapshot<T>(session: PostgresRehearsalSession, action: (query: PgQuery) => Promise<T>): Promise<T> {
  return session.readSnapshot(async query => {
    await query(`SET LOCAL statement_timeout = ${RISK_READ_TIMEOUT_MS}`);
    return action(query);
  });
}
