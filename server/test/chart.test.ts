import { describe, expect, it } from 'vitest';
import { closedCandleMotion, FeatureEngine } from '../src/features/indicators.js';
import { analyzeChart } from '../src/chart/analysis.js';
import { replayChart } from '../src/chart/replay.js';
import type { Candle } from '../src/market/types.js';

const H = 3_600_000;
const history = (n = 30): Candle[] => Array.from({ length: n }, (_, i) => ({ t: i * H, o: 100, h: 102, l: 98, c: 101, v: 10 }));
const analyze = (cs: Candle[]) => analyzeChart('test:fixture', '1h', cs, cs.length * H);

describe('deterministic chart intelligence', () => {
  it('abstains with insufficient data and does not invent a trend', () => {
    expect(analyze(history(10))).toMatchObject({ status: 'INSUFFICIENT_DATA', decision: 'NO TRADE', detections: [] });
    expect(analyze(history()).trend).toBe('UNKNOWN');
  });
  it.each(['gap', 'duplicate', 'negative', 'nan', 'badRange', 'forming', 'badCloseTime'])('rejects %s data', fault => {
    const cs = history();
    if (fault === 'gap') cs.splice(5, 1);
    if (fault === 'duplicate') cs[5].t = cs[4].t;
    if (fault === 'negative') cs[5].v = -1;
    if (fault === 'nan') cs[5].c = NaN;
    if (fault === 'badRange') cs[5].l = 110;
    if (fault === 'forming') cs[29].t += H;
    if (fault === 'badCloseTime') cs[5].closeTime = Infinity;
    expect(analyze(cs)).toMatchObject({ status: 'INVALID', detections: [], decision: 'NO TRADE' });
  });
  it('rejects fractional timestamps and a close timestamp that disagrees with the bar interval', () => {
    const cs = history().map(c => ({ ...c, closeTime: c.t + H - 1 }));
    expect(analyze(cs).status).toBe('VALID');
    cs[5].closeTime = cs[5].t + H - 2;
    expect(analyze(cs).issues).toContain('inconsistent candle timestamps');
    const fractional = history().map(c => ({ ...c, t: c.t + 0.5 }));
    expect(analyzeChart('test', '1h', fractional, 30 * H + 1).status).toBe('INVALID');
    expect(analyzeChart('test', '1h', history(), 30 * H + 0.5).status).toBe('INVALID');
  });
  it('detects abrupt closed-bar expansion with prior-only Wilder ATR and no trading authority', () => {
    const cs = history();
    cs[29] = { ...cs[29], h: 120, c: 119 };
    const motion = closedCandleMotion(cs)!;
    const prior = new FeatureEngine(); prior.ingest(cs.slice(0, -1));
    expect(motion).toMatchObject({ direction: 'UP', priorAtr14: 4, trueRange: 22, rangeToPriorAtr: 5.5 });
    expect(motion.priorAtr14).toBe(prior.last!.atr14);
    expect(Object.isFrozen(motion)).toBe(true);
    expect(analyze(cs)).toMatchObject({ decision: 'NO TRADE' });
    const signal = analyze(cs).detections.find(d => d.kind === 'CANDLE_RANGE_EXPANSION');
    expect(signal).toMatchObject({ calibration: 'NOT_CALIBRATED', boundaries: { low: 98, high: 120 } });
    expect(signal!.evidence).toContain('true range/previous ATR=5.5');
    expect(analyzeChart('test', '1h', cs, 30 * H - 1).detections).toEqual([]);
    const before = replayChart('test', '1h', cs, 29);
    expect(before.report.detections.some(d => d.kind === 'CANDLE_RANGE_EXPANSION')).toBe(false);
    cs[29] = { ...cs[29], o: 100, h: 102, l: 70, c: 71 };
    expect(closedCandleMotion(cs)).toMatchObject({ direction: 'DOWN', priorAtr14: 4, trueRange: 32 });
    expect(replayChart('test', '1h', cs, 29)).toEqual(before);
  });
  it('never manufactures expansion from a zero or unwarmed ATR baseline', () => {
    const flat = history().map(c => ({ ...c, o: 100, h: 100, l: 100, c: 100 }));
    flat[29] = { ...flat[29], o: 130, h: 130, l: 130, c: 130 };
    expect(closedCandleMotion(flat)).toMatchObject({ direction: 'FLAT', trueRange: 30, bodyFraction: 0, priorAtr14: null, rangeToPriorAtr: null });
    expect(analyze(flat).detections.some(d => d.kind === 'CANDLE_RANGE_EXPANSION')).toBe(false);
    expect(closedCandleMotion(history(10))).toMatchObject({ priorAtr14: null, rangeToPriorAtr: null });
  });
  it('rejects stale histories', () => {
    expect(analyzeChart('test', '1h', history(), 40 * H).issues).toContain('stale candle history');
  });
  it('detects body engulfing with auditable metadata', () => {
    const cs = history(); cs[28] = { ...cs[28], o: 101, c: 99 }; cs[29] = { ...cs[29], o: 98, c: 102 };
    const d = analyze(cs).detections.find(d => d.kind === 'BULLISH_ENGULFING')!;
    expect(d).toMatchObject({ instrument: 'test:fixture', timeframe: '1h', detectedAt: 30 * H, expiresAt: 31 * H, boundaries: { low: 98, high: 102 }, calibration: 'NOT_CALIBRATED' });
    expect(d.evidence.length).toBeGreaterThan(0); expect(d.invalidation).toContain('98');
  });
  it('compares breakouts against prior bars, excluding the signal candle', () => {
    const cs = history(); cs[29] = { ...cs[29], h: 106, c: 105 };
    expect(analyze(cs).detections.map(d => d.kind)).toContain('BREAKOUT_UP');
    cs[29].c = 101;
    const r = analyze(cs);
    expect(r.detections.map(d => d.kind)).not.toContain('BREAKOUT_UP');
    expect(r.detections.map(d => d.kind)).toContain('UPPER_LIQUIDITY_SWEEP_HYPOTHESIS');
  });
  it('requires right-side confirmation before exposing a swing pivot', () => {
    const cs = history();
    for (const [i, px] of [[5, 105], [15, 108], [28, 112]]) cs[i].h = px;
    cs[10].l = 95; cs[20].l = 96;
    const r = analyze(cs);
    expect(r.trend).toBe('BULLISH');
    expect(r.detections.find(d => d.kind === 'SWING_STRUCTURE')!.evidence.join(' ')).not.toContain('112');
  });
  it('exposes a pivot only after every input bar has a known receipt at the cutoff', () => {
    const cs = history(31);
    cs[5].l = 94; cs[15].l = 95; cs[10].h = 105;
    cs[27].h = 112;
    const receiptDelay = 2 * 60_000;
    const observed = cs.map(({ t }) => ({ t, knownAt: t + H + receiptDelay }));
    const prefix = cs.slice(0, 30);
    const asOf = prefix.length * H;
    const evidence = { observations: observed };
    expect(analyzeChart('test', '1h', cs.slice(0, 29), asOf, evidence).confirmedPivots).toHaveLength(3);
    const pending = analyzeChart('test', '1h', prefix, asOf, evidence);
    expect(pending.confirmedPivots).toHaveLength(3);
    expect(pending.trend).toBe('UNKNOWN');
    expect(pending.detections.some(row => row.kind === 'SWING_STRUCTURE')).toBe(false);
    const accepted = analyzeChart('test', '1h', prefix, asOf + receiptDelay, evidence);
    expect(accepted.trend).toBe('BULLISH');
    expect(accepted.confirmedPivots?.slice(-1)).toEqual([{ kind: 'HIGH', price: 112, t: 27 * H, formulaId: 'F17', formulaVersion: '1',
      inputBars: [25, 26, 27, 28, 29].map(i => i * H), confirmedAt: asOf, knownAt: asOf + receiptDelay }]);
    cs[30].h = 120;
    expect(analyzeChart('test', '1h', cs.slice(0, 30), asOf + receiptDelay, evidence)).toEqual(accepted);
    const missing = { observations: observed.filter(row => row.t !== 25 * H) };
    expect(analyzeChart('test', '1h', prefix, asOf + receiptDelay, missing).confirmedPivots).toHaveLength(3);
    expect(replayChart('test', '1h', cs, 30).report.confirmedPivots).toBeUndefined();
  });
  it('is pure and deterministic', () => {
    const cs = history(); const original = structuredClone(cs);
    expect(analyze(cs)).toEqual(analyze(cs)); expect(cs).toEqual(original);
  });
  it('exposes F18 only for its admitted chart window and never alters detections or replay', () => {
    const candles = history(24);
    const knownAt = 24 * H + 500;
    const owner = new FeatureEngine({ chartObservations: true });
    owner.ingest(candles, knownAt);
    const atrSlope = owner.chartAtrSlope('1h', knownAt);
    const evidence = { observations: owner.chartEmaObservations() };
    const base = analyzeChart('test', '1h', candles, knownAt, evidence);
    expect(atrSlope).not.toBeNull();
    expect(analyzeChart('test', '1h', candles, knownAt, { ...evidence, atrSlope })).toEqual({ ...base, atrSlope });
    expect(analyzeChart('test', '1h', candles, knownAt - 1, { ...evidence, atrSlope }).atrSlope).toBeUndefined();
    expect(analyzeChart('test', '1h', candles, knownAt, { ...evidence, atrSlope, integrityIssues: ['provider conflict'] }).atrSlope).toBeUndefined();
    expect(analyzeChart('test', '1h', candles.slice(0, -1), knownAt, { ...evidence, atrSlope }).atrSlope).toBeUndefined();
    expect(analyzeChart('test', '1h', candles, 28 * H, { ...evidence, atrSlope }).atrSlope).toBeUndefined();
    expect(replayChart('test', '1h', candles, 24).report.atrSlope).toBeUndefined();
  });
});

describe('blind historical replay', () => {
  it('does not inspect or expose hidden future OHLCV', () => {
    const cs = history(50); const first = replayChart('test', '1h', cs, 25);
    cs[30] = { t: NaN, o: NaN, h: NaN, l: NaN, c: NaN, v: NaN };
    expect(replayChart('test', '1h', cs, 25)).toEqual(first);
    expect(first.candles).toHaveLength(25); expect(first.asOf).toBe(25 * H);
    expect(() => replayChart('test', '1h', cs, 31)).toThrow();
  });
  it('matches direct prefix analysis at each step', () => {
    const cs = history(50);
    for (let n = 1; n <= cs.length; n++) expect(replayChart('test', '1h', cs, n).report).toEqual(analyzeChart('test', '1h', cs.slice(0, n), n * H));
  });
  it.each([0, -1, 1.5, 51])('rejects invalid cursor %s', n => {
    expect(() => replayChart('test', '1h', history(50), n)).toThrow();
  });
});
