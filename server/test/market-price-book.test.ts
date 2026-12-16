import { afterEach, describe, expect, it } from 'vitest';
import { market, type TickerState } from '../src/market/store.js';
import type { Instrument } from '../src/market/types.js';

const ID = 'crypto:binance:BTCUSDT';
const inst = { id: ID, symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', market: 'crypto', venue: 'binance' } as Instrument;
const ticker = (receivedAt: number): TickerState => ({
  instrumentId: ID, symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', last: 100, bid: 99.9, ask: 100.1, changePct: 0,
  quoteVolume: 1e6, high: 101, low: 99, open: 100, trades: 10, providerTs: receivedAt, receivedAt, source: 'binance',
});
const setBook = (bids: [number, number][], asks: [number, number][], ts: number) => {
  market.deepState(inst).book = { bids, asks, ts } as NonNullable<ReturnType<typeof market.deepState>['book']>;
};

describe('market.price() never turns an invalid top of book into a price', () => {
  afterEach(() => market.reset());

  it('uses a valid, newer book midpoint', () => {
    market.tickers.set(ID, ticker(1_000));
    setBook([[100, 1]], [[102, 1]], 2_000);
    expect(market.price(ID)).toEqual({ price: 101, bid: 100, ask: 102, ts: 2_000 });
  });

  it('ignores a crossed book and falls back to the ticker', () => {
    market.tickers.set(ID, ticker(1_000));
    setBook([[105, 1]], [[95, 1]], 2_000);
    expect(market.price(ID)).toEqual({ price: 100, bid: 99.9, ask: 100.1, ts: 1_000 });
  });

  it('ignores a locked (bid == ask), zero or non-finite top of book', () => {
    market.tickers.set(ID, ticker(1_000));
    for (const [bid, ask] of [[100, 100], [0, 100], [Number.NaN, 100], [100, Number.POSITIVE_INFINITY]] as const) {
      setBook([[bid, 1]], [[ask, 1]], 2_000);
      expect(market.price(ID)?.ts).toBe(1_000);
    }
  });

  it('returns null for an invalid book when there is no ticker (fails closed, no invented price)', () => {
    setBook([[105, 1]], [[95, 1]], 2_000);
    expect(market.price(ID)).toBeNull();
  });
});
