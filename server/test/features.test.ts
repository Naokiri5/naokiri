import { describe, it, expect } from 'vitest';
import { FeatureEngine } from '../src/features/indicators.js';
import { classifyRegime } from '../src/regime/regime.js';
import { synthCandles } from './helpers.js';

describe('FeatureEngine (incremental, Part 33.5)', () => {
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
