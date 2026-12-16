import { describe, it, expect } from 'vitest';
import { CHART_EMA_LIMIT, F18_LOOKBACK_BARS, FeatureEngine } from '../src/features/indicators.js';
import { classifyRegime } from '../src/regime/regime.js';
import { synthCandles } from './helpers.js';

describe('FeatureEngine (incremental, Part 33.5)', () => {
  it('uses exactly 14 money-flow changes and counts equal widths in the percentile', () => {
    const bars = (prices: number[]) => synthCandles(prices.length).map((candle, i) => ({
      ...candle, o: prices[i], h: prices[i], l: prices[i], c: prices[i], v: 10, tbv: 5,
    }));
    const rising = new FeatureEngine();
    rising.ingest(bars([108, 107, 106, 105, 104, 103, ...Array.from({ length: 15 }, (_, i) => i + 90)]));
    expect(rising.last!.mfi14).toBe(100);
    const flat = new FeatureEngine();
    flat.ingest(bars(Array(39).fill(100)));
    expect(flat.last).toMatchObject({ bbWidthPctile100: 1, mfi14: 50, vwap20: 100, cci20: NaN, efficiencyRatio10: NaN });
  });
  it('incremental ingestion equals batch ingestion', () => {
    const cs = synthCandles(300);
    const a = new FeatureEngine(); a.ingest(cs);
    const b = new FeatureEngine(); for (let i = 0; i < cs.length; i += 7) b.ingest(cs.slice(0, i + 7)); // overlapping chunks
    expect(b.last).toEqual(a.last);
    expect(b.candles.length).toBe(a.candles.length);
  });
  it('quarantines malformed bars without advancing state and accepts a corrected replay', () => {
    const cs = synthCandles(260), engine = new FeatureEngine(), reference = new FeatureEngine();
    engine.ingest(cs.slice(0, 250)); const prior = engine.last, lastT = engine.lastT;
    expect(engine.ingest([{ ...cs[250], c: NaN }, cs[251]])).toBe(0);
    expect(engine.last).toEqual(prior); expect(engine.lastT).toBe(lastT);
    expect(engine.ingest(cs.slice(250))).toBe(10);
    reference.ingest(cs);
    expect(engine.last).toEqual(reference.last);
  });
  it('ignores duplicates and out-of-order older candles', () => {
    const cs = synthCandles(100); const e = new FeatureEngine();
    expect(e.ingest(cs)).toBe(100);
    expect(e.ingest(cs.slice(10, 50))).toBe(0);
  });
  it('projects bounded closed-bar EMA history with the canonical seed and original receipt', () => {
    const candles = synthCandles(470, { drift: 0.003 });
    const engine = new FeatureEngine({ chartObservations: true });
    const reference = new FeatureEngine();
    const firstReceipt = candles[49].t + 3_600_000;
    engine.ingest(candles.slice(0, 50), firstReceipt);
    const initial = engine.chartEmaObservations();
    const mean = (n: number) => candles.slice(0, n).reduce((sum, candle) => sum + candle.c, 0) / n;
    expect(initial[18]).toMatchObject({ ema20: null, ema50: null, knownAt: firstReceipt });
    expect(initial[19]).toMatchObject({ ema20: mean(20), ema50: null });
    expect(initial[48].ema50).toBeNull();
    expect(initial[49].ema50).toBe(mean(50));
    const secondReceipt = candles.at(-1)!.t + 3_600_000;
    engine.ingest(candles.slice(40), secondReceipt);
    const points = engine.chartEmaObservations();
    const prefix = candles.slice(0, candles.length - CHART_EMA_LIMIT + 1);
    reference.ingest(prefix);
    expect(points).toHaveLength(CHART_EMA_LIMIT);
    expect(points[0]).toEqual({ t: prefix.at(-1)!.t, ema20: reference.last!.ema20,
      ema50: reference.last!.ema50, knownAt: secondReceipt });
    reference.ingest(candles);
    expect(points.at(-1)).toMatchObject({ ema20: reference.last!.ema20, ema50: reference.last!.ema50 });
    expect(engine.ingest(candles.slice(-10), secondReceipt + 1)).toBe(0);
    expect(engine.chartEmaObservations(1)).toEqual(points.slice(-1));
    expect(engine.chartEmaInputsAvailableThrough()).toBe(secondReceipt);
    expect(engine.history).toHaveLength(FeatureEngine.HISTORY_KEEP);
    expect(reference.chartEmaObservations()).toEqual([]);
    expect(reference.chartEmaInputsAvailableThrough()).toBeNull();
  });
  it('retains the full EMA prefix receipt across eviction and detects unknown inputs', () => {
    const candles = synthCandles(470);
    const lateReceipt = candles.at(-1)!.t + 3_600_000 + 5_000;
    const earlierReceipt = lateReceipt - 1_000;
    const engine = new FeatureEngine({ chartObservations: true });
    expect(engine.chartEmaInputsAvailableThrough()).toBeNull();
    engine.ingest(candles.slice(0, 100), lateReceipt);
    engine.ingest(candles.slice(100), earlierReceipt);
    expect(engine.chartEmaObservations().every(point => point.knownAt === earlierReceipt)).toBe(true);
    expect(engine.chartEmaInputsAvailableThrough()).toBe(lateReceipt);
    const partial = new FeatureEngine({ chartObservations: true });
    partial.ingest(candles.slice(0, 1));
    partial.ingest(candles.slice(1), lateReceipt);
    expect(partial.chartEmaInputsAvailableThrough()).toBeNull();
  });
  it('EMA matches closed-form on constant series; RSI bounded', () => {
    const cs = synthCandles(250).map((c) => ({ ...c, o: 50, h: 50, l: 50, c: 50 }));
    const e = new FeatureEngine(); e.ingest(cs);
    expect(e.last!.ema20).toBeCloseTo(50, 10); expect(e.last!.ema200).toBeCloseTo(50, 10);
    const up = synthCandles(250, { drift: 0.01, vol: 0.001 }); const u = new FeatureEngine(); u.ingest(up);
    expect(u.last!.rsi14).toBeGreaterThan(90); expect(u.last!.rsi14).toBeLessThanOrEqual(100);
  });
  it('Wilder RSI on a known sequence', () => {
    // classic Wilder example closes
    const closes = [44.34,44.09,44.15,43.61,44.33,44.83,45.10,45.42,45.84,46.08,45.89,46.03,45.61,46.28,46.28];
    const e = new FeatureEngine(); e.ingest(closes.map((c, i) => ({ t: i, o: c, h: c, l: c, c, v: 1 })));
    expect(e.last!.rsi14).toBeCloseTo(70.46, 1);
  });
  // Recovered from PR #59: no partial-history indicator values (they feed specialist readings and risk inputs).
  it('abstains on incomplete rolling windows instead of publishing partial-history indicator values', () => {
    const candles = synthCandles(25);
    const engine = new FeatureEngine();
    engine.ingest(candles.slice(0, 5));
    expect(engine.last).not.toBeNull();
    for (const key of ['bbMid', 'bbUpper', 'bbLower', 'bbPctB', 'cci20', 'vwap20', 'zscore20', 'stochK14', 'williamsR14', 'mfi14', 'realizedVol20', 'volZ20', 'relVol20'] as const) {
      expect(Number.isNaN(engine.last![key]), key).toBe(true);
    }
    engine.ingest(candles.slice(5, 14));
    expect(Number.isFinite(engine.last!.stochK14)).toBe(true);
    expect(Number.isFinite(engine.last!.williamsR14)).toBe(true);
    expect(Number.isNaN(engine.last!.mfi14)).toBe(true);
    engine.ingest(candles.slice(14, 20));
    expect(Number.isFinite(engine.last!.bbMid)).toBe(true);
    expect(Number.isFinite(engine.last!.vwap20)).toBe(true);
    expect(Number.isNaN(engine.last!.realizedVol20)).toBe(true);
    engine.ingest(candles.slice(20, 21));
    expect(Number.isFinite(engine.last!.realizedVol20)).toBe(true);
  });
  it('regime: uptrend detected, insufficient history is UNKNOWN', () => {
    const up = new FeatureEngine(); up.ingest(synthCandles(300, { drift: 0.004, vol: 0.004 }));
    expect(classifyRegime(up.last).regime).toBe('TREND_UP');
    const short = new FeatureEngine(); short.ingest(synthCandles(30));
    expect(classifyRegime(short.last).regime).toBe('UNKNOWN');
  });
});

