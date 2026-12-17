/**
 * PostgreSQL rehearsal reader for the strategy admission facts (PHOENIX PH03). Both reads run in one read-only
 * snapshot. SQLite stays the authoritative writer; this reader is not wired into any runtime path.
 */
import type { PgQuery } from '../ops/postgresMigration.js';
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { strategyAdmissionFacts, strategyAdmissionParams, strategyAdmissionQueries, type StrategyAdmissionArgs, type StrategyAdmissionFacts } from './strategyAdmissionContract.js';

const Q = strategyAdmissionQueries('postgres');

export async function readStrategyAdmissionPostgres(session: PostgresRehearsalSession, args: StrategyAdmissionArgs): Promise<StrategyAdmissionFacts> {
  return session.readSnapshot(query => postgresStrategyAdmission(query, args));
}

/** The same reads on the caller's query, for a gate evaluation inside one snapshot or locked unit. */
export async function postgresStrategyAdmission(query: PgQuery, args: StrategyAdmissionArgs): Promise<StrategyAdmissionFacts> {
  const p = strategyAdmissionParams(args);
  const first = async (sql: string, params: unknown[]) => (await query(sql, params))[0];
  return strategyAdmissionFacts(args.strategyId, {
    suspended: await first(Q.suspended, p.suspended) as { value: unknown } | undefined,
    strategy: await first(Q.strategy, p.strategy) as { status: unknown; version: unknown } | undefined,
  });
}
