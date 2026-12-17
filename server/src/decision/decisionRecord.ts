/**
 * The stored decision row's column values, in INSERT order, shared by the SQLite engine and the PostgreSQL port so
 * both stores record the same columns. Pure.
 */
import { J } from '../db/db.js';
import type { Candidate } from '../workers/types.js';
import type { DecisionReport } from './engine.js';

export function decisionRowParams(report: DecisionReport, cand: Candidate, consensusId: string | null, createdAt: number) {
  return [report.id, cand.id, cand.instrumentId, cand.market, report.direction, cand.strategyId, report.decision,
    report.opportunity.score, report.risk?.decision ?? null, consensusId, createdAt, J(report)] as const;
}
