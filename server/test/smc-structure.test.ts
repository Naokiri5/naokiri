import { describe, expect, it } from 'vitest';
import { analyzeSmcStructure } from '../src/chart/smcStructure.js';
import { INTERVAL_MS, type Candle, type Interval } from '../src/market/types.js';

const INSTRUMENT = 'futures:binance-usdm:BTCUSDT';
const M = INTERVAL_MS['15m'];
const NOW = 40 * INTERVAL_MS['4h'];
function bars(frame: Interval): Candle[] {
  const width = INTERVAL_MS[frame];
  return Array.from({ length: 32 }, (_, i) => ({
    t: NOW - (32 - i) * width, o: 100, c: 101, l: 98, h: 102, v: 10,
  }));
}
function fixture(): Record<Interval, Candle[]> {
  const h1 = bars('1h'), h4 = bars('4h'), m15 = bars('15m');
  for (const history of [h1, h4]) {
    history[5].h = 110; history[10].l = 90;
    history[15].h = 120; history[20].l = 92;
  }
  m15[29] = { ...m15[29], o: 100, h: 102, l: 95, c: 99, v: 20 };
  m15[30] = { ...m15[30], o: 99, h: 111, l: 99, c: 110 };
  m15[31] = { ...m15[31], o: 110, h: 112, l: 104, c: 110 };
  return { '15m': m15, '1h': h1, '4h': h4 };
}
const analyze = (candles = fixture(), asOf = NOW) => analyzeSmcStructure(INSTRUMENT, candles, asOf);
function prefix(candles: Record<Interval, Candle[]>, asOf: number): Record<Interval, Candle[]> {
  return Object.fromEntries((['15m', '1h', '4h'] as const).map(frame =>
    [frame, candles[frame].filter(c => c.t + INTERVAL_MS[frame] <= asOf)])) as Record<Interval, Candle[]>;
}

