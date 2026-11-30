// Offline observation microbenchmark, NOT an OMS/market/production latency certificate.
// Run: node --import tsx scripts/benchmark-internal-processes.mts [iterations]
import { monitorEventLoopDelay, PerformanceObserver, performance } from 'node:perf_hooks';
import { setTimeout as pause } from 'node:timers/promises';
import {
  internalProcessOverview, recordAutonomicObservation, resetInternalProcesses,
} from '../server/src/knowledge/cognitive/internalProcesses.js';

const iterations = Number(process.argv[2] ?? 20_000);
if (!Number.isSafeInteger(iterations) || iterations < 1000 || iterations > 200_000)
  throw new Error('iterations must be an integer from 1000 to 200000');

const stage = new Float64Array(iterations), view = new Float64Array(iterations);
const gc: number[] = [];
const delay = monitorEventLoopDelay({ resolution: 10 });
const gcObserver = new PerformanceObserver(list => {
  for (const entry of list.getEntries()) if (gc.length < 2000) gc.push(entry.duration);
});
const base = 1_800_000_000_000;
function sample(index: number, measure: boolean) {
  const now = base + index;
  const failing = index % 10 === 0;
  const input = { now, monitorAt: now - 100, monitorMaxAgeMs: 45_000,
    monitorFailing: failing, eventLoopUtilization: 0.2 };
  const t0 = performance.now();
  const observation = recordAutonomicObservation(input);
  const t1 = performance.now();
  const snapshot = internalProcessOverview(now, 180_000);
  const t2 = performance.now();
  if (observation.researchAllowed === failing || snapshot.tradingAuthority !== false ||
      snapshot.autonomicProtection.observation?.researchAllowed !== !failing)
    throw new Error('unexpected cognitive observation');
  if (measure) { stage[index] = t1 - t0; view[index] = t2 - t1; }
}
function percentiles(values: ArrayLike<number>) {
  const sorted = Array.from(values).sort((a, b) => a - b);
  const pick = (q: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length*q))] : null;
  return { samples: sorted.length, p50Ms: pick(0.5), p95Ms: pick(0.95), p99Ms: pick(0.99) };
}

try {
  for (let n = 0; n < 2000; n++) sample(n, false);
  gcObserver.observe({ entryTypes: ['gc'] });
  delay.enable();
  // Give the histogram monitor time to establish its sampling interval.
  await pause(20);
  const started = performance.now();
  for (let n = 0; n < iterations; n++) {
    sample(n, true);
    if ((n + 1) % 256 === 0) await pause(1);
  }
  const elapsedMs = performance.now() - started;
  await pause(20);
  console.log(JSON.stringify({
    synthetic: true, operation: 'canonical internal-process observation + status view',
    iterations, elapsedMs, observation: percentiles(stage), statusView: percentiles(view),
    eventLoopDelay: { resolutionMs: 10, samples: delay.count,
      p50Ms: delay.percentile(50)/1e6, p95Ms: delay.percentile(95)/1e6, p99Ms: delay.percentile(99)/1e6 },
    gcPauses: percentiles(gc),
    limits: 'No market ingestion, database, execution, SSE client, or hosted runtime measured; this is not buildTickFrame.',
  }, null, 2));
} finally {
  delay.disable();
  gcObserver.disconnect();
  resetInternalProcesses();
}