describe('F18 ATR-normalized chart slope', () => {
  const hour = 3_600_000;
  const linear = (count: number, scale = 1, step = 2) => Array.from({ length: count }, (_, i) => {
    const close = 100 + i * step;
    return { t: i * hour, o: close * scale, h: (close + 1) * scale, l: (close - 1) * scale, c: close * scale, v: 50 };
  });

  it('uses the 20 closed bars and the exact canonical Wilder ATR14', () => {
    const rows = linear(F18_LOOKBACK_BARS);
    const warmedAt = rows.length * hour;
    const source = new FeatureEngine({ chartObservations: true });
    source.ingest(rows.slice(0, -1), warmedAt - hour);
    expect(source.chartAtrSlope('1h', warmedAt)).toBeNull();
    source.ingest(rows.slice(-1), warmedAt);
    const slope = source.chartAtrSlope('1h', warmedAt);
    expect(slope).toEqual({ formulaId: 'F18', formulaVersion: '1', unit: 'ATR_PER_BAR', lookbackBars: 20,
      windowStart: 0, t: 19 * hour, knownAt: warmedAt, slopePerBar: 2, atr14: source.last!.atr14, value: 2 / 3 });
    expect(Object.isFrozen(slope)).toBe(true);
    expect(source.chartAtrSlope('1h', warmedAt + 1)).toBe(slope);
    expect(source.chartAtrSlope('4h', warmedAt)).toBeNull();
    const reference = new FeatureEngine(); reference.ingest(rows, warmedAt);
    expect(reference.last).toEqual(source.last);
    expect(reference.chartAtrSlope('1h', warmedAt)).toBeNull();
  });

  it('is invariant to price scaling and distinguishes zero slope from missing values', () => {
    const read = (scale: number, step: number) => {
      const owner = new FeatureEngine({ chartObservations: true });
      owner.ingest(linear(40, scale, step), 40 * hour);
      return owner.chartAtrSlope('1h', 40 * hour)!;
    };
    const plain = read(1, -2);
    const scaled = read(50, -2);
    expect(plain.value).toBeCloseTo(-2 / 3, 12);
    expect(scaled.value).toBeCloseTo(plain.value, 12);
    expect(scaled.slopePerBar).toBe(plain.slopePerBar * 50);
    expect(scaled.atr14).toBe(plain.atr14 * 50);
    expect(read(1, 0).value).toBe(0);
  });

  it('withholds the value for zero or nonfinite ATR', () => {
    const flat = linear(20, 1, 0).map((row) => ({ ...row, h: row.c, l: row.c }));
    const zero = new FeatureEngine({ chartObservations: true }); zero.ingest(flat, 20 * hour);
    expect(zero.last!.atr14).toBe(0);
    expect(zero.chartAtrSlope('1h', 20 * hour)).toBeNull();
    const overflow = new FeatureEngine({ chartObservations: true });
    overflow.ingest(flat.map((row) => ({ ...row, o: 2e307, c: 2e307, h: 8e307, l: 1e307 })), 20 * hour);
    expect(overflow.last!.atr14).toBe(Infinity);
    expect(overflow.chartAtrSlope('1h', 20 * hour)).toBeNull();
  });

  it('preserves the full prefix cutoff and rejects early, unknown and gapped inputs after eviction', () => {
    const rows = linear(450);
    const asOf = rows.length * hour;
    const delayed = new FeatureEngine({ chartObservations: true });
    delayed.ingest(rows.slice(0, 1), asOf + 30);
    delayed.ingest(rows.slice(1), asOf);
    expect(delayed.chartAtrSlope('1h', asOf + 29)).toBeNull();
    expect(delayed.chartAtrSlope('1h', asOf + 30)?.knownAt).toBe(asOf + 30);
    expect(delayed.chartAtrSlope('1h', NaN)).toBeNull();

    for (const [firstReceipt, second] of [[undefined, 1], [hour - 1, 1], [asOf, 2]] as const) {
      const partial = new FeatureEngine({ chartObservations: true });
      partial.ingest(rows.slice(0, 1), firstReceipt);
      partial.ingest(rows.slice(second), asOf);
      expect(partial.candles).toHaveLength(400);
      expect(partial.chartAtrSlope('1h', asOf)).toBeNull();
    }
  });
});

