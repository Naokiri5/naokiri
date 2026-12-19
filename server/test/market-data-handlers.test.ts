import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMarketCache, handleMarketCandles, handleMarketDex, MARKET_CACHE_TTL_MS, MARKET_DEX_MAX_PAIRS } from '../src/research/marketData.js';
import type { DexPair } from '../src/providers/dexscreener.js';

const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
const env = { VERCEL_ENV: 'production' };
const owner = async () => 'authenticated' as const;
const get = (path: string) => new Request(`https://www.miaai.trade${path}`);
const candle = (i: number) => ({ t: NOW - (10 - i) * 3_600_000, o: 10, h: 12, l: 9, c: 11, v: 5 });

const pair = (over: Partial<DexPair>): DexPair => ({
  chainId: 'solana', dexId: 'pumpfun', pairAddress: 'P', url: 'https://dexscreener.com/solana/p', baseSymbol: 'AAA', baseName: 'Aaa', baseAddress: 'B',
  quoteSymbol: 'SOL', priceUsd: 1, liquidityUsd: 100, fdv: null, marketCap: null, volume24h: 10, volume1h: null, buys24h: 1, sells24h: 2,
  buys1h: null, sells1h: null, change1h: 0, change24h: 1, pairCreatedAt: null, hasSocials: false, hasWebsite: false, ...over,
});

beforeEach(() => clearMarketCache());

describe('market candles', () => {
  const run = (path: string, deps: object = {}) => handleMarketCandles(get(path), { env, now: () => NOW, checkOwner: owner, ...deps });

  it('refuses without an owner session and never calls upstream', async () => {
    const fetchCandles = vi.fn();
    for (const check of ['unauthenticated', 'unavailable', 'rate_limited'] as const) {
      const res = await run('/api/market/candles?symbol=BTCUSDT', { checkOwner: async () => check, fetchCandles });
      expect([401, 503, 429]).toContain(res.status);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    const unauth = await run('/api/market/candles?symbol=BTCUSDT', { checkOwner: async () => 'unauthenticated', fetchCandles });
    expect(unauth.status).toBe(401);
    expect(fetchCandles).not.toHaveBeenCalled();
  });
  it('is disabled outside production and refuses non-GET', async () => {
    const fetchCandles = vi.fn();
    expect((await run('/api/market/candles?symbol=BTCUSDT', { env: { VERCEL_ENV: 'preview' }, fetchCandles })).status).toBe(503);
    const post = await handleMarketCandles(new Request('https://x.test/api/market/candles?symbol=BTCUSDT', { method: 'POST' }), { env, checkOwner: owner, fetchCandles });
    expect(post.status).toBe(405);
    expect(fetchCandles).not.toHaveBeenCalled();
  });
  it.each([
    '?symbol=btc', '?symbol=BTC-USDT', '?symbol=', '', '?symbol=BTCUSDT&interval=5m', '?symbol=BTCUSDT&limit=0',
    '?symbol=BTCUSDT&limit=501', '?symbol=BTCUSDT&limit=abc', '?symbol=BTCUSDT&limit=-5',
  ])('rejects invalid input %s', async (qs) => {
    const fetchCandles = vi.fn();
    expect((await run(`/api/market/candles${qs}`, { fetchCandles })).status).toBe(400);
    expect(fetchCandles).not.toHaveBeenCalled();
  });
  it('returns typed candles and flags only a still-forming last candle', async () => {
    const rows = Array.from({ length: 3 }, (_, i) => candle(i + 8));
    rows[2] = { ...rows[2]!, t: NOW - 600_000 };
    const fetchCandles = vi.fn(async () => rows);
    const res = await run('/api/market/candles?symbol=BTCUSDT&interval=1h&limit=3', { fetchCandles });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Always the maximum, so one cache entry serves every limit; the answer is the last `limit` candles.
    expect(fetchCandles).toHaveBeenCalledWith('BTCUSDT', '1h', 500);
    expect(body).toMatchObject({ schemaVersion: 'mia.market-candles.v1', symbol: 'BTCUSDT', interval: '1h', readOnly: true });
    expect(body.candles).toHaveLength(3);
    expect(body.candles[0].forming).toBeUndefined();
    expect(body.candles[2].forming).toBe(true);
    // A different limit for the same chart is served from the cache, trimmed, with no second upstream call.
    const two = await (await run('/api/market/candles?symbol=BTCUSDT&interval=1h&limit=2', { fetchCandles })).json();
    expect(two.candles).toEqual(body.candles.slice(-2));
    expect(fetchCandles).toHaveBeenCalledTimes(1);
  });
  it('maps upstream failure, malformed or empty data to a generic 502', async () => {
    for (const fetchCandles of [
      async () => { throw new Error('secret upstream detail https://internal'); },
      async () => [{ ...candle(1), h: 1 }],
      async () => [candle(2), candle(1)],
      async () => [],
    ]) {
      const res = await run('/api/market/candles?symbol=BTCUSDT', { fetchCandles });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'market_data_unavailable' });
    }
  });
  it('caches per key for the TTL, then refetches', async () => {
    const fetchCandles = vi.fn(async () => [candle(1)]);
    let now = NOW;
    const call = (qs: string) => handleMarketCandles(get(`/api/market/candles?${qs}`), { env, now: () => now, checkOwner: owner, fetchCandles });
    await call('symbol=BTCUSDT'); await call('symbol=BTCUSDT');
    expect(fetchCandles).toHaveBeenCalledTimes(1);
    await call('symbol=ETHUSDT');
    expect(fetchCandles).toHaveBeenCalledTimes(2);
    now += MARKET_CACHE_TTL_MS + 1;
    await call('symbol=BTCUSDT');
    expect(fetchCandles).toHaveBeenCalledTimes(3);
  });
  it('does not serve cached data to an unauthenticated caller', async () => {
    const fetchCandles = vi.fn(async () => [candle(1)]);
    await run('/api/market/candles?symbol=BTCUSDT', { fetchCandles });
    expect((await run('/api/market/candles?symbol=BTCUSDT', { fetchCandles, checkOwner: async () => 'unauthenticated' })).status).toBe(401);
  });
});

