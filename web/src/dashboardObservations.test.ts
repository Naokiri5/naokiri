import { describe, expect, it } from 'vitest';
import { observationCount, readControlObservation, readDecisionFreshness, readDitasPaperPerformance, readPaperAccountObservation } from './dashboardObservations';

describe('dashboard account observations', () => {
  const settled = { account: 'paper-bot', cash: 120, deposits: 0, openCount: 0, marksMissing: [], unrealizedPnl: 0, equity: 120 };

  it('preserves observed zero and requires the PAPER account', () => {
    expect(readPaperAccountObservation(settled)).toMatchObject({ openCount: 0, deposits: 0, marksMissing: 0, unrealizedPnl: 0, equity: 120 });
    expect(readPaperAccountObservation({ ...settled, account: 'another-account' })).toBeNull();
    expect(readPaperAccountObservation(undefined)).toBeNull();
  });

  it.each([undefined, null, 'unknown', ['BTCUSDT', 'BTCUSDT'], [123], ['BTCUSDT', 'ETHUSDT']].map(value => ({ value })))(
    'withholds marked balances when the marks field is $value', ({ value: marksMissing }) => {
      expect(readPaperAccountObservation({ ...settled, openCount: 1, marksMissing, deposits: Infinity })).toMatchObject({
        cash: 120, openCount: 1, marksMissing: null, unrealizedPnl: null, equity: null, deposits: null,
      });
    });

  it('reports missing instrument marks without presenting estimates as executable valuations', () => {
    expect(readPaperAccountObservation({ ...settled, openCount: 2, marksMissing: ['crypto:binance:BTCUSDT'] })).toMatchObject({
      openCount: 2, cash: 120, marksMissing: 1, equity: null, unrealizedPnl: null,
    });
  });
});

describe('dashboard decision and control observations', () => {
  it('keeps captured zero, but downgrades contradictory OK and malformed ages', () => {
    expect(readDecisionFreshness({ status: 'OK', quoteAgeMs: 0, candleAgeMs: 1000, bookAgeMs: 250 }))
      .toEqual({ status: 'OK', quoteAgeMs: 0, bookAgeMs: 250 });
    expect(readDecisionFreshness({ status: 'OK', quoteAgeMs: 0, candleAgeMs: 1000, bookAgeMs: Infinity }))
      .toEqual({ status: null, quoteAgeMs: 0, bookAgeMs: null });
    expect(readDecisionFreshness({ status: 'FAIL', quoteAgeMs: -5, bookAgeMs: null }))
      .toEqual({ status: 'FAIL', quoteAgeMs: null, bookAgeMs: null });
    expect(readDecisionFreshness(undefined)).toEqual({ status: null, quoteAgeMs: null, bookAgeMs: null });
  });

  it('requires observed mode and control flags and preserves only explicit zero counts', () => {
    expect(readControlObservation({ mode: 'PAPER', emergency: false, pausedNewOrders: true }))
      .toEqual({ mode: 'PAPER', emergency: false, pausedNewOrders: true });
    expect(readControlObservation({ mode: 'PAPER' })).toBeNull();
    expect(readControlObservation({ mode: 'PAPER', emergency: 'false', pausedNewOrders: false })).toBeNull();
    expect(readControlObservation({ mode: 'BOUNDED_LIVE', emergency: false, pausedNewOrders: false })).toBeNull();
    expect([0, 2, undefined, null, -1, 0.5, '0', Infinity].map(observationCount))
      .toEqual([0, 2, null, null, null, null, null, null]);
  });
});

it('admits actual DITAS performance only with PAPER identity and complete finite metrics', () => {
  const actual = { label: 'PAPER', orders: 0, fills: 0, closedPositions: 0, realizedPnl: 0, fees: 0 };
  expect(readDitasPaperPerformance(actual)).toEqual({ orders: 0, fills: 0, closedPositions: 0, realizedPnl: 0, fees: 0 });
  expect(readDitasPaperPerformance({ ...actual, closedPositions: 1, realizedPnl: -10 })).toMatchObject({ closedPositions: 1, realizedPnl: -10 });
  for (const malformed of [null, { ...actual, label: undefined }, { ...actual, label: 'TESTNET' }, { ...actual, orders: [] },
    { ...actual, fills: -1 }, { ...actual, closedPositions: 0.5 }, { ...actual, realizedPnl: '0' }, { ...actual, fees: Infinity }]) {
    expect(readDitasPaperPerformance(malformed)).toBeNull();
  }
});
