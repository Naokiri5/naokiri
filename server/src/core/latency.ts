/** Part 29.5 / 33.18 latency tracing: per-stage ring buffers with p50/p95/p99. */
const MAX = 2000;
/** Recent telemetry cohort, not a trading-policy threshold or release certificate. */
export const LATENCY_OBSERVATION_WINDOW_MS = 60_000;
// One canonical sampler. Overwrite the oldest observation in O(1), rather
// than shifting up to 2,000 values on each hot-path sample.
interface LatencySample { ms: number; observedAtEpochMs: number; clockRegressed: boolean; expired: boolean }
interface StageWindow {
  values: LatencySample[];
  next: number;
  lastObservedAtEpochMs: number | null;
  lastReadAtEpochMs: number | null;
}
const stages = new Map<string, StageWindow>();

export const validLatencyObservationTime = (at: number): boolean => Number.isSafeInteger(at) && at > 0;

export function record(stage: string, ms: number, observedAtEpochMs = Date.now()) {
  // An invalid timestamp must not overwrite a valid sample or renew its age.
  if (!stage.trim() || !Number.isFinite(ms) || ms < 0 || !validLatencyObservationTime(observedAtEpochMs)) return;
  let window = stages.get(stage);
  if (!window) { window = { values: [], next: 0, lastObservedAtEpochMs: null, lastReadAtEpochMs: null }; stages.set(stage, window); }
  // A new actual observation can recover from a read-clock rollback, but cannot
  // extend the lifetime of evidence from the prior clock. Drop that old cohort.
  if (window.lastReadAtEpochMs !== null && observedAtEpochMs < window.lastReadAtEpochMs) {
    for (const sample of window.values) sample.expired = true;
  }
  window.values[window.next] = { ms, observedAtEpochMs,
    clockRegressed: window.lastObservedAtEpochMs !== null && observedAtEpochMs < window.lastObservedAtEpochMs, expired: false };
  window.lastObservedAtEpochMs = observedAtEpochMs;
  window.lastReadAtEpochMs = null;
  window.next = (window.next + 1) % MAX;
}
export async function timed<T>(stage: string, fn: () => Promise<T> | T): Promise<T> {
  const t0 = performance.now();
  try { return await fn(); } finally { record(stage, performance.now() - t0); }
}
function pct(sorted: number[], q: number) { return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null; }
function summarize(values: number[]) {
  const s = values.sort((a, b) => a - b);
  const r = (v: number | null) => (v == null ? null : Math.round(v * 100) / 100);
  return { p50: r(pct(s, 0.5)), p95: r(pct(s, 0.95)), p99: r(pct(s, 0.99)), max: r(s[s.length - 1] ?? null) };
}

/** Legacy numeric view over all retained observations; it makes no freshness claim. */
export function latencyReport() {
  return [...stages.entries()].map(([stage, window]) => ({
    stage, samples: window.values.length, ...summarize(window.values.map(sample => sample.ms)),
  })).sort((a, b) => a.stage.localeCompare(b.stage));
}

export type LatencyObservationState = 'NO_DATA' | 'CURRENT' | 'STALE' | 'FUTURE' | 'INVALID';
export interface LatencyObservationMetadata {
  observationState: LatencyObservationState;
  observedAtEpochMs: number | null;
  oldestObservedAtEpochMs: number | null;
  ageMs: number | null;
  observationWindowMs: number;
  /** Time until the first current contributor expires; zero is the inclusive boundary. */
  validForMs: number | null;
  retainedSamples: number;
  currentSamples: number;
}

/**
 * Read the same bounded ring using only observations from the recent window.
 * A report read never records a sample. Future or clock-regressing retained
 * observations make chronology unverified instead of being silently discarded.
 * They cease affecting this view only after normal ring eviction or a reset.
 * Reads can expire evidence, never rejuvenate it. The read-clock watermark is
 * reset only by a new accepted observation; expired ring entries stay expired.
 */
export function latencyObservationReport(nowTs = Date.now()) {
  const validClock = validLatencyObservationTime(nowTs);
  return [...stages.entries()].map(([stage, window]) => {
    const observedAtEpochMs = Math.max(...window.values.map(sample => sample.observedAtEpochMs));
    const readClockRegressed = validClock && window.lastReadAtEpochMs !== null && nowTs < window.lastReadAtEpochMs;
    if (validClock) {
      window.lastReadAtEpochMs = Math.max(window.lastReadAtEpochMs ?? nowTs, nowTs);
      for (const sample of window.values) {
        if (nowTs - sample.observedAtEpochMs > LATENCY_OBSERVATION_WINDOW_MS) sample.expired = true;
      }
    }
    const chronology: 'INVALID' | 'FUTURE' | null = !validClock || readClockRegressed || window.values.some(sample => sample.clockRegressed)
      ? 'INVALID' : observedAtEpochMs > nowTs ? 'FUTURE' : null;
    const current = chronology === null
      ? window.values.filter(sample => !sample.expired && nowTs - sample.observedAtEpochMs <= LATENCY_OBSERVATION_WINDOW_MS) : [];
    const observationState: LatencyObservationState = chronology ?? (current.length ? 'CURRENT' : 'STALE');
    const oldestObservedAtEpochMs = current.length ? Math.min(...current.map(sample => sample.observedAtEpochMs)) : null;
    const metadata: LatencyObservationMetadata = {
      observationState, observedAtEpochMs, oldestObservedAtEpochMs,
      ageMs: validClock && observedAtEpochMs <= nowTs ? nowTs - observedAtEpochMs : null,
      observationWindowMs: LATENCY_OBSERVATION_WINDOW_MS,
      validForMs: oldestObservedAtEpochMs === null ? null : LATENCY_OBSERVATION_WINDOW_MS - (nowTs - oldestObservedAtEpochMs),
      retainedSamples: window.values.length, currentSamples: current.length,
    };
    return { stage, samples: current.length, ...summarize(current.map(sample => sample.ms)), ...metadata };
  }).sort((a, b) => a.stage.localeCompare(b.stage));
}
export function resetLatency() { stages.clear(); }
