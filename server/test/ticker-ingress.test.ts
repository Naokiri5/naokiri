import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as binance from '../src/providers/binance.js';
import { bus } from '../src/core/bus.js';
import { ingestTickerSnapshot, refreshTickers } from '../src/market/fabric.js';
import { assessQuality, QUALITY_LIMITS, validateTicker24 } from '../src/market/quality.js';
import { market } from '../src/market/store.js';
import type { Instrument } from '../src/market/types.js';

vi.mock('../src/providers/binance.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/providers/binance.js')>();
  return { ...original, tickers24h: vi.fn() };
});

const AT = 1_800_000_000_000;
const instrument: Instrument = {
  id: 'crypto:binance:BTCUSDT', symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT',
  market: 'crypto', venue: 'binance', tickSize: 0.01, stepSize: 0.001, minQty: 0.001, minNotional: 5,
};
const eth: Instrument = { ...instrument, id: 'crypto:binance:ETHUSDT', symbol: 'ETHUSDT', base: 'ETH' };
const tick = (changes: Partial<binance.Ticker24> = {}): binance.Ticker24 => ({
  symbol: 'BTCUSDT', lastPrice: 100, bidPrice: 99.9, askPrice: 100.1,
  highPrice: 110, lowPrice: 90, openPrice: 95, priceChangePercent: 5,
  quoteVolume: 1_000_000, volume: 10_000, count: 100, closeTime: AT, ...changes,
});
const report = (changes: Record<string, number> = {}) => ({
  accepted: 0, rejected: 0, outOfOrder: 0, unknown: 0, duplicates: 0, conflicts: 0, ...changes,
});