it('keeps prior-only extrema, population moments and volume at warmup and retention boundaries', () => {
  const input = synthCandles(425, { seed: 771 });
  const engine = new FeatureEngine({ chartObservations: true });
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const sd = (values: number[]) => Math.sqrt(mean(values.map(x => (x - mean(values)) ** 2)));
  for (const [i, candle] of input.entries()) {
    if (i === 55 || i === 400) Object.assign(candle, { h: 1e5, l: 0.01, v: 1e6 });
    engine.ingest([candle], candle.closeTime! + 1);
    const f = engine.last!;
    const prior = input.slice(Math.max(0, i - 55), i);
    const highs = (k: number) => Math.max(...prior.slice(-k).map(b => b.h));
    const lows = (k: number) => Math.min(...prior.slice(-k).map(b => b.l));
    expect([f.swingHigh, f.swingLow]).toEqual([highs(10), lows(10)]);
    expect([f.donchHigh20, f.donchLow20, f.donchHigh55, f.donchLow55]).toEqual([
      i >= 20 ? highs(20) : NaN, i >= 20 ? lows(20) : NaN,
      i >= 55 ? highs(55) : NaN, i >= 55 ? lows(55) : NaN,
    ]);
    const closes = input.slice(Math.max(0, i - 19), i + 1).map(b => b.c);
    const volumes = prior.slice(-20).map(b => b.v);
    const returns = prior.slice(-20).map((b, j, bars) => Math.log((bars[j + 1] ?? candle).c / b.c));
    expect(f.bbUpper).toBe(i >= 19 ? mean(closes) + 2 * sd(closes) : NaN);
    expect(f.relVol20).toBe(i >= 20 ? candle.v / mean(volumes) : NaN);
    expect(f.volZ20).toBe(i >= 20 ? (candle.v - mean(volumes)) / sd(volumes) : NaN);
    expect(f.realizedVol20).toBe(i >= 20 ? sd(returns) : NaN);
  }
});
