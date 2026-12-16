import { describe, expect, it, vi } from 'vitest';
import { backtest } from '../src/lab/backtest.js';
import { fetchHistory, listBacktests, strategyStats } from '../src/lab/lab.js';
import { newExitState, stepExit } from '../src/lab/exits.js';
import { closeDb, J, run } from '../src/db/db.js';
import { simulateTwin } from '../src/ditas/twin.js';
import { STRATEGIES, type StrategyDef } from '../src/lab/strategies.js';
import type { Candle } from '../src/market/types.js';
import * as providerHttp from '../src/providers/http.js';
import { freshDb, seedBacktestFixture } from './helpers.js';

const HOUR = 3_600_000;
const candles = (n = 500): Candle[] => Array.from({ length: n }, (_, i) => ({
  t: i * HOUR, o: 100, h: 101, l: 99, c: 100, v: 1000, closeTime: (i + 1) * HOUR - 1,
}));
const providerRow = (bar: Candle): unknown[] =>
  [bar.t, String(bar.o), String(bar.h), String(bar.l), String(bar.c), String(bar.v), bar.closeTime, '0', 0, '0.0'];
const fixtureStrategy: StrategyDef = {
  id: 'integrity-fixture', name: 'Synthetic integrity fixture', version: 'test-only', interval: '1h',
  suitableRegimes: ['TREND_UP', 'TREND_DOWN', 'RANGE', 'HIGH_VOLATILITY', 'COMPRESSION', 'UNKNOWN'],
  description: 'Deterministic correctness fixture, not a market strategy or performance claim.',
  generate: () => ({ direction: 'long', entryRef: 100, stop: 50, targets: [], maxHoldBars: 1,
    trailAfterR: null, trigger: 'synthetic fixture', invalidation: 'synthetic fixture', reasons: [] }),
};

