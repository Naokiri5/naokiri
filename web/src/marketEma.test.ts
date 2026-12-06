import { describe, expect, it } from 'vitest';
import { chartIntervalMs, emaPlot, latestClosedEma, readConfirmedPivots, readMarketCandles, readMarketEma,
  type MarketCandle, type MarketEma, type MarketPivot } from './marketEma';

const hour = chartIntervalMs['1h'];
const start = 1_800_000_000_000;
const id = 'crypto:binance:BTCUSDT';
const candles: MarketCandle[] = Array.from({ length: 5 }, (_, index) => ({
  t: start + index * hour, o: 100, h: index === 2 ? 110 : 105, l: 98, c: 101, v: 50,
}));
const forming: MarketCandle = { t: start + 5 * hour, o: 101, h: 500, l: 99, c: 500, v: 150, forming: true };
const window = [...candles, forming];
const fixture: MarketEma = {
  schemaVersion: 'mia.chart-ema.v1', instrumentId: id, interval: '1h', state: 'AVAILABLE', observedAt: forming.t + 5_000,
  formulaId: 'F02', formulaVersion: '1',
  points: candles.map(({ t }, index) => ({ t, ema20: index === 1 ? null : 102.25, ema50: index < 3 ? null : 104.75, knownAt: t + hour + 500 })),
};

const parse = (raw: unknown) => readMarketEma(raw, id, '1h', window);

describe('market EMA projection', () => {
  it('plots original values, leaves gaps and stops before the forming candle', () => {
    const series = parse(fixture);
    expect(series).toBe(fixture);
    expect(latestClosedEma(series, window)).toEqual(fixture.points.at(-1));
    expect(emaPlot(series, 'ema20')).toEqual({ points: [0, 2, 3, 4].map((i) => ({ t: candles[i].t, value: 102.25 })), gap: true });
    expect(emaPlot(series, 'ema50')).toEqual({ points: [3, 4].map((i) => ({ t: candles[i].t, value: 104.75 })), gap: false });

    const incomplete = parse({ ...fixture, points: fixture.points.slice(0, -1) });
    expect(latestClosedEma(incomplete, window)).toBeNull();
  });

  it('rejects wrong scope/version, nonfinite values, invalid source times and forming EMA', () => {
    const point = fixture.points[0];
    for (const raw of [null, { ...fixture, instrumentId: 'different' }, { ...fixture, interval: '4h' },
      { ...fixture, formulaVersion: '2' }, { ...fixture, points: Array.from({ length: 301 }, () => point) },
      { ...fixture, points: [point, point] }, { ...fixture, points: [{ ...point, ema50: Infinity }] },
      { ...fixture, points: [{ ...point, knownAt: point.t + hour - 1 }] },
      { ...fixture, points: [{ ...point, knownAt: fixture.observedAt + 1 }] },
      { ...fixture, points: [{ ...point, t: forming.t, knownAt: null }] }]) {
      expect(parse(raw)).toBeNull();
    }
    expect(readMarketCandles(window)).toBe(window);
    expect(readMarketCandles([candles[0], { ...candles[0], t: candles[0].t + 1 }])).toBeNull();
    expect(readMarketCandles([forming, candles[0]])).toBeNull();
  });

  it('keeps stale values historical and clears points for unavailable or blocked evidence', () => {
    expect(emaPlot(parse({ ...fixture, state: 'STALE' }), 'ema50').points).toHaveLength(2);
    for (const state of ['UNAVAILABLE', 'INTEGRITY_BLOCKED']) {
      const observation = parse({ ...fixture, state });
      expect(emaPlot(observation, 'ema50').points).toHaveLength(0);
      expect(latestClosedEma(observation, window)).toBeNull();
    }
  });
});

describe('confirmed market pivots', () => {
  const pivot: MarketPivot = { formulaId: 'F17', formulaVersion: '1', kind: 'HIGH', price: 110, t: candles[2].t,
    confirmedAt: forming.t, knownAt: forming.t + 500, inputBars: candles.map(({ t }) => t) };
  const report = { instrument: id, timeframe: '1h', asOf: fixture.observedAt, status: 'VALID', confirmedPivots: [pivot] };

  it('requires the matching current report and all five receipts at the original times', () => {
    expect(readConfirmedPivots(report, fixture, window)).toEqual([pivot]);
    expect(readConfirmedPivots({ ...report, asOf: report.asOf + 1 }, fixture, window)).toEqual([]);
    expect(readConfirmedPivots(report, { ...fixture, state: 'STALE' }, window)).toEqual([]);
    expect(readConfirmedPivots(report, { ...fixture, points: fixture.points.slice(1) }, window)).toEqual([]);
    expect(readConfirmedPivots({ ...report, confirmedPivots: [{ ...pivot, knownAt: pivot.knownAt - 1 }] }, fixture, window)).toEqual([]);
    expect(readConfirmedPivots({ ...report, confirmedPivots: [{ ...pivot, price: 111 }] }, fixture, window)).toEqual([]);
  });
});
