/**
 * PostgreSQL rehearsal reader for strategy qualification (BrainOS G2). Reads the backtest evidence rows in the
 * incumbent order with the incumbent field types (created_at as a safe integer, result as stored JSON text), then
 * applies the shared verdict, so both stores bind the verdict to the same content. Not wired into any runtime path.
 */
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresInteger } from '../ops/postgresRehearsalSession.js';
import { cohortFromRows, EVIDENCE_ORDER, strategyQualificationFromRows, type StoredBacktest } from './evidence.js';
import { strategyStatsFromCohort, type StrategyStats } from './lab.js';
import type { QualificationReport } from './qualification.js';

const text = (value: unknown) => {
  if (typeof value !== 'string') throw new Error('BACKTEST_ROW_INVALID');
  return value;
};

/** The backtest evidence rows on PostgreSQL, in the incumbent order and field types. */
export async function postgresBacktestRows(query: PgQuery, strategyId: string): Promise<StoredBacktest[]> {
  return (await query(`SELECT id, instrument, interval, created_at::text AS created_at, result
    FROM backtests WHERE strategy_id=$1 ORDER BY ${EVIDENCE_ORDER}`, [strategyId])).map(row => ({
    id: text(row.id), instrument: text(row.instrument), interval: text(row.interval),
    created_at: postgresInteger(row.created_at), result: text(row.result),
  }));
}

export async function postgresStrategyQualification(query: PgQuery, strategyId: string): Promise<QualificationReport> {
  return strategyQualificationFromRows(strategyId, await postgresBacktestRows(query, strategyId));
}

/** strategyStats (lab/lab.ts) on PostgreSQL: the same cohort and stats from this store's backtest rows. */
export async function postgresStrategyStats(query: PgQuery, strategyId: string): Promise<StrategyStats> {
  return strategyStatsFromCohort(cohortFromRows(strategyId, await postgresBacktestRows(query, strategyId)));
}
