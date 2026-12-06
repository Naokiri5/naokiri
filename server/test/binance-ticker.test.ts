import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { tickers24h } from '../src/providers/binance.js';
import { ingestTickerSnapshot, refreshTickers } from '../src/market/fabric.js';
import { market } from '../src/market/store.js';
import type { Instrument } from '../src/market/types.js';

const AT = 1_800_000_000_000;
const instrument: Instrument = {
  id: 'crypto:binance:BTCUSDT', symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT',
  market: 'crypto', venue: 'binance', tickSize: 0.01, stepSize: 0.001, minQty: 0.001, minNotional: 5,
};
const wire = {
  symbol: instrument.symbol, lastPrice: '100.00', bidPrice: '99.9', askPrice: '100.1',
  highPrice: '110', lowPrice: '90.0', openPrice: 95, priceChangePercent: '-0.25',
  quoteVolume: '0.00', volume: 0, count: '0', closeTime: AT,
};

describe('Binance ticker wire validation through the real provider adapter', () => {
  const fetchTicker = vi.fn<typeof fetch>();
  let offline: boolean;
  beforeEach(() => {
    offline = config.offline;
    config.offline = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(AT);
    fetchTicker.mockReset();
    vi.stubGlobal('fetch', fetchTicker);
    market.reset();
    market.instruments.set(instrument.id, instrument);
  });
  afterEach(() => {
    config.offline = offline;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    market.reset();
  });

  it('accepts valid finite decimal strings and numbers, including actual zero statistics', async () => {
    fetchTicker.mockResolvedValueOnce(Response.json([wire]));
    const [row] = await tickers24h();
    expect(row).toEqual({
      symbol: instrument.symbol, lastPrice: 100, bidPrice: 99.9, askPrice: 100.1,
      highPrice: 110, lowPrice: 90, openPrice: 95, priceChangePercent: -0.25,
      quoteVolume: 0, volume: 0, count: 0, closeTime: AT,
    });
    expect(ingestTickerSnapshot([row], AT).accepted).toBe(1);
    expect(fetchTicker.mock.calls[0][0]).toBe('https://data-api.binance.vision/api/v3/ticker/24hr');
  });

  it('never coerces invalid wire values into a valid zero or substitutes malformed integer text', async () => {
    const badStats = [null, false, true, '', '   ', [], {}, '0x10', 'Infinity', 'NaN'];
    const cases: Array<{ field: 'volume' | 'quoteVolume' | 'priceChangePercent' | 'count' | 'closeTime' | 'lastPrice'; value: unknown }> = [];
    for (const field of ['volume', 'quoteVolume', 'priceChangePercent', 'count', 'closeTime'] as const) {
      for (const value of badStats) cases.push({ field, value });
    }
    cases.push({ field: 'count', value: '1.00000000000000001' }, { field: 'count', value: 1.5 },
      { field: 'count', value: '9007199254740992' }, { field: 'closeTime', value: '9007199254740992' },
      { field: 'closeTime', value: '1800000000000.0001' }, { field: 'lastPrice', value: '1e309' });
    fetchTicker.mockResolvedValueOnce(Response.json(cases.map(({ field, value }) => ({ ...wire, [field]: value }))));
    const rows = await tickers24h();
    expect(rows).toHaveLength(cases.length);
    cases.forEach(({ field }, index) => expect(Number.isNaN(rows[index][field])).toBe(true));
    const result = ingestTickerSnapshot(rows, AT);
    expect(result).toMatchObject({ accepted: 0, rejected: cases.length });
    expect(market.tickers.size).toBe(0);
  });

  it('rejects missing fields, null rows and non-string symbols without losing a valid companion row', async () => {
    const { count: _missing, ...missingCount } = wire;
    fetchTicker.mockResolvedValueOnce(Response.json([null, [], { ...wire, symbol: 12 }, missingCount, wire]));
    const rows = await tickers24h();
    expect(rows).toHaveLength(5);
    expect(Number.isNaN(rows[3].count)).toBe(true);
    expect(ingestTickerSnapshot(rows, AT)).toMatchObject({ accepted: 1, rejected: 4 });
  });

  it('fails closed on a non-array envelope without mutating market state', async () => {
    fetchTicker.mockResolvedValueOnce(Response.json({ symbol: instrument.symbol }));
    await expect(refreshTickers()).rejects.toThrow('invalid ticker response envelope');
    expect(market.tickers.size).toBe(0);
    expect(market.tickersFetchedAt).toBe(0);
  });

  it('cannot replace or falsely refresh a prior valid quote using a malformed newer wire event', async () => {
    fetchTicker.mockResolvedValueOnce(Response.json([wire]));
    await refreshTickers();
    const prior = structuredClone(market.tickers.get(instrument.id));
    vi.setSystemTime(AT + 1_000);
    fetchTicker.mockResolvedValueOnce(Response.json([{ ...wire, volume: null, closeTime: AT + 1_000 }]));
    await expect(refreshTickers()).rejects.toThrow(/no fresh validated tracked quotes/);
    expect(market.tickers.get(instrument.id)).toEqual(prior);
    expect(market.tickersFetchedAt).toBe(AT);
  });
});
