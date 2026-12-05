import { expect, it, vi } from 'vitest';
import { market } from '../src/market/store.js';
import { seedInstrument } from './helpers.js';
import { PAPER_BOOK_INSTRUMENT, PAPER_BOOK_SYMBOL, verifyPaperBookRoundTrip } from './paperBookFixtures.js';

it('rehearses the same fenced PAPER round trip offline against a mocked public depth response', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 0, 1, 1, 1));
  const transport = vi.fn(async (input: string | URL, request: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe('https://data-api.binance.vision');
    expect(url.pathname).toBe('/api/v3/depth');
    expect(url.searchParams.get('symbol')).toBe(PAPER_BOOK_SYMBOL);
    expect(request.method ?? 'GET').toBe('GET');
    const headers = new Headers(request.headers);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('x-mbx-apikey')).toBe(false);
    const book = market.deep.get(PAPER_BOOK_INSTRUMENT)?.book;
    if (!book) throw new Error('Expected synthetic depth for the mock response');
    return Response.json({ lastUpdateId: 42, bids: book.bids.map(level => level.map(String)), asks: book.asks.map(level => level.map(String)) });
  });
  vi.stubGlobal('fetch', transport);
  try {
    await verifyPaperBookRoundTrip(() => { seedInstrument(PAPER_BOOK_SYMBOL); });
    expect(transport).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