describe('SMC closed-candle structure research', () => {
  it('composes confirmed HTF pivots, prior range sweep, reclaim and displacement/FVG without authority', () => {
    const candles = fixture();
    const original = structuredClone(candles);
    const evidence = analyze(candles);
    expect(evidence).toMatchObject({
      version: 'smc-structure-v1', instrument: INSTRUMENT, asOf: NOW, expiresAt: NOW + M,
      status: 'OBSERVED', stance: 'ABSTAIN', tradingAuthority: false, bias: 'BULLISH',
      range: { low: 90, high: 120, equilibrium: 105, zone: 'DISCOUNT',
        anchoredAt: NOW - 3 * M, evaluatedAt: NOW - 2 * M, evaluatedPrice: 99 },
      sweep: { side: 'LOW', level: 98, wick: 95, sweptAt: NOW - 2 * M, reclaimedAt: NOW - 2 * M, relativeVolume: 2 },
      displacement: { direction: 'UP', gapLow: 102, gapHigh: 104, detectedAt: NOW },
    });
    expect(evidence.displacement!.rangeToPriorAtr).toBeGreaterThanOrEqual(1.5);
    expect(evidence.reasons).toContain('UNQUALIFIED_RESEARCH_ONLY');
    expect(analyze(candles)).toEqual(evidence);
    expect(candles).toEqual(original);
  });
  it('handles the symmetric bearish pattern', () => {
    const candles = fixture();
    for (const frame of ['15m', '1h', '4h'] as const) {
      candles[frame] = candles[frame].map(c => ({ ...c, o: 200 - c.o, h: 200 - c.l, l: 200 - c.h, c: 200 - c.c }));
    }
    expect(analyze(candles)).toMatchObject({
      status: 'OBSERVED', stance: 'ABSTAIN', tradingAuthority: false, bias: 'BEARISH',
      range: { low: 80, high: 110, equilibrium: 95, zone: 'PREMIUM' },
      sweep: { side: 'HIGH', level: 102, wick: 105, relativeVolume: 2 },
      displacement: { direction: 'DOWN', gapLow: 96, gapHigh: 98 },
    });
  });
  it('cannot confirm an FVG before the third candle has closed', () => {
    const candles = fixture();
    const cutoff = NOW - M;
    const before = analyze(prefix(candles, cutoff), cutoff);
    expect(before).toMatchObject({ status: 'INCOMPLETE', displacement: null });
    candles['15m'][31].h = NaN;
    expect(analyze(prefix(candles, cutoff), cutoff)).toEqual(before);
    expect(analyze(candles, cutoff)).toMatchObject({ status: 'INVALID', range: null, sweep: null, displacement: null });
  });
  it('requires a reclaim within three bars and supports multi-bar confirmation', () => {
    const candles = fixture();
    const lower = candles['15m'];
    lower[28] = { ...lower[28], o: 100, h: 102, l: 95, c: 96, v: 20 };
    lower[29] = { ...lower[29], o: 96, h: 102, l: 95, c: 99, v: 10 };
    const evidence = analyze(candles);
    expect(evidence).toMatchObject({ status: 'OBSERVED', sweep: {
      sweptAt: NOW - 3 * M, reclaimedAt: NOW - 2 * M, wick: 95,
    } });
    const cutoff = NOW - 3 * M;
    expect(analyze(prefix(candles, cutoff), cutoff)).toMatchObject({
      status: 'INCOMPLETE', reasons: ['AWAITING_SWEEP_RECLAIM'], sweep: null,
    });
  });
  it('does not use a range whose pivot confirmation was still hidden when the sweep opened', () => {
    const candles = fixture(), h1 = candles['1h'];
    // The second higher low only becomes visible after the current hour closes.
    h1[20].l = 98;
    h1[29].l = 93;
    expect(analyze(candles)).toMatchObject({
      status: 'INCOMPLETE', reasons: ['HTF_BIAS_NOT_ALIGNED_AT_SWEEP'], displacement: null,
    });
  });
  it('abstains when the sweep is unconfirmed or ambiguous', () => {
    const thin = fixture();
    thin['15m'][29].v = 11;
    expect(analyze(thin)).toMatchObject({ status: 'INCOMPLETE', reasons: ['SWEEP_VOLUME_NOT_CONFIRMED'], displacement: null });
    const twoSided = fixture();
    twoSided['15m'][29].h = 103;
    expect(analyze(twoSided)).toMatchObject({ status: 'INCOMPLETE', reasons: ['AMBIGUOUS_TWO_SIDED_SWEEP'], displacement: null });
  });
  it('rejects equilibrium and wrong-side range locations without declaring a qualified setup', () => {
    const neutral = fixture();
    for (const frame of ['4h', '1h'] as const) {
      neutral[frame][10].l = 78; neutral[frame][20].l = 90;
    }
    expect(analyze(neutral)).toMatchObject({
      status: 'INCOMPLETE', reasons: ['EQUILIBRIUM_CHOP'], range: { zone: 'EQUILIBRIUM' }, displacement: null,
    });
  });
  it('requires the middle candle direction, meaningful displacement and a true three-bar FVG', () => {
    const weak = fixture();
    weak['15m'][30] = { ...weak['15m'][30], o: 110, c: 99 };
    expect(analyze(weak)).toMatchObject({
      status: 'INCOMPLETE', reasons: ['DISPLACEMENT_FVG_NOT_CONFIRMED'], displacement: null,
    });
    const noGap = fixture();
    noGap['15m'][31].l = 102;
    expect(analyze(noGap)).toMatchObject({
      status: 'INCOMPLETE', reasons: ['DISPLACEMENT_FVG_NOT_CONFIRMED'], displacement: null,
    });
  });

  it.each(['gap', 'future', 'malformed', 'missing', 'clock-phase', 'stale', 'oversized'])('fails closed for %s input', fault => {
    const candles = fixture();
    if (fault === 'gap') candles['15m'].splice(10, 1);
    if (fault === 'future') candles['15m'][31].t += M;
    if (fault === 'malformed') candles['1h'][5].h = NaN;
    if (fault === 'missing') candles['4h'] = [];
    if (fault === 'clock-phase') candles['15m'].forEach(c => { c.t -= 1; });
    if (fault === 'stale') candles['15m'].pop();
    if (fault === 'oversized') candles['15m'] = Array.from({ length: 401 }, () => candles['15m'][0]);
    expect(analyze(candles)).toMatchObject({
      status: 'INVALID', tradingAuthority: false, stance: 'ABSTAIN', expiresAt: null,
      range: null, sweep: null, displacement: null,
    });
  });

  it('only uses the original bar-end expiry, not the observation time or re-analysis clock', () => {
    expect(analyze(fixture(), NOW + 1).expiresAt).toBe(NOW + M);
    expect(analyze(fixture(), NOW + M)).toMatchObject({ status: 'INVALID', expiresAt: null });
  });
});
