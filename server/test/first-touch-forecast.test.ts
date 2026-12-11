import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { synthCandles } from './helpers.js';
import {
  BARRIER_ATR_MULTIPLE, FIRST_TOUCH_HORIZON_BARS, buildFirstTouchForecast, firstTouchBarriers, labelFirstTouch,
  type FirstTouchBarriers,
} from '../src/ditas/firstTouchForecast.js';
import type { Candle } from '../src/market/types.js';

const H = 3_600_000;
const ID = 'futures:binance-usdm:BTCUSDT';
const series = (n = 100) => synthCandles(n, { vol: 0.01, seed: 1 });
const asOfFor = (c: readonly Candle[]) => c.at(-1)!.t + H + 1000;
const build = (c: readonly Candle[]) => buildFirstTouchForecast(ID, '1h', c, asOfFor(c));
const B: FirstTouchBarriers = { upper: 102, lower: 98, atr: 2, atrMultiple: 1 };
const pb = (h: number, l: number): Candle => ({ t: 0, o: 100, h, l, c: 100, v: 1 });

describe('firstTouchBarriers', () => {
  it('places symmetric ATR barriers', () => {
    expect(firstTouchBarriers(100, 2)).toEqual({ upper: 100 + 2 * BARRIER_ATR_MULTIPLE, lower: 98, atr: 2, atrMultiple: BARRIER_ATR_MULTIPLE });
  });
  it('returns null for unusable inputs', () => {
    expect(firstTouchBarriers(100, null)).toBeNull();
    expect(firstTouchBarriers(100, 0)).toBeNull();
    expect(firstTouchBarriers(100, -1)).toBeNull();
    expect(firstTouchBarriers(100, NaN)).toBeNull();
    expect(firstTouchBarriers(100, Infinity)).toBeNull();
    expect(firstTouchBarriers(0, 1)).toBeNull();
    expect(firstTouchBarriers(-5, 1)).toBeNull();
    expect(firstTouchBarriers(100, 100)).toBeNull(); // lower barrier would be zero
    expect(firstTouchBarriers(100, 150)).toBeNull(); // lower barrier would be negative
  });
});

describe('labelFirstTouch', () => {
  it('labels upside first, downside first and neither', () => {
    expect(labelFirstTouch([pb(101, 99), pb(103, 99)], B)).toBe('UPSIDE_FIRST');
    expect(labelFirstTouch([pb(101, 99), pb(101, 97)], B)).toBe('DOWNSIDE_FIRST');
    expect(labelFirstTouch([pb(101, 99), pb(101.9, 98.1)], B)).toBe('NEITHER');
  });
  it('uses the earliest touching bar', () => {
    expect(labelFirstTouch([pb(103, 99), pb(101, 90)], B)).toBe('UPSIDE_FIRST');
    expect(labelFirstTouch([pb(101, 97), pb(110, 99)], B)).toBe('DOWNSIDE_FIRST');
  });
  it('touches are inclusive', () => {
    expect(labelFirstTouch([pb(102, 99)], B)).toBe('UPSIDE_FIRST');
    expect(labelFirstTouch([pb(101, 98)], B)).toBe('DOWNSIDE_FIRST');
    expect(labelFirstTouch([pb(101.99, 98.01)], B)).toBe('NEITHER');
  });
  it('is AMBIGUOUS when one bar crosses both barriers, even exactly at both', () => {
    expect(labelFirstTouch([pb(103, 97)], B)).toBe('AMBIGUOUS');
    expect(labelFirstTouch([pb(102, 98)], B)).toBe('AMBIGUOUS');
    expect(labelFirstTouch([pb(101, 99), pb(105, 95)], B)).toBe('AMBIGUOUS');
  });
  it('returns null for a malformed bar or empty path rather than NEITHER', () => {
    expect(labelFirstTouch([], B)).toBeNull();
    expect(labelFirstTouch([pb(99, 101)], B)).toBeNull();
    expect(labelFirstTouch([pb(NaN, 99)], B)).toBeNull();
    expect(labelFirstTouch([pb(101, Infinity)], B)).toBeNull();
    expect(labelFirstTouch([pb(101, 99), undefined as unknown as Candle], B)).toBeNull();
    expect(labelFirstTouch(undefined as unknown as Candle[], B)).toBeNull();
  });
  it('a malformed bar after a touch is not reached', () => {
    expect(labelFirstTouch([pb(103, 99), pb(99, 101)], B)).toBe('UPSIDE_FIRST');
  });
});