describe('backtest evidence integrity', () => {
  it('excludes a bar that was still forming when the history request started', async () => {
    const history = candles(2);
    const cutoff = history[1].closeTime! - 1;
    const now = vi.spyOn(Date, 'now').mockReturnValue(cutoff);
    const fetchProvider = vi.spyOn(providerHttp, 'fetchProvider').mockImplementation(async () => {
      now.mockReturnValue(cutoff + 2);
      return history.map(providerRow);
    });
    try {
      expect((await fetchHistory('BTCUSDT', '1h', 2)).map((bar) => bar.t)).toEqual([history[0].t]);
      expect(fetchProvider.mock.calls[0][1]).toContain(`&endTime=${history[1].t - 1}`);
    } finally {
      fetchProvider.mockRestore();
      now.mockRestore();
    }
  });

  it.each([
    { field: 'null base volume', index: 5, value: null },
    { field: 'blank quote volume', index: 7, value: '' },
    { field: 'boolean trade count', index: 8, value: false },
    { field: 'missing taker buy volume', index: 9, value: undefined },
    { field: 'string open timestamp', index: 0, value: '0' },
  ])('rejects $field before publishing historical candles', async ({ index, value }) => {
    const row = providerRow(candles(1)[0]);
    if (value === undefined) row.splice(index, 1); else row[index] = value;
    const fetchProvider = vi.spyOn(providerHttp, 'fetchProvider').mockResolvedValue([row]);
    try {
      await expect(fetchHistory('BTCUSDT', '1h', 1, HOUR)).rejects.toThrow(/invalid backtest history/i);
    } finally { fetchProvider.mockRestore(); }
  });

  it('distinguishes a malformed history response from an empty provider page', async () => {
    const fetchProvider = vi.spyOn(providerHttp, 'fetchProvider')
      .mockResolvedValueOnce({}).mockResolvedValueOnce([]);
    try {
      await expect(fetchHistory('BTCUSDT', '1h', 1, HOUR)).rejects.toThrow(/invalid historical kline response/i);
      await expect(fetchHistory('BTCUSDT', '1h', 1, HOUR)).resolves.toEqual([]);
    } finally { fetchProvider.mockRestore(); }
  });

  it('preserves observed zeros while requesting older pages with the frozen cutoff and prior open time', async () => {
    const history = candles(1001);
    history[0].v = 0;
    const cutoff = history.length * HOUR + 23;
    const fetchProvider = vi.spyOn(providerHttp, 'fetchProvider')
      .mockResolvedValueOnce(history.slice(1).map(providerRow)).mockResolvedValueOnce([providerRow(history[0])]);
    try {
      const result = await fetchHistory('BTCUSDT', '1h', history.length, cutoff);
      expect(result.map(({ t }) => t)).toEqual(history.map(({ t }) => t));
      expect(result[0]).toMatchObject({ v: 0, qv: 0, n: 0, tbv: 0 });
      expect(fetchProvider.mock.calls.map(([, url]) => {
        const request = new URL(url);
        return { host: request.hostname, path: request.pathname, query: Object.fromEntries(request.searchParams) };
      })).toEqual([
        { host: 'data-api.binance.vision', path: '/api/v3/klines',
          query: { symbol: 'BTCUSDT', interval: '1h', limit: '1000', endTime: String(history.length * HOUR - 1) } },
        { host: 'data-api.binance.vision', path: '/api/v3/klines',
          query: { symbol: 'BTCUSDT', interval: '1h', limit: '1', endTime: String(history[1].t - 1) } },
      ]);
    } finally { fetchProvider.mockRestore(); }
  });

  it('rejects an overlapping page instead of presenting a discontinuous history', async () => {
    const history = candles(1001);
    const fetchProvider = vi.spyOn(providerHttp, 'fetchProvider')
      .mockResolvedValueOnce(history.slice(1).map(providerRow)).mockResolvedValueOnce([providerRow(history[1])]);
    try {
      await expect(fetchHistory('BTCUSDT', '1h', history.length, history.length * HOUR))
        .rejects.toThrow(/duplicate, unordered or missing candles/);
    } finally { fetchProvider.mockRestore(); }
  });

  it.each(['gap', 'duplicate', 'unordered', 'nan', 'invalid-range', 'negative-volume', 'early-close', 'late-close', 'forming'])('rejects %s history before evaluating a strategy', fault => {
    const history = candles(); let evaluated = false;
    if (fault === 'gap') history.splice(220, 1);
    if (fault === 'duplicate') history[220].t = history[219].t;
    if (fault === 'unordered') [history[220], history[221]] = [history[221], history[220]];
    if (fault === 'nan') history[220].c = NaN;
    if (fault === 'invalid-range') history[220].l = 102;
    if (fault === 'negative-volume') history[220].v = -1;
    if (fault === 'early-close') history[220].closeTime = history[220].t;
    if (fault === 'late-close') history[220].closeTime = history[221].t + 1;
    if (fault === 'forming') history[220].closeTime = history.at(-1)!.t + 2 * HOUR;
    expect(() => backtest({ ...fixtureStrategy, generate: f => { evaluated = true; return fixtureStrategy.generate(f); } }, 'fixture', history)).toThrow(/invalid backtest history/);
    expect(evaluated).toBe(false);
  });

  it('charges spread/slippage and both fees on a flat-price TIME exit', () => {
    const result = backtest(fixtureStrategy, 'fixture', candles(), { feeRate: 0.001, slippageBps: 3, spreadBps: 2 });
    const trade = result.trades[0];
    expect(trade).toBeDefined();
    expect(trade.reason).toBe('TIME');
    // 4 bps per side: buy 100.04, sell 99.96, fees 0.10004 + 0.09996 = 0.2.
    expect(trade.entry).toBeCloseTo(100.04, 10);
    expect(trade.exit).toBeCloseTo(99.96, 10);
    expect(trade.r).toBeCloseTo(-0.28 / 50.04, 10);
  });

  it('uses the observed gap open for a stop on the entry bar', () => {
    const strategy = {
      ...fixtureStrategy,
      generate: (features: Parameters<StrategyDef['generate']>[0]) => ({ ...fixtureStrategy.generate(features)!, stop: 100.02 }),
    };
    const trade = backtest(strategy, 'fixture', candles()).trades[0];
    expect(trade.exitT).toBe(trade.entryT);
    expect(trade.reason).toBe('STOP');
    expect(trade.entry).toBeCloseTo(100.04, 10);
    expect(trade.exit).toBeCloseTo(99.96, 10);
  });

  it('does not change completed-prefix outcomes when hidden future prices change', () => {
    const original = candles(); const changedFuture = structuredClone(original);
    for (const c of changedFuture.slice(300)) Object.assign(c, { o: 150, h: 151, l: 149, c: 150 });
    const first = backtest(fixtureStrategy, 'fixture', original);
    const altered = backtest(fixtureStrategy, 'fixture', changedFuture);
    const completedPrefix = first.trades.filter(t => t.exitT < 300 * HOUR);
    expect(completedPrefix.length).toBeGreaterThan(0);
    expect(altered.trades.filter(t => t.exitT < 300 * HOUR)).toEqual(completedPrefix);
  });

  it('allows full in-sample research and warns about excluded open-position PnL', () => {
    const neverClosed = { ...fixtureStrategy, generate: (f: Parameters<StrategyDef['generate']>[0]) => ({ ...fixtureStrategy.generate(f)!, maxHoldBars: 1000 }) };
    const result = backtest(neverClosed, 'fixture', candles(), undefined, 1);
    expect(result.trades).toEqual([]);
    expect(result.splitAt).toBe(Infinity);
    expect(result.warnings.join(' ')).toContain('open position');
    expect(result.warnings.join(' ')).toContain('exclude');
  });

  it('keeps legacy results readable and excludes them from current-model aggregates', () => {
    freshDb(false); // no baseline evidence: this test counts only the backtests it stores
    try {
      const definition = STRATEGIES[0];
      seedBacktestFixture(definition.id, { qualifying: false, legacy: true });
      expect(strategyStats(definition.id)?.trades).toBe(1);
      expect(listBacktests()[0].warnings).toContain('This backtest used the earlier fill model. Rerun it to include the current cost and gap handling.');

      const current = backtest({ ...fixtureStrategy, id: definition.id, version: definition.version }, 'crypto:fixture:CURRENT', candles());
      run('INSERT INTO backtests(id,strategy_id,created_at,instrument,interval,result) VALUES (?,?,?,?,?,?)',
        'current-fixture', definition.id, Date.now(), current.instrument, current.interval, J(current));
      expect(current.outOfSample.trades).toBeGreaterThan(0);
      expect(strategyStats(definition.id)).toMatchObject({ trades: current.outOfSample.trades, instruments: 1 });
      expect(listBacktests()).toHaveLength(2);
    } finally {
      closeDb();
    }
  });
});

