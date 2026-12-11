import { afterEach, describe, expect, it } from 'vitest';
import { latencyReport, record, resetLatency } from '../src/core/latency.js';
import { BUDGETS, latencyTelemetrySnapshot, qhefReport, resetLoopDelay } from '../src/qhef/qhef.js';

const NOW = 1_800_000_000_000;
const WINDOW_MS = 60_000;
const decision = (at: number) => qhefReport(at).budgets.find(row => row.stage === 'decision.engine')!;

afterEach(resetLatency);

describe('QHEF observation integrity', () => {
  it('keeps the original observation clock across report and dashboard reads', () => {
    record('decision.engine', 20, NOW - 300);
    expect(qhefReport(NOW).timestampEpochMs).toBe(NOW);
    expect(decision(NOW)).toMatchObject({
      observationState: 'CURRENT', status: 'WITHIN_BUDGET', observedAtEpochMs: NOW - 300,
      oldestObservedAtEpochMs: NOW - 300, ageMs: 300, observationWindowMs: WINDOW_MS,
      validForMs: WINDOW_MS - 300, samples: 1, retainedSamples: 1, currentSamples: 1, p95: 20,
    });
    const later = latencyTelemetrySnapshot(NOW + 5_000);
    expect(later.timestampEpochMs).toBe(NOW + 5_000);
    expect(later.stages.find(row => row.stage === 'decision.engine')).toMatchObject({
      observationState: 'CURRENT', observedAtEpochMs: NOW - 300, ageMs: 5_300,
      validForMs: WINDOW_MS - 5_300, count: 1, retainedSamples: 1, currentSamples: 1, p95Ms: 20,
    });
    expect(latencyReport()).toEqual([{ stage: 'decision.engine', samples: 1, p50: 20, p95: 20, p99: 20, max: 20 }]);
  });

  it('expires old samples instead of renewing health when the dashboard is read', () => {
    record('decision.engine', 20, NOW);
    expect(decision(NOW + WINDOW_MS + 1)).toMatchObject({
      observationState: 'STALE', status: 'STALE', observedAtEpochMs: NOW,
      ageMs: WINDOW_MS + 1, currentSamples: 0, retainedSamples: 1,
      p50: null, p95: null, p99: null, max: null, oldestObservedAtEpochMs: null, validForMs: null,
    });
    expect(latencyTelemetrySnapshot(NOW + WINDOW_MS + 1).slaOverallPass).toBeNull();
    expect(decision(NOW + WINDOW_MS + 2).ageMs).toBe(WINDOW_MS + 2);
  });

  it('does not resurrect expired observations after a read-clock rollback and recovers only on new evidence', () => {
    record('decision.engine', 1, NOW);
    expect(decision(NOW + WINDOW_MS + 10_000).observationState).toBe('STALE');
    expect(decision(NOW + 30_000)).toMatchObject({
      observationState: 'INVALID', status: 'INVALID', currentSamples: 0, p95: null,
    });
    record('decision.engine', 145, NOW + 30_000);
    expect(decision(NOW + 30_000)).toMatchObject({
      observationState: 'CURRENT', status: 'OVER_BUDGET', samples: 1,
      currentSamples: 1, retainedSamples: 2, p95: 145,
    });
    // Legacy retained history is preserved; expired values never re-enter the fresh cohort.
    expect(latencyReport()[0]).toMatchObject({ samples: 2 });
  });

  it('recovers from an extreme read clock with a fresh measurement without reviving expired samples', () => {
    record('decision.engine', 145, NOW);
    expect(decision(Number.MAX_SAFE_INTEGER).observationState).toBe('STALE');
    expect(decision(NOW).observationState).toBe('INVALID');
    record('decision.engine', 20, NOW + 1);
    expect(decision(NOW + 1)).toMatchObject({
      observationState: 'CURRENT', status: 'WITHIN_BUDGET', samples: 1,
      currentSamples: 1, retainedSamples: 2, p95: 20,
    });
    resetLatency();
    expect(decision(NOW).observationState).toBe('NO_DATA');
  });

  it('expires the old cohort when a new sample clock falls below the last valid read', () => {
    record('decision.engine', 145, NOW);
    expect(decision(NOW + 30_000)).toMatchObject({ observationState: 'CURRENT', p95: 145 });
    record('decision.engine', 20, NOW + 20_000);
    expect(decision(NOW + 20_000)).toMatchObject({
      observationState: 'CURRENT', status: 'WITHIN_BUDGET', samples: 1,
      currentSamples: 1, retainedSamples: 2, observedAtEpochMs: NOW + 20_000,
      oldestObservedAtEpochMs: NOW + 20_000, validForMs: WINDOW_MS, p95: 20,
    });
  });

  it('does not let 1999 old fast samples hide a new slow decision', () => {
    for (let index = 0; index < 1999; index++) record('decision.engine', 1, NOW - WINDOW_MS - 1);
    record('decision.engine', 145, NOW);
    expect(latencyReport()[0]).toMatchObject({ samples: 2000, p95: 1 });
    expect(decision(NOW)).toMatchObject({
      observationState: 'CURRENT', status: 'OVER_BUDGET', retainedSamples: 2000,
      samples: 1, currentSamples: 1, p50: 145, p95: 145, p99: 145, max: 145,
    });
    expect(latencyTelemetrySnapshot(NOW).stages.find(row => row.stage === 'decision.engine')).toMatchObject({
      count: 1, currentSamples: 1, retainedSamples: 2000, p95Ms: 145,
    });
    expect(latencyTelemetrySnapshot(NOW).slaOverallPass).toBe(false);
  });

  it('keeps retained future and regressing observations unverified', () => {
    record('decision.engine', 1, NOW + 1);
    expect(decision(NOW)).toMatchObject({
      observationState: 'FUTURE', status: 'FUTURE', observedAtEpochMs: NOW + 1,
      ageMs: null, currentSamples: 0, p95: null, validForMs: null,
    });
    expect(latencyTelemetrySnapshot(NOW).slaOverallPass).toBeNull();
    resetLatency();
    record('decision.engine', 1, NOW);
    record('decision.engine', 1, NOW - 1);
    expect(decision(NOW + 1)).toMatchObject({
      observationState: 'INVALID', status: 'INVALID', currentSamples: 0,
      retainedSamples: 2, observedAtEpochMs: NOW, p95: null, validForMs: null,
    });
  });

  it('ignores malformed sample clocks and values without refreshing retained history', () => {
    record('decision.engine', 20, NOW - WINDOW_MS - 1);
    for (const invalid of [NaN, Infinity, -Infinity, 0, -1, 1.25, Number.MAX_SAFE_INTEGER + 1]) {
      record('decision.engine', 1, invalid);
    }
    for (const invalid of [NaN, Infinity, -Infinity, -1]) record('decision.engine', invalid, NOW);
    expect(decision(NOW)).toMatchObject({
      observationState: 'STALE', status: 'STALE', retainedSamples: 1, currentSamples: 0,
      observedAtEpochMs: NOW - WINDOW_MS - 1, ageMs: WINDOW_MS + 1, p95: null,
    });
    expect(latencyReport()[0]).toMatchObject({ samples: 1, p95: 20 });
  });

  it('bounds a displayed cohort by its oldest contributor and keeps the boundary inclusive', () => {
    record('decision.engine', 145, NOW - WINDOW_MS);
    record('decision.engine', 20, NOW - 200);
    expect(decision(NOW)).toMatchObject({
      observationState: 'CURRENT', status: 'OVER_BUDGET', currentSamples: 2,
      observedAtEpochMs: NOW - 200, ageMs: 200,
      oldestObservedAtEpochMs: NOW - WINDOW_MS, validForMs: 0, p95: 145,
    });
    expect(decision(NOW + 1)).toMatchObject({
      observationState: 'CURRENT', status: 'WITHIN_BUDGET', currentSamples: 1,
      oldestObservedAtEpochMs: NOW - 200, validForMs: WINDOW_MS - 201, p95: 20,
    });
  });

  it('returns unknown after reset and requires current evidence for every budget to report an overall pass', () => {
    for (const budget of BUDGETS) record(budget.stage, budget.budgetMs! / 2, NOW);
    expect(latencyTelemetrySnapshot(NOW).slaOverallPass).toBe(true);
    expect(latencyTelemetrySnapshot(NOW + WINDOW_MS + 1).slaOverallPass).toBeNull();
    resetLatency();
    const reset = latencyTelemetrySnapshot(NOW + 1);
    expect(reset.slaOverallPass).toBeNull();
    expect(reset.stages.every(stage => stage.observationState === 'NO_DATA' && stage.status === 'NO_DATA'
      && stage.currentSamples === 0 && stage.retainedSamples === 0 && stage.observedAtEpochMs === null
      && stage.p95Ms === null && stage.validForMs === null)).toBe(true);
  });

  it('refuses a malformed read clock without altering the stored observations', () => {
    record('decision.engine', 20, NOW);
    for (const invalid of [NaN, Infinity, -1, 0, NOW + 0.25]) {
      expect(qhefReport(invalid).timestampEpochMs).toBeNull();
      expect(decision(invalid)).toMatchObject({ observationState: 'INVALID', status: 'INVALID', p95: null });
      expect(latencyTelemetrySnapshot(invalid).slaOverallPass).toBeNull();
    }
    expect(decision(NOW)).toMatchObject({ observationState: 'CURRENT', observedAtEpochMs: NOW, p95: 20 });
  });

  it('bounds chronology failures to retained samples rather than an immortal side latch', () => {
    record('decision.engine', 1, NOW);
    record('decision.engine', 1, NOW - 1);
    for (let index = 0; index < 2000; index++) record('decision.engine', 20, NOW + 1);
    expect(decision(NOW + 1)).toMatchObject({
      observationState: 'CURRENT', status: 'WITHIN_BUDGET', currentSamples: 2000, retainedSamples: 2000, p95: 20,
    });
  });

  it('does not label an empty reset event-loop histogram as healthy', () => {
    resetLoopDelay();
    expect(latencyTelemetrySnapshot(NOW).eventLoop).toMatchObject({ samples: 0, overloaded: null });
  });
});
