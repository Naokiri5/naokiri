import { describe, expect, it } from 'vitest';
import type { Candle, Interval } from '../src/market/types.js';
import { INTERVAL_MS } from '../src/market/types.js';
import type { DexPair } from '../src/providers/dexscreener.js';
import { collectResearchSnapshot, researchFailureReason, researchSnapshotSchema, RESEARCH_MAX_CANDIDATES,
  type ResearchFetchers } from '../src/research/snapshot.js';

const NOW = Math.floor(Date.UTC(2026, 5, 1, 12, 0, 0) / INTERVAL_MS['4h']) * INTERVAL_MS['4h'] + 60_000;
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Deterministic valid 32-byte Solana address for a seed. */
function address(seed: number): string {
  let n = (1n << 255n) + BigInt(seed) * 7919n + 12345n;
  let out = '';
  for (; n > 0n; n /= 58n) out = ALPHABET[Number(n % 58n)] + out;
  return out;
}
const pair = (n: number): DexPair => ({
  chainId: 'solana', dexId: 'test', pairAddress: address(10_000 + n),
  url: 'https://example.invalid/pair', baseSymbol: 'T' + n, baseName: 'Test ' + n,
  baseAddress: address(n), quoteSymbol: 'SOL', priceUsd: 0.01, liquidityUsd: 200_000 - n,
  fdv: 2_500_000, marketCap: 2_000_000, volume24h: 100_000, volume1h: 15_000, buys24h: 50, sells24h: 30,
  buys1h: 8, sells1h: 6, change1h: 3, change24h: 5, pairCreatedAt: NOW - 3_600_000, hasSocials: true, hasWebsite: true,
});
function bars(iv: Interval): Candle[] {
  const period = INTERVAL_MS[iv], start = NOW - period * 50;
  return Array.from({ length: 50 }, (_, i) => {
    const p = 100 + i * 0.25 + Math.sin(i / 1.8) * 2;
    return { t: start + i * period, o: p - 0.2, h: p + 0.8, l: p - 0.8, c: p + 0.2, v: 1000 + i * 3, closeTime: start + (i + 1) * period - 1 };
  });
}
const futures = async () => ({
  symbol: 'BTCUSDT' as const, market: 'CRYPTO_PERPETUAL_FUTURES' as const, source: 'binance-usdm-public-klines' as const,
  asOf: NOW, candles: { '15m': bars('15m'), '1h': bars('1h'), '4h': bars('4h') },
});
const ok: ResearchFetchers = { fastPairs: async () => [pair(1), pair(2)], deepSnapshot: futures };
const clock = () => NOW;

describe('research snapshot collection (offline)', () => {
  it('observes FAST and DEEP as research only with no trading authority', async () => {
    const snapshot = await collectResearchSnapshot({ fetchers: ok, now: clock });
    expect(snapshot).toMatchObject({ schemaVersion: 'mia.research-snapshot.v1', rolloutMode: 'RESEARCH_ONLY',
      tradingAuthority: false, capturedAt: new Date(NOW).toISOString() });
    expect(snapshot.fast.status).toBe('OBSERVED');
    expect(snapshot.deep.status).toBe('OBSERVED');
    if (snapshot.fast.status === 'OBSERVED') {
      expect(snapshot.fast.result.candidates).toHaveLength(2);
      expect(snapshot.fast.result.tradingAuthority).toBe(false);
    }
    if (snapshot.deep.status === 'OBSERVED') expect(snapshot.deep.result).toMatchObject({ symbol: 'BTCUSDT', tradingAuthority: false });
    expect(researchSnapshotSchema.parse(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
  });

  it('keeps the serialized row small', async () => {
    const snapshot = await collectResearchSnapshot({ fetchers: ok, now: clock });
    expect(JSON.stringify(snapshot).length).toBeLessThan(200_000);
  });

  it('caps the candidate list', async () => {
    const many = Array.from({ length: 60 }, (_, i) => pair(i));
    const snapshot = await collectResearchSnapshot({ fetchers: { ...ok, fastPairs: async () => many }, now: clock });
    expect(snapshot.fast.status === 'OBSERVED' && snapshot.fast.result.candidates.length).toBe(RESEARCH_MAX_CANDIDATES);
  });

  it('records a geo-blocked or failing provider as UNAVAILABLE without leaking provider text', async () => {
    const snapshot = await collectResearchSnapshot({ now: clock, fetchers: {
      ...ok, deepSnapshot: async () => { throw new Error('binance-usdm-research: HTTP 451 secret-token-in-url'); } } });
    expect(snapshot.deep).toEqual({ status: 'UNAVAILABLE', reason: 'provider_unavailable' });
    expect(snapshot.fast.status).toBe('OBSERVED');
    expect(JSON.stringify(snapshot)).not.toMatch(/451|secret-token/);
  });

  it('records a stalled provider as a timeout and still finishes', async () => {
    const never = () => new Promise<never>(() => undefined);
    const snapshot = await collectResearchSnapshot({ now: clock, laneTimeoutMs: 20, fetchers: { fastPairs: never, deepSnapshot: futures } });
    expect(snapshot.fast).toEqual({ status: 'UNAVAILABLE', reason: 'timeout' });
    expect(snapshot.deep.status).toBe('OBSERVED');
  });

  it('honours an aborted budget', async () => {
    const never = () => new Promise<never>(() => undefined);
    const snapshot = await collectResearchSnapshot({ now: clock, signal: AbortSignal.abort(),
      fetchers: { fastPairs: never, deepSnapshot: never } });
    expect(snapshot.fast).toEqual({ status: 'UNAVAILABLE', reason: 'timeout' });
    expect(snapshot.deep).toEqual({ status: 'UNAVAILABLE', reason: 'timeout' });
  });

  it('treats a payload the research functions reject as an invalid response', async () => {
    const bad = { ...(await futures()), source: 'other' } as never;
    const snapshot = await collectResearchSnapshot({ now: clock, fetchers: { ...ok, deepSnapshot: async () => bad } });
    expect(snapshot.deep).toEqual({ status: 'UNAVAILABLE', reason: 'invalid_response' });
  });

  it('maps failures to fixed categories only', () => {
    expect(researchFailureReason(new Error('dexscreener: timeout'))).toBe('timeout');
    expect(researchFailureReason(new Error('INVALID_DEX_PROFILE_RESPONSE'))).toBe('invalid_response');
    expect(researchFailureReason(new Error('dexscreener: invalid JSON response'))).toBe('invalid_response');
    expect(researchFailureReason(new Error('ECONNREFUSED 10.0.0.1'))).toBe('provider_unavailable');
    expect(researchFailureReason('x')).toBe('provider_unavailable');
  });

  it('rejects a snapshot that claims trading authority', () => {
    expect(() => researchSnapshotSchema.parse({ schemaVersion: 'mia.research-snapshot.v1', capturedAt: new Date(NOW).toISOString(),
      rolloutMode: 'RESEARCH_ONLY', tradingAuthority: true,
      fast: { status: 'UNAVAILABLE', reason: 'timeout' }, deep: { status: 'UNAVAILABLE', reason: 'timeout' } })).toThrow();
  });
});