describe('TIME exit execution cost', () => {
  it('leaves TARGET and TIME prices raw for the caller execution-cost layer', () => {
    const state = newExitState(100, 50, 2, [{ r: 0.1, fraction: 0.5 }], null, 1);
    const fills = stepExit(state, { o: 100, h: 106, l: 99, c: 102 }, 0.01);
    expect(fills).toEqual([
      { reason: 'TARGET', price: 105, qty: 1 },
      { reason: 'TIME', price: 102, qty: 1 },
    ]);
    expect(state.qtyLeft).toBe(0);
  });

  it('retains the zero-slip contract used by the paper OMS', () => {
    const state = newExitState(100, 50, 1, [], null, 1);
    expect(stepExit(state, { o: 100, h: 101, l: 99, c: 100 }, 0)[0]).toEqual({ reason: 'TIME', price: 100, qty: 1 });
  });

  it('preserves exactly one TIME slippage charge in the existing Decision Twin caller', () => {
    const signal = { ...fixtureStrategy.generate({} as Parameters<StrategyDef['generate']>[0])!, targets: [{ r: 10, fraction: 1 }] };
    const result = simulateTwin({ instrumentId: 'fixture', decisionAt: 0, timeframe: '1h', signal }, candles(3), {
      feeRate: 0.001, slippageBps: 3, spreadBps: 2, notional: 1000, maxParticipationRate: 1,
      availableNotional: 1000, liquidityObservedAt: 0,
    }).shadow;
    expect(result.state).toBe('CLOSED');
    expect(result.fills[1].reason).toBe('TIME');
    expect(result.fills[1].price).toBeCloseTo(99.96, 10);
    expect(result.netPnL).toBeCloseTo((1000 / 100.04) * (99.96 - 100.04) - 1 - (1000 / 100.04) * 99.96 * 0.001, 10);
  });
});