describe('market dex', () => {
  const run = (path: string, deps: object = {}) => handleMarketDex(get(path), { env, now: () => NOW, checkOwner: owner, ...deps });

  it('requires the owner session', async () => {
    const fetchDex = vi.fn();
    expect((await run('/api/market/dex', { checkOwner: async () => 'unauthenticated', fetchDex })).status).toBe(401);
    expect(fetchDex).not.toHaveBeenCalled();
  });
  it('rejects a malformed query', async () => {
    const fetchDex = vi.fn();
    for (const q of ['a'.repeat(65), '<script>', 'a/b']) expect((await run(`/api/market/dex?q=${encodeURIComponent(q)}`, { fetchDex })).status).toBe(400);
    expect(fetchDex).not.toHaveBeenCalled();
  });
  it('keeps Solana pairs including pump.fun, sorted by volume, bounded, without internal fields', async () => {
    const pairs = [
      pair({ pairAddress: 'a', volume24h: 1 }), pair({ pairAddress: 'b', dexId: 'raydium', volume24h: 50 }),
      pair({ pairAddress: 'e', chainId: 'ethereum', volume24h: 999 }), pair({ pairAddress: 'p', dexId: 'pumpswap', volume24h: 20 }),
    ];
    const fetchDex = vi.fn(async () => pairs);
    const res = await run('/api/market/dex?q=pump', { fetchDex });
    expect(fetchDex).toHaveBeenCalledWith('pump');
    const body = await res.json();
    expect(body.pairs.map((p: { pairAddress: string }) => p.pairAddress)).toEqual(['b', 'p', 'a']);
    expect(body.pairs.map((p: { pump: boolean }) => p.pump)).toEqual([false, true, true]);
    expect(body.pairs[0]).not.toHaveProperty('baseAddress');
    const many = await (await run('/api/market/dex', { fetchDex: async () => Array.from({ length: 200 }, (_, i) => pair({ pairAddress: `x${i}` })) })).json();
    expect(many.pairs).toHaveLength(MARKET_DEX_MAX_PAIRS);
  });
  it('maps upstream failure to a generic 502 and caches successes', async () => {
    const bad = await run('/api/market/dex', { fetchDex: async () => { throw new Error('boom internal'); } });
    expect(bad.status).toBe(502);
    expect(await bad.json()).toEqual({ error: 'market_data_unavailable' });
    const fetchDex = vi.fn(async () => [pair({})]);
    await run('/api/market/dex?q=abc', { fetchDex }); await run('/api/market/dex?q=ABC', { fetchDex });
    expect(fetchDex).toHaveBeenCalledTimes(1);
  });
});
