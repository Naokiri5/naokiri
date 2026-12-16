/** Presentation of QHEF's recorded timing cohort. This never authorizes trading. */
export type QhefStageStatus = 'WITHIN_BUDGET' | 'OVER_BUDGET' | 'NO_DATA' | 'STALE' | 'FUTURE' | 'INVALID' | 'UNVERIFIED' | 'UNAVAILABLE';
export interface QhefReadClock {
  serverAt: number | null | undefined;
  requestedAt: number | null;
  monotonicNow: number;
  unavailable?: boolean;
  invalidatedAfter?: number | null;
}
export interface QhefStageView {
  status: QhefStageStatus;
  currentSamples: number;
  retainedSamples: number | null;
  ageMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => nonnegative(value) && Number.isSafeInteger(value);
const clock = (value: unknown): value is number => count(value) && value > 0;

/** Use elapsed time since request SEND, so a delayed response never extends its
 * server validity. The first expiring member invalidates the displayed cohort;
 * the browser cannot recalculate a percentile after that sample drops out. */
export function qhefStageView(input: unknown, read: QhefReadClock): QhefStageView {
  const row = input && typeof input === 'object' ? input as Record<string, unknown> : null;
  const retainedSamples = row && count(row.retainedSamples) ? row.retainedSamples : null;
  const absent = (status: QhefStageStatus): QhefStageView => ({ status, currentSamples: 0, retainedSamples,
    ageMs: null, p50Ms: null, p95Ms: null, p99Ms: null });
  if (read.unavailable) return absent('UNAVAILABLE');
  if (read.invalidatedAfter != null && (read.requestedAt === null || read.requestedAt <= read.invalidatedAfter)) return absent('NO_DATA');
  if (!row || typeof row.observationState !== 'string') return absent('UNVERIFIED');
  if (!['CURRENT', 'NO_DATA', 'STALE', 'FUTURE', 'INVALID'].includes(row.observationState)) return absent('UNVERIFIED');
  if (row.observationState !== 'CURRENT') return absent(row.status === row.observationState ? row.observationState as QhefStageStatus : 'INVALID');
  if (!clock(read.serverAt) || !nonnegative(read.requestedAt) || !nonnegative(read.monotonicNow) || read.monotonicNow < read.requestedAt ||
      !clock(row.observedAtEpochMs) || !clock(row.oldestObservedAtEpochMs) || row.oldestObservedAtEpochMs > row.observedAtEpochMs ||
      row.observedAtEpochMs > read.serverAt || !count(row.observationWindowMs) || row.observationWindowMs <= 0 ||
      !count(row.ageMs) || row.ageMs !== read.serverAt - row.observedAtEpochMs ||
      !count(row.validForMs) || row.validForMs !== row.observationWindowMs - (read.serverAt - row.oldestObservedAtEpochMs) ||
      !count(row.currentSamples) || row.currentSamples === 0 || retainedSamples === null || retainedSamples < row.currentSamples)
    return absent('INVALID');
  const elapsed = read.monotonicNow - read.requestedAt;
  if (elapsed > row.validForMs) return absent('STALE');
  const p50 = row.p50Ms ?? row.p50, p95 = row.p95Ms ?? row.p95, p99 = row.p99Ms ?? row.p99, max = row.maxMs ?? row.max;
  if (![p50, p95, p99, max].every(nonnegative) || !(typeof p50 === 'number' && typeof p95 === 'number' && typeof p99 === 'number' && typeof max === 'number') ||
      p50 > p95 || p95 > p99 || p99 > max || !nonnegative(row.budgetMs) || row.budgetMs === 0 || !['p95', 'p99'].includes(String(row.metric)))
    return absent('INVALID');
  const measured = row.metric === 'p95' ? p95 : p99;
  const status = measured > row.budgetMs ? 'OVER_BUDGET' : 'WITHIN_BUDGET';
  if (row.status !== status) return absent('INVALID');
  return { status, currentSamples: row.currentSamples, retainedSamples, ageMs: row.ageMs + elapsed,
    p50Ms: p50, p95Ms: p95, p99Ms: p99 };
}

export function qhefBudgetSummary(rows: readonly QhefStageView[]) {
  const met = rows.filter(row => row.status === 'WITHIN_BUDGET').length;
  const over = rows.filter(row => row.status === 'OVER_BUDGET').length;
  return { met, observed: met + over, unavailable: rows.length - met - over,
    pass: over ? false : rows.length > 0 && met === rows.length ? true : null };
}

/** Only the server knows whether every required stage is present. Current rows
 * can show a breach, but cannot promote missing or contradictory coverage to a pass. */
export function qhefObservedSlaPass(observedPass: boolean | null, serverVerdict: unknown): boolean | null {
  return observedPass === false ? false : observedPass === true && serverVerdict === true ? true : null;
}
