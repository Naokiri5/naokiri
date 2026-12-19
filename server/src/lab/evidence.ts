/**
 * Strategy evidence (DB-only): the out-of-sample cohort that Strategy Lab, strategy qualification and the risk gate
 * share. Kept free of network, backtest and provider imports so the risk gate can use it on the entry path.
 */
import { createHash } from 'node:crypto';
import { strategyById } from './strategies.js';
import { BACKTEST_MODEL_VERSION, type BtResult, type BtTrade } from './backtest.js';
import { all, J, P } from '../db/db.js';
import { invalidQualificationEvidence, qualifyEvidence, type QualificationReport } from './qualification.js';

/**
 * Out-of-sample evidence for the strategy's current version: OOS trades from the newest backtest per instrument,
 * preferring the current fill model. `backtestRuns` counts every stored run of this version (all trials, kept or not).
 */
export type StoredBacktest = { id: string; instrument: string; interval: string; created_at: number; result: string };
/** Evidence rows, newest first; the order and the exact field types are part of the verdict's content key. */
export const EVIDENCE_ORDER = 'created_at DESC, id DESC';
const evidenceRows = (strategyId: string) => all<StoredBacktest>(
  `SELECT id, instrument, interval, created_at, result FROM backtests WHERE strategy_id=? ORDER BY ${EVIDENCE_ORDER}`, strategyId);

export function oosCohort(strategyId: string) {
  return cohortFromRows(strategyId, evidenceRows(strategyId));
}

/** The out-of-sample cohort from stored backtest rows in EVIDENCE_ORDER; each store reads the rows, this decides. */
export function cohortFromRows(strategyId: string, rows: readonly StoredBacktest[]) {
  const definition = strategyById(strategyId); if (!definition) return null;
  const parsed = rows.map(row => ({ row, result: P<BtResult>(row.result) }));
  const legacy = { modelVersion: 1, instruments: new Set<string>(), trades: [] as BtTrade[] };
  const current = { modelVersion: BACKTEST_MODEL_VERSION, instruments: new Set<string>(), trades: [] as BtTrade[] };
  let otherModelRuns = 0; // stored runs under a non-legacy fill model that is not the current one: never evidence, but a re-run is needed
  for (const { row, result } of parsed) {
    if (result.strategyVersion !== definition.version) continue;
    const modelVersion = result.modelVersion ?? legacy.modelVersion;
    if (modelVersion !== current.modelVersion && modelVersion !== legacy.modelVersion) { otherModelRuns++; continue; }
    const cohort = modelVersion === current.modelVersion ? current : legacy;
    if (cohort.instruments.has(row.instrument)) continue;
    cohort.instruments.add(row.instrument);
    cohort.trades.push(...result.trades.filter((trade) => trade.segment === 'OOS'));
  }
  // Keep existing evidence usable until a run with the current fill model is available for this strategy.
  const { modelVersion, instruments, trades } = current.instruments.size ? current : legacy;
  // Every distinct configuration run for this version is a trial, including runs superseded above. Identical re-runs
  // (same instrument, window, bar count and fill model) are one trial, so repeating a run cannot dilute the benchmark.
  const trials = new Map<string, number[]>();
  for (const r of parsed.map(({ result }) => result).filter((r) => r.strategyVersion === definition.version)) {
    const key = J([r.instrument, r.interval, r.from, r.to, r.bars, r.modelVersion ?? 1]);
    if (!trials.has(key)) trials.set(key, r.trades.filter((trade) => trade.segment === 'OOS').map((trade) => trade.r));
  }
  const runOosR = [...trials.values()];
  return { strategyVersion: definition.version, modelVersion, instruments: instruments.size, trades, otherModelRuns, backtestRuns: runOosR.length, runOosR };
}

/**
 * Bind a verdict to the contents of the same ordered rows used for its cohort.
 * An unchanged id/timestamp cannot keep stale qualification after data repair,
 * corruption or restore. No separate mutable qualification authority.
 */
const verdicts = new Map<string, { key: string; report: QualificationReport }>();
export function strategyQualification(strategyId: string): QualificationReport {
  return strategyQualificationFromRows(strategyId, evidenceRows(strategyId));
}

/** The verdict over already-read evidence rows; shared with the PostgreSQL rehearsal reader (BrainOS G2). */
export function strategyQualificationFromRows(strategyId: string, rows: readonly StoredBacktest[]): QualificationReport {
  const version = strategyById(strategyId)?.version ?? null;
  const hash = createHash('sha256').update(J([version, BACKTEST_MODEL_VERSION]));
  for (const row of rows) hash.update(J(row));
  const key = hash.digest('hex');
  const hit = verdicts.get(strategyId);
  if (hit && hit.key === key) return hit.report;
  let report: QualificationReport;
  try {
    // Reject scope-confused current-model evidence before deriving a verdict.
    // Older results remain readable for historical research, but cannot qualify.
    for (const row of rows) {
      const r = P<BtResult>(row.result);
      if (!r || typeof r.strategyVersion !== 'string' || !Array.isArray(r.trades))
        return invalidQualificationEvidence(version);
      if (r.strategyVersion === version && r.modelVersion === BACKTEST_MODEL_VERSION &&
          (r.strategyId !== strategyId || r.instrument !== row.instrument || r.interval !== row.interval ||
           !r.trades.every(t => t && (t.segment === 'IS' || t.segment === 'OOS') && Number.isFinite(t.r))))
        return invalidQualificationEvidence(version);
    }
    report = qualifyEvidence(cohortFromRows(strategyId, rows));
  } catch {
    // JSON/shape and arithmetic faults from stored evidence are denials, not
    // an exception that crashes the loop or preserves the former verdict.
    return invalidQualificationEvidence(version);
  }
  verdicts.set(strategyId, { key, report });
  return report;
}
