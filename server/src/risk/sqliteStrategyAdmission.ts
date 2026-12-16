/** Incumbent SQLite reader for the strategy admission facts (PHOENIX PH03). */
import { get } from '../db/db.js';
import { strategyAdmissionFacts, strategyAdmissionParams, strategyAdmissionQueries, type StrategyAdmissionArgs, type StrategyAdmissionFacts } from './strategyAdmissionContract.js';

const Q = strategyAdmissionQueries('sqlite');

export function readStrategyAdmissionSqlite(args: StrategyAdmissionArgs): StrategyAdmissionFacts {
  const p = strategyAdmissionParams(args);
  return strategyAdmissionFacts(args.strategyId, {
    suspended: get<{ value: unknown }>(Q.suspended, ...p.suspended),
    strategy: get<{ status: unknown; version: unknown }>(Q.strategy, ...p.strategy),
  });
}
