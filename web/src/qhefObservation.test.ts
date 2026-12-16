import { describe, expect, it } from 'vitest';
import { qhefBudgetSummary, qhefObservedSlaPass, qhefStageView, type QhefReadClock } from './qhefObservation';

const stage = {
  observationState: 'CURRENT', status: 'WITHIN_BUDGET', metric: 'p95', budgetMs: 100,
  p50Ms: 5, p95Ms: 10, p99Ms: 20, maxMs: 20,
  currentSamples: 20, retainedSamples: 25, observationWindowMs: 60_000,
  observedAtEpochMs: 99_000, oldestObservedAtEpochMs: 42_000, ageMs: 1_000, validForMs: 2_000,
};
const read: QhefReadClock = { serverAt: 100_000, requestedAt: 5_000, monotonicNow: 5_000 };

describe('QHEF observation presentation', () => {
  it('shows the measured current cohort, not the retained history count', () => {
    expect(qhefStageView(stage, read)).toMatchObject({ status: 'WITHIN_BUDGET', currentSamples: 20,
      retainedSamples: 25, p95Ms: 10, ageMs: 1_000 });
  });

  it('expires at the first contributing sample while updates are paused', () => {
    expect(qhefStageView(stage, { ...read, monotonicNow: 7_000 }).status).toBe('WITHIN_BUDGET');
    expect(qhefStageView(stage, { ...read, monotonicNow: 7_001 })).toMatchObject({ status: 'STALE', currentSamples: 0, p95Ms: null });
  });

  it('accounts for a delayed response from request-send time without using browser wall time', () => {
    expect(qhefStageView(stage, { ...read, monotonicNow: 7_500 }).status).toBe('STALE');
    expect(qhefStageView(stage, { ...read, monotonicNow: 6_000 }).ageMs).toBe(2_000);
    expect(qhefStageView(stage, { ...read, monotonicNow: 4_999 }).status).toBe('INVALID');
  });

  it('requires a fresh successful response after error or reset', () => {
    expect(qhefStageView(stage, { ...read, unavailable: true })).toMatchObject({ status: 'UNAVAILABLE', p95Ms: null });
    expect(qhefStageView(stage, { ...read, invalidatedAfter: 5_000 }).status).toBe('NO_DATA');
    expect(qhefStageView(stage, { ...read, requestedAt: 5_001, monotonicNow: 5_001, invalidatedAfter: 5_000 }).status).toBe('WITHIN_BUDGET');
  });

  it.each(['NO_DATA', 'STALE', 'FUTURE', 'INVALID'])('preserves a server %s refusal without displaying percentiles', state => {
    expect(qhefStageView({ ...stage, observationState: state, status: state }, read)).toMatchObject({ status: state, p95Ms: null });
  });

  it('does not treat legacy status strings as fresh health', () => {
    expect(qhefStageView({ status: 'WITHIN_BUDGET', p95Ms: 10 }, read).status).toBe('UNVERIFIED');
    expect(qhefStageView(null, read).status).toBe('UNVERIFIED');
  });

  it.each([
    { observedAtEpochMs: 100_001 }, { oldestObservedAtEpochMs: 99_001 }, { ageMs: -1 },
    { ageMs: 999 }, { validForMs: 60_000 }, { currentSamples: 0 }, { currentSamples: 26 },
    { retainedSamples: null }, { p95Ms: NaN }, { p95Ms: Infinity }, { p95Ms: 200 },
    { p50Ms: 11 }, { maxMs: 9 }, { observationWindowMs: Infinity }, { status: 'OVER_BUDGET' },
  ])('rejects contradictory or malformed current evidence: %j', changed => {
    expect(qhefStageView({ ...stage, ...changed }, read).status).toBe('INVALID');
  });

  it('reports partial evidence as unknown, a current breach as degraded, and all current within budget as pass', () => {
    const healthy = qhefStageView(stage, read);
    const stale = qhefStageView(stage, { ...read, monotonicNow: 8_000 });
    const degraded = qhefStageView({ ...stage, status: 'OVER_BUDGET', p95Ms: 120, p99Ms: 140, maxMs: 150 }, read);
    expect(qhefBudgetSummary([healthy, stale])).toEqual({ met: 1, observed: 1, unavailable: 1, pass: null });
    expect(qhefBudgetSummary([degraded, stale]).pass).toBe(false);
    expect(qhefBudgetSummary([healthy]).pass).toBe(true);
    expect(qhefBudgetSummary([]).pass).toBeNull();
  });

  it('requires canonical server coverage as well as all displayed cohorts for an aggregate pass', () => {
    for (const serverVerdict of [null, undefined, false, 'true', 1]) {
      expect(qhefObservedSlaPass(true, serverVerdict)).toBeNull();
    }
    expect(qhefObservedSlaPass(true, true)).toBe(true);
    expect(qhefObservedSlaPass(null, true)).toBeNull();
    expect(qhefObservedSlaPass(false, true)).toBe(false);
    expect(qhefObservedSlaPass(false, null)).toBe(false);
  });
});