describe('canonical Binance ticker ingress (recovery of PR #114)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(AT);
    market.reset();
    market.instruments.set(instrument.id, instrument);
    market.instruments.set(eth.id, eth);
    vi.mocked(binance.tickers24h).mockReset();
  });
  afterEach(() => {
    market.reset();
    vi.useRealTimers();
  });

  it('accepts a valid normalized quote and keeps the exact source and receipt timestamps', () => {
    expect(validateTicker24(tick(), instrument, AT + 10)).toBeNull();
    expect(ingestTickerSnapshot([tick()], AT + 10)).toEqual(report({ accepted: 1 }));
    expect(market.tickers.get(instrument.id)).toMatchObject({
      last: 100, bid: 99.9, ask: 100.1, providerTs: AT, receivedAt: AT + 10, source: 'binance',
    });
  });

  it('preserves the current quality gate clock-skew and freshness bounds', () => {
    expect(validateTicker24(tick({ closeTime: AT + QUALITY_LIMITS.clockSkewMs }), instrument, AT)).toBeNull();
    expect(validateTicker24(tick({ closeTime: AT - QUALITY_LIMITS.maxQuoteAgeMs }), instrument, AT)).toBeNull();
    expect(validateTicker24(tick({ closeTime: AT + QUALITY_LIMITS.clockSkewMs + 1 }), instrument, AT)).toBe('FUTURE_SOURCE_TIME');
    expect(validateTicker24(tick({ closeTime: AT - QUALITY_LIMITS.maxQuoteAgeMs - 1 }), instrument, AT)).toBe('STALE_SOURCE_EVENT');
  });

  it.each([
    ['NaN price', { lastPrice: NaN }],
    ['nonpositive bid', { bidPrice: 0 }],
    ['crossed spread', { bidPrice: 101 }],
    ['inverted day high/low', { highPrice: 80 }],
    ['last outside range', { lastPrice: 150 }],
    ['open outside range', { openPrice: 85 }],
    ['negative quote volume', { quoteVolume: -1 }],
    ['nonfinite volume', { volume: Infinity }],
    ['nonfinite price change', { priceChangePercent: Infinity }],
    ['fractional trade count', { count: 1.25 }],
    ['future source timestamp', { closeTime: AT + 10_000 }],
    ['stale source timestamp', { closeTime: AT - 120_000 }],
    ['missing exchange timestamp', { closeTime: 0 }],
    ['invalid exchange timestamp', { closeTime: NaN }],
    ['fractional exchange timestamp', { closeTime: AT + 0.5 }],
  ] as Array<[string, Partial<binance.Ticker24>]>)('rejects %s without overwriting the valid row', (_name, changes) => {
    ingestTickerSnapshot([tick()], AT);
    const prior = structuredClone(market.tickers.get(instrument.id));
    expect(ingestTickerSnapshot([tick(changes)], AT + 1_000)).toEqual(report({ rejected: 1 }));
    expect(market.tickers.get(instrument.id)).toEqual(prior);
  });

  it('rejects receipt clocks and mismatched instrument identity', () => {
    expect(validateTicker24(tick(), { ...instrument, venue: 'other' }, AT)).toBe('INSTRUMENT_MISMATCH');
    expect(validateTicker24(tick({ symbol: 'ETHUSDT' }), instrument, AT)).toBe('INSTRUMENT_MISMATCH');
    for (const invalid of [0, -1, NaN, Infinity, AT + 0.5]) {
      expect(ingestTickerSnapshot([tick()], invalid)).toEqual(report({ rejected: 1 }));
    }
    expect(market.tickers.size).toBe(0);
  });

  it('distinguishes unknown symbols from malformed rows and retains valid known observations', () => {
    const rows = [tick({ symbol: 'OTHERUSDT' }), null as unknown as binance.Ticker24, tick()];
    expect(ingestTickerSnapshot(rows, AT)).toEqual(report({ accepted: 1, rejected: 1, unknown: 1 }));
  });

  it('rejects older events and receipt-clock regressions without mutating quote freshness', () => {
    ingestTickerSnapshot([tick()], AT + 10);
    const prior = structuredClone(market.tickers.get(instrument.id));
    expect(ingestTickerSnapshot([tick({ closeTime: AT - 1 })], AT + 20)).toEqual(report({ outOfOrder: 1 }));
    expect(ingestTickerSnapshot([tick({ closeTime: AT + 1 })], AT + 9)).toEqual(report({ outOfOrder: 1 }));
    expect(market.tickers.get(instrument.id)).toEqual(prior);
  });

  it('does not freshen duplicate normalized observations', () => {
    ingestTickerSnapshot([tick()], AT);
    expect(ingestTickerSnapshot([tick()], AT + 1_000)).toEqual(report({ duplicates: 1 }));
    expect(market.tickers.get(instrument.id)?.receivedAt).toBe(AT);
  });

  it('quarantines a contradictory source timestamp until a strictly newer observation', () => {
    ingestTickerSnapshot([tick()], AT);
    expect(ingestTickerSnapshot([tick({ lastPrice: 101 })], AT + 1)).toEqual(report({ conflicts: 1 }));
    expect(market.tickers.has(instrument.id)).toBe(false);
    expect(assessQuality(instrument.id, '1h', AT + 1).issues).toContain('no quote');
    expect(market.price(instrument.id)).toBeNull();
    expect(ingestTickerSnapshot([tick()], AT + 2)).toEqual(report({ conflicts: 1 }));
    expect(ingestTickerSnapshot([tick({ closeTime: AT - 1 })], AT + 3)).toEqual(report({ outOfOrder: 1 }));
    expect(market.tickers.has(instrument.id)).toBe(false);
    expect(ingestTickerSnapshot([tick({ closeTime: AT + 4 })], AT + 4)).toEqual(report({ accepted: 1 }));
    expect(market.tickers.get(instrument.id)?.providerTs).toBe(AT + 4);
    expect(market.tickerConflicts.has(instrument.id)).toBe(false);
  });

  it('does not count a transient observation invalidated by a conflict within the same batch', () => {
    expect(ingestTickerSnapshot([tick(), tick({ askPrice: 100.2 })], AT)).toEqual(report({ conflicts: 1 }));
    expect(market.tickers.has(instrument.id)).toBe(false);
    expect(ingestTickerSnapshot([tick()], AT + 1)).toEqual(report({ conflicts: 1 }));
  });

  it('keeps validated book pricing available for protection without making the conflicting ticker usable for entry', () => {
    market.deepState(instrument).book = { bids: [[99, 10]], asks: [[101, 10]], ts: AT + 1 };
    ingestTickerSnapshot([tick()], AT);
    ingestTickerSnapshot([tick({ lastPrice: 101 })], AT + 1);
    expect(market.price(instrument.id)).toEqual({ price: 100, bid: 99, ask: 101, ts: AT + 1 });
    expect(assessQuality(instrument.id, '1h', AT + 1)).toMatchObject({ status: 'FAIL', sources: [] });
  });

  it('counts distinct newly accepted instruments rather than rows', () => {
    expect(ingestTickerSnapshot([tick(), tick(), tick({ closeTime: AT + 1 }), tick({ symbol: 'ETHUSDT' })], AT + 1))
      .toEqual(report({ accepted: 2, duplicates: 1 }));
    expect(market.tickers.get(instrument.id)?.providerTs).toBe(AT + 1);
  });

  it('advances refresh freshness only for new data; emits bounded health failure for no accepted rows', async () => {
    vi.mocked(binance.tickers24h).mockResolvedValue([tick()]);
    await refreshTickers();
    expect(market.tickersFetchedAt).toBe(AT);
    expect(market.universe).toContain(instrument.id);
    vi.setSystemTime(AT + 1_000);
    const reports: unknown[] = [];
    const listener = (payload: unknown) => reports.push(payload);
    bus.on('health', listener);
    try {
      await expect(refreshTickers()).rejects.toThrow(/no fresh validated tracked quotes/);
      vi.mocked(binance.tickers24h).mockResolvedValue([tick({ lastPrice: NaN, closeTime: AT + 1_000 })]);
      await expect(refreshTickers()).rejects.toThrow(/no fresh validated tracked quotes/);
      vi.mocked(binance.tickers24h).mockResolvedValue([tick({ lastPrice: 101 })]);
      await expect(refreshTickers()).rejects.toThrow(/no fresh validated tracked quotes/);
    } finally { bus.off('health', listener); }
    expect(market.tickersFetchedAt).toBe(AT);
    expect(market.tickers.has(instrument.id)).toBe(false);
    expect(market.universe).toContain(instrument.id); // failed refresh does not rebuild the protection universe
    for (const kind of ['duplicates', 'rejected', 'conflicts']) {
      expect(reports).toContainEqual(expect.objectContaining({ type: 'market-ticker-ingress', status: 'FAIL', accepted: 0, [kind]: 1 }));
    }
  });

  it('allows good mixed-batch refresh without hiding rejection and conflict counts', async () => {
    const reports: unknown[] = [];
    const listener = (payload: unknown) => reports.push(payload);
    bus.on('health', listener);
    try {
      vi.mocked(binance.tickers24h).mockResolvedValue([tick(), tick({ askPrice: 100.2 }), tick({ lastPrice: NaN }), tick({ symbol: 'ETHUSDT' })]);
      await expect(refreshTickers()).resolves.toBeUndefined();
    } finally { bus.off('health', listener); }
    expect(market.tickers.has(instrument.id)).toBe(false);
    expect(market.tickers.get(eth.id)?.receivedAt).toBe(AT);
    expect(market.tickersFetchedAt).toBe(AT);
    expect(reports).toContainEqual(expect.objectContaining({ type: 'market-ticker-ingress', status: 'WARN', accepted: 1, rejected: 1, conflicts: 1 }));
  });

  it('refuses a globally regressed refresh clock even when a new symbol has no prior ticker', async () => {
    vi.mocked(binance.tickers24h).mockResolvedValue([tick()]);
    await refreshTickers();
    vi.setSystemTime(AT - 10);
    vi.mocked(binance.tickers24h).mockResolvedValue([tick({ symbol: 'ETHUSDT', closeTime: AT - 10 })]);
    await expect(refreshTickers()).rejects.toThrow(/no fresh validated tracked quotes/);
    expect(market.tickers.has(eth.id)).toBe(false);
    expect(market.tickersFetchedAt).toBe(AT);
  });

  it('clears quote freshness and conflicting timestamps when the market store is reset', async () => {
    vi.mocked(binance.tickers24h).mockResolvedValue([tick()]);
    await refreshTickers();
    ingestTickerSnapshot([tick({ lastPrice: 101 })], AT + 1);
    expect(market.tickerConflicts.get(instrument.id)).toBe(AT);
    market.reset();
    expect(market.tickersFetchedAt).toBe(0);
    expect(market.tickerConflicts.size).toBe(0);
    market.instruments.set(instrument.id, instrument);
    expect(ingestTickerSnapshot([tick({ closeTime: AT - 10 })], AT - 10)).toEqual(report({ accepted: 1 }));
  });
});
