// Offline single-stream synthetic latency regression. Not a production SLA,
// a feature-coverage certificate, or a measurement of providers/OMS.
import { FeatureEngine } from '../server/src/features/indicators.ts';
import { performance } from 'node:perf_hooks';

const WARMUP = 2_000, SAMPLES = 10_000, LIMIT_MS = 1;
const engine = new FeatureEngine();
const bars = Array.from({ length: WARMUP + SAMPLES }, (_, i) => {
  const close = 100 + Math.sin(i / 17) * 4 + Math.cos(i / 3) * 0.5 + i * 0.001;
  const t = 1_700_000_000_000 + i * 60_000;
  return { t, closeTime: t + 59_999, o: close - 0.1, h: close + 0.6, l: close - 0.7, c: close,
    v: 100 + i % 27, tbv: 50 + i % 11 };
});
const samples = [];
for (let i = 0; i < bars.length; i++) {
  const bar = bars[i];
  const start = performance.now();
  const added = engine.ingest([bar]);
  const duration = performance.now() - start;
  // Ensure that each timed call actually processed a complete bar and returned
  // a warmed, valid feature snapshot; an early return cannot satisfy latency.
  if (added !== 1 || engine.last?.t !== bar.t ||
      (i >= WARMUP && !Object.values(engine.last).every(Number.isFinite)))
    throw new Error('canonical FeatureEngine did not produce a complete warmed snapshot');
  if (i >= WARMUP) samples.push(duration);
}
samples.sort((a, b) => a - b);
const pick = p => samples[Math.ceil(samples.length * p) - 1];
const result = { node: process.version, warmup: WARMUP, samples: samples.length,
  p50ms: pick(0.5), p95ms: pick(0.95), p99ms: pick(0.99), maxms: samples.at(-1),
  limitP99ms: LIMIT_MS, scope: 'synthetic warmed single-candle FeatureEngine ingest; excludes network, concurrency, risk and OMS' };
console.log(JSON.stringify(result));
if (result.p99ms > LIMIT_MS) throw new Error('synthetic feature ingest p99 exceeded 1 ms');