describe('buildFirstTouchForecast', () => {
  it('builds a SHADOW forecast with normalized probabilities and no authority', () => {
    const c = series();
    const f = build(c)!;
    expect(f).not.toBeNull();
    const { upsideFirst, downsideFirst, neither } = f.probabilities;
    expect(upsideFirst + downsideFirst + neither).toBeCloseTo(1, 12);
    for (const p of [upsideFirst, downsideFirst, neither]) { expect(p).toBeGreaterThan(0); expect(p).toBeLessThan(1); }
    expect(f).toMatchObject({ status: 'SHADOW', abstainReasons: [], tradingAuthority: false, calibrationStatus: 'MEASURED_NOT_CERTIFIED',
      instrumentId: ID, timeframe: '1h', horizonBars: FIRST_TOUCH_HORIZON_BARS, referencePrice: c.at(-1)!.c });
    expect(f.uncertainty).toBeGreaterThan(0);
    expect(f.uncertainty).toBeLessThanOrEqual(1);
    expect(f.sampleCount).toBeGreaterThanOrEqual(24);
    expect(f.historicalEvaluation.sampleCount).toBeGreaterThanOrEqual(24);
    expect(f.historicalEvaluation.model.brierScore).toBeLessThan(f.historicalEvaluation.uniform.brierScore);
  });

  it('sets referenceAt, targetAt = referenceAt + 4 * interval, and bracketing barriers', () => {
    const c = series();
    const f = build(c)!;
    expect(f.referenceAt).toBe(c.at(-1)!.t + H);
    expect(f.targetAt).toBe(f.referenceAt + 4 * H);
    expect(f.asOf).toBe(asOfFor(c));
    expect(f.barriers.lower).toBeGreaterThan(0);
    expect(f.barriers.lower).toBeLessThan(f.referencePrice);
    expect(f.barriers.upper).toBeGreaterThan(f.referencePrice);
    expect(f.barriers.upper - f.referencePrice).toBeCloseTo(f.referencePrice - f.barriers.lower, 9);
    expect(f.barriers.atrMultiple).toBe(BARRIER_ATR_MULTIPLE);
  });

  it('returns null for invalid input (fail closed)', () => {
    const c = series();
    const asOf = asOfFor(c);
    expect(buildFirstTouchForecast('', '1h', c, asOf)).toBeNull();
    expect(buildFirstTouchForecast('   ', '1h', c, asOf)).toBeNull();
    expect(buildFirstTouchForecast(ID, '2s' as never, c, asOf)).toBeNull();
    expect(buildFirstTouchForecast(ID, 'toString' as never, c, asOf)).toBeNull();
    expect(buildFirstTouchForecast(ID, '1h', c, 0)).toBeNull();
    expect(buildFirstTouchForecast(ID, '1h', c, 1.5)).toBeNull();
    expect(buildFirstTouchForecast(ID, '1h', null as never, asOf)).toBeNull();
    expect(buildFirstTouchForecast(ID, '1h', [], asOf)).toBeNull();
  });

  it('returns null with too few candles to train and evaluate', () => {
    expect(build(series(10))).toBeNull();
    expect(build(series(40))).toBeNull();
    expect(build(series(60))).toBeNull();
  });

  it('returns null for gapped, duplicated, forming or malformed candles', () => {
    const c = series();
    const gap = [...c.slice(0, 50), ...c.slice(51)];
    expect(build(gap)).toBeNull();
    const dup = [...c.slice(0, 50), c[49], ...c.slice(50)];
    expect(build(dup)).toBeNull();
    expect(buildFirstTouchForecast(ID, '1h', c, c.at(-1)!.t + 10)).toBeNull(); // last bar still forming
    const bad = c.map((b, i) => (i === 30 ? { ...b, c: -1 } : b));
    expect(build(bad)).toBeNull();
    const badClose = c.map((b, i) => (i === 30 ? { ...b, closeTime: b.t + 5 } : b));
    expect(build(badClose)).toBeNull();
  });

  it('returns null when asOf is after the first path bar has closed (stale reference)', () => {
    const c = series();
    const referenceAt = c.at(-1)!.t + H;
    expect(buildFirstTouchForecast(ID, '1h', c, referenceAt + H - 1)).not.toBeNull();
    expect(buildFirstTouchForecast(ID, '1h', c, referenceAt + H)).toBeNull();
  });

  it('returns null above the candle cap', () => {
    expect(build(series(401))).toBeNull();
  });

  it('abstains with MARKET_SHOCK_ON_REFERENCE_BAR when the last bar is a shock', () => {
    const c = series();
    const last = c.at(-1)!;
    const t = last.t + H;
    const crash: Candle = { t, closeTime: t + H - 1, o: last.c, h: last.c, l: last.c * 0.88, c: last.c * 0.9, v: 1250 };
    const f = build([...c, crash])!;
    expect(f).not.toBeNull();
    expect(f.status).toBe('ABSTAIN');
    expect(f.abstainReasons).toContain('MARKET_SHOCK_ON_REFERENCE_BAR');
    expect(f.tradingAuthority).toBe(false);
    const sum = f.probabilities.upsideFirst + f.probabilities.downsideFirst + f.probabilities.neither;
    expect(sum).toBeCloseTo(1, 12);
  });

  it('has no look-ahead: the forecast at a prefix does not depend on any later bars', () => {
    const full = series(160);
    for (const k of [90, 110, 130]) {
      const prefix = full.slice(0, k);
      const future = full.slice(k).map((b) => ({ ...b, o: b.o * 3, h: b.h * 3, l: b.l * 0.2, c: b.c * 3 })); // wildly different futures
      const a = build(prefix);
      const b = build([...prefix, ...future].slice(0, k));
      expect(a).not.toBeNull();
      expect(b).toEqual(a);
    }
  });

  it('is deterministic and does not mutate its input', () => {
    const c = series();
    const snapshot = JSON.stringify(c);
    expect(build(c)).toEqual(build(c));
    expect(JSON.stringify(c)).toBe(snapshot);
  });

  it('only trains on labels whose whole path is closed: the last 4 bars add no labels', () => {
    const c = series();
    const f = build(c)!;
    const fMinus = build(c.slice(0, -1))!;
    // One more closed bar resolves at most one more label.
    expect(f.sampleCount - fMinus.sampleCount).toBeLessThanOrEqual(1);
    expect(f.sampleCount).toBeLessThanOrEqual(c.length - FIRST_TOUCH_HORIZON_BARS);
  });
});

describe('shadow-only research modules import no decision, risk, exec or portfolio code', () => {
  const files = ['src/regime/shock.ts', 'src/regime/fallingKnife.ts', 'src/ditas/firstTouchForecast.ts', 'src/ditas/adaptiveEvidence.ts'];
  for (const rel of files) {
    it(rel, () => {
      const text = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
      const specs = [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
      expect(specs.length).toBeGreaterThan(0);
      for (const spec of specs) {
        expect(spec, `${rel} imports ${spec}`).not.toMatch(/(^|\/)(decision|risk|exec|portfolio)(\/|$)/);
      }
    });
  }
});
