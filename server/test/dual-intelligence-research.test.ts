import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Candle, Interval } from '../src/market/types.js';
import type { DexPair } from '../src/providers/dexscreener.js';
import { market } from '../src/market/store.js';
import { buildApp } from '../src/index.js';
import { config } from '../src/config.js';
import { all, closeDb } from '../src/db/db.js';
import { freshDb } from './helpers.js';
import { INTERVAL_MS } from '../src/market/types.js';
import { fetchFuturesResearchSnapshot, FUTURES_CONTEXT_MAX_AGE_MS, parseFuturesMarketContext,
  parseFuturesResearchCandles } from '../src/providers/binanceFuturesResearch.js';
import { assessFastMemecoinResearch, reconstructDeepFuturesResearch } from '../src/choice/dualResearch.js';

// Tests never call a real exchange. The live adapter is checked separately for pure parsing.
vi.mock('../src/providers/binanceFuturesResearch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/binanceFuturesResearch.js')>();
  return { ...actual, fetchFuturesResearchSnapshot: vi.fn(async () => { throw new Error('TEST_NETWORK_UNAVAILABLE'); }) };
});

const NOW = Math.floor(Date.now() / INTERVAL_MS['4h']) * INTERVAL_MS['4h'];
const dexPair: DexPair = {
  chainId: 'solana', dexId: 'test', pairAddress: '11111111111111111111111111111111', url: 'https://example.invalid/pair',
  baseSymbol: 'TEST', baseName: 'Test Token', baseAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', quoteSymbol: 'SOL',
  priceUsd: 0.01, liquidityUsd: 200000, fdv: 2500000, marketCap: 2000000,
  volume24h: 100000, volume1h: 15000, buys24h: 50, sells24h: 30,
  buys1h: 8, sells1h: 6, change1h: 3, change24h: 5,
  pairCreatedAt: NOW - 3600000, hasSocials: true, hasWebsite: true,
};

function bars(iv: Interval, bumpLast = 0): Candle[] {
  const period = INTERVAL_MS[iv], start = NOW - period * 50;
  return Array.from({ length: 50 }, (_, i) => {
    const p = 100 + i * 0.25 + Math.sin(i / 1.8) * 2 + (i === 49 ? bumpLast : 0);
    return { t: start + i * period, o: p - 0.2, h: p + 0.8, l: p - 0.8,
      c: p + 0.2, v: 1000 + i * 3, closeTime: start + (i + 1) * period - 1 };
  });
}

describe('Dual-intelligence market-specific research', () => {
  it('FAST uses the existing safety engine and never treats DEX discovery as sell verification', () => {
    const result = assessFastMemecoinResearch([dexPair], NOW, NOW);
    expect(result.lane).toBe('FAST_MEMECOIN');
    expect(result.status).toBe('NO_TRADE');
    expect(result.tradingAuthority).toBe(false);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].eligibleForAutomation).toBe(false);
    expect(result.candidates[0].reasons).toContain('UNVERIFIED_SELL_EXECUTION_AND_CONTRACT_PERMISSIONS');
    expect(assessFastMemecoinResearch([dexPair], NOW - 250000, NOW).reason).toBe('DEX_SOURCE_STALE_OR_MISSING');
  });

  it('DEEP produces an immutable-identity research hypothesis from only three valid futures candle horizons', () => {
    const snapshot: Awaited<ReturnType<typeof fetchFuturesResearchSnapshot>> = {
      symbol: 'BTCUSDT', market: 'CRYPTO_PERPETUAL_FUTURES',
      source: 'binance-usdm-public-klines', asOf: NOW,
      candles: { '15m': bars('15m', 6), '1h': bars('1h'), '4h': bars('4h') },
    };
    const result = reconstructDeepFuturesResearch(snapshot);
    expect(result.lane).toBe('DEEP_FUTURES');
    expect(result.state).toBe('RESEARCH_HYPOTHESIS');
    expect(result.plan?.direction).toBe('LONG');
    expect(result.plan?.entryTrigger).toBe('15M_BREAKOUT_UP');
    expect(result.plan?.requiredMissing).toContain('LIQUIDATION_STRESS');
    expect(result.plan?.requiredMissing).toContain('FUTURES_FUNDING');
    expect(result.plan?.volatilityScenarios).toHaveLength(2);
    expect(result.tradingAuthority).toBe(false);
    expect(result.directionForecasts['15m']).toMatchObject({ instrumentId: 'futures:binance-usdm:BTCUSDT',
      calibrationStatus: 'MEASURED_NOT_CERTIFIED', tradingAuthority: false });
    expect(result.scenarioAnalysis?.calibration).toBe('UNCALIBRATED');
    expect(reconstructDeepFuturesResearch(snapshot).plan?.planId).toBe(result.plan?.planId);
    const context = parseFuturesMarketContext('BTCUSDT',
      { symbol: 'BTCUSDT', time: NOW - 1_000, markPrice: '115', lastFundingRate: '0.0001' },
      { symbol: 'BTCUSDT', time: NOW - 100, openInterest: '321.5' }, NOW);
    const enriched = reconstructDeepFuturesResearch({ ...snapshot, context });
    expect(enriched.marketContext).toEqual(context);
    expect(enriched.plan?.requiredMissing).not.toContain('FUTURES_FUNDING');
    expect(enriched.plan?.requiredMissing).not.toContain('OPEN_INTEREST');
    expect(enriched.plan?.planId).not.toBe(result.plan?.planId);
    const observed = parseFuturesMarketContext('BTCUSDT',
      { symbol: 'BTCUSDT', time: NOW - 1_000, markPrice: '115', lastFundingRate: '0.0001',
        indexPrice: '100', nextFundingTime: NOW + 60_000 },
      { symbol: 'BTCUSDT', time: NOW - 100, openInterest: '321.5' }, NOW);
    const withPremium = reconstructDeepFuturesResearch({ ...snapshot, context: observed });
    expect(withPremium.marketContext).toMatchObject({
      markIndex: { formulaId: 'F31', premiumBps: 1500 }, fundingSchedule: { nextFundingTime: NOW + 60_000 },
    });
    expect(withPremium.plan).toEqual(enriched.plan);
    expect(withPremium.directionForecasts).toEqual(enriched.directionForecasts);
    expect(withPremium.tradingAuthority).toBe(false);
    expect(reconstructDeepFuturesResearch({ ...snapshot, candles: { ...snapshot.candles, '4h': [] } }).state).toBe('NO_TRADE');
    expect(() => reconstructDeepFuturesResearch({ ...snapshot, market: 'crypto' as any })).toThrow(/IDENTITY/);
  });

  it('rejects stale, future-dated, wrong-symbol and missing futures observations', () => {
    const mark = { symbol: 'BTCUSDT', time: NOW - 100, markPrice: '115', lastFundingRate: '0' };
    const interest = { symbol: 'BTCUSDT', time: NOW - 100, openInterest: '321.5' };
    expect(parseFuturesMarketContext('BTCUSDT', mark, interest, NOW)).toMatchObject({
      funding: { rate: 0, markPrice: 115 }, openInterest: { quantity: 321.5 },
    });
    expect(parseFuturesMarketContext('BTCUSDT', { ...mark, time: NOW + 10 }, { ...interest, symbol: 'ETHUSDT' }, NOW)).toEqual({
      funding: null, openInterest: null,
    });
    expect(parseFuturesMarketContext('BTCUSDT', { ...mark, lastFundingRate: null }, { ...interest, time: NOW - 360_000 }, NOW)).toEqual({
      funding: null, openInterest: null,
    });
    expect(parseFuturesMarketContext('BTCUSDT', { ...mark, time: NOW + 5_400 }, null, NOW, NOW + 5_500).funding)
      .toMatchObject({ at: NOW + 5_400, localAt: NOW - 100 });
  });

  it('does not replace an explicitly invalid exchange clock with local time', () => {
    const mark = { symbol: 'BTCUSDT', time: NOW - 100, markPrice: '115', lastFundingRate: '0' };
    const interest = { symbol: 'BTCUSDT', time: NOW - 100, openInterest: '321.5' };
    for (const clock of [null, NaN, Infinity, 0, NOW + 30_001, NOW - 30_001, String(NOW)]) {
      expect(parseFuturesMarketContext('BTCUSDT', mark, interest, NOW, clock))
        .toEqual({ funding: null, openInterest: null });
    }
    expect(parseFuturesMarketContext('BTCUSDT', mark, interest, NaN))
      .toEqual({ funding: null, openInterest: null });
    expect(parseFuturesMarketContext('BTCUSDT', mark, interest, NOW).funding).not.toBeNull();
  });

  it('retains a signed same-response premium and independently expiring funding schedule', () => {
    const exchangeTime = NOW + 1_000;
    const time = exchangeTime - 100;
    const mark = { symbol: 'BTCUSDT', time, markPrice: '99', indexPrice: '100', nextFundingTime: exchangeTime + 1_500 };
    const context = parseFuturesMarketContext('BTCUSDT', mark, null, NOW, exchangeTime);
    const observation = { symbol: 'BTCUSDT', source: 'binance-usdm-premium-index', at: time, localAt: NOW - 100, receivedAt: NOW };
    expect(context).toEqual({ funding: null, openInterest: null,
      markIndex: { ...observation, formulaId: 'F31', formulaVersion: '1', markPrice: 99, indexPrice: 100,
        premiumBps: -100, expiresAt: NOW - 100 + FUTURES_CONTEXT_MAX_AGE_MS },
      fundingSchedule: { ...observation, nextFundingTime: mark.nextFundingTime, expiresAt: NOW + 1_500 },
    });
    expect(parseFuturesMarketContext('BTCUSDT', { ...mark, markPrice: '100' }, null, NOW, exchangeTime)
      .markIndex?.premiumBps).toBe(0);
    expect(parseFuturesMarketContext('BTCUSDT', { ...mark, nextFundingTime: exchangeTime + 86_400_000 }, null, NOW, exchangeTime)
      .fundingSchedule?.expiresAt).toBe(NOW - 100 + FUTURES_CONTEXT_MAX_AGE_MS);
  });

  it('leaves unavailable premium and schedule fields absent without rewriting other valid observations', () => {
    const mark = { symbol: 'BTCUSDT', time: NOW - 100, markPrice: '99', indexPrice: '100',
      lastFundingRate: '0', nextFundingTime: NOW + 3_600_000 };
    for (const indexPrice of [undefined, 'NaN', 'Infinity', '-1', '0', '1e-310']) {
      const context = parseFuturesMarketContext('BTCUSDT', { ...mark, indexPrice }, null, NOW);
      expect(context).not.toHaveProperty('markIndex');
      expect(context.funding).toMatchObject({ rate: 0 });
      expect(context.fundingSchedule?.nextFundingTime).toBe(mark.nextFundingTime);
    }
    for (const nextFundingTime of [undefined, NOW - 1, NOW, NOW + 1.5, String(NOW + 1), Infinity, Number.MAX_SAFE_INTEGER]) {
      const context = parseFuturesMarketContext('BTCUSDT', { ...mark, nextFundingTime }, null, NOW);
      expect(context).not.toHaveProperty('fundingSchedule');
      expect(context.markIndex?.premiumBps).toBe(-100);
    }
    for (const source of [
      { ...mark, symbol: 'ETHUSDT' }, { ...mark, time: NOW + 1 }, { ...mark, time: NOW - FUTURES_CONTEXT_MAX_AGE_MS },
    ]) {
      const context = parseFuturesMarketContext('BTCUSDT', source, null, NOW);
      expect(context).not.toHaveProperty('markIndex');
      expect(context).not.toHaveProperty('fundingSchedule');
    }
    expect(parseFuturesMarketContext('BTCUSDT', mark, null, NOW, null)).toEqual({ funding: null, openInterest: null });
  });

  it('uses the later raw venue clock for premium ordering and RTT for source age', async () => {
    const adapter = await vi.importActual<typeof import('../src/providers/binanceFuturesResearch.js')>('../src/providers/binanceFuturesResearch.js');
    let monotonic = performance.now();
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
    const previousOffline = config.offline;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    config.offline = false;
    let premiumTime = NOW + 1;
    const fetchProviderResponse = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith('/time')) {
        monotonic += 400;
        vi.setSystemTime(NOW + 400);
        return Response.json({ serverTime: NOW });
      }
      if (url.pathname.endsWith('/premiumIndex')) return Response.json({
        symbol: 'BTCUSDT', time: premiumTime, markPrice: '101', indexPrice: '100',
        lastFundingRate: '0.0001', nextFundingTime: NOW + 10_000,
      });
      if (url.pathname.endsWith('/openInterest')) return Response.json({
        symbol: 'BTCUSDT', time: NOW - 1, openInterest: '1000',
      });
      const interval = url.searchParams.get('interval') as Interval;
      return Response.json(bars(interval).map(({ t, o, h, l, c, v, closeTime }) =>
        [t, String(o), String(h), String(l), String(c), String(v), closeTime]));
    });
    vi.stubGlobal('fetch', fetchProviderResponse);
    try {
      const result = await adapter.fetchFuturesResearchSnapshot('BTCUSDT', NOW);
      expect(result.context).toEqual({
        funding: { rate: 0.0001, markPrice: 101, at: NOW + 1, localAt: NOW + 1 },
        openInterest: { quantity: 1000, at: NOW - 1, localAt: NOW - 1 },
      });
      expect(fetchProviderResponse).toHaveBeenCalledTimes(6);
      const premiumRequest = fetchProviderResponse.mock.calls.findIndex(([url]) => String(url).includes('/premiumIndex?'));
      const clockRequest = fetchProviderResponse.mock.calls.findIndex(([url]) => String(url).endsWith('/time'));
      expect(premiumRequest).toBeGreaterThanOrEqual(0);
      expect(clockRequest).toBeGreaterThan(premiumRequest);

      premiumTime = NOW;
      vi.setSystemTime(NOW);
      const current = await adapter.fetchFuturesResearchSnapshot('BTCUSDT', NOW);
      expect(current.context).toMatchObject({
        markIndex: { at: NOW, localAt: NOW, receivedAt: NOW + 400, premiumBps: 100, expiresAt: NOW + FUTURES_CONTEXT_MAX_AGE_MS },
        fundingSchedule: { at: NOW, nextFundingTime: NOW + 10_000, expiresAt: NOW + 10_000 },
      });
    } finally {
      config.offline = previousOffline;
      vi.unstubAllGlobals();
      vi.useRealTimers();
      clock.mockRestore();
    }
  });

  it('refuses malformed, replayed, stale, or forming futures candle history', () => {
    const asOf = NOW, period = INTERVAL_MS['15m'];
    const source = bars('15m').map((b) => [b.t, String(b.o), String(b.h), String(b.l), String(b.c), String(b.v), b.closeTime]);
    const parsed = parseFuturesResearchCandles(source, '15m', asOf);
    expect(parsed).toHaveLength(50);
    expect(parseFuturesResearchCandles([...source, [asOf, '1', '2', '0.5', '1.5', '1', asOf + period - 1]], '15m', asOf)).toHaveLength(50);
    const replay = source.map((r) => [...r]);
    replay[4][0] = replay[3][0];
    replay[4][6] = Number(replay[4][0]) + period - 1;
    expect(() => parseFuturesResearchCandles(replay, '15m', asOf)).toThrow(/GAP_OR_REPLAY/);
    expect(() => parseFuturesResearchCandles([], '15m', asOf)).toThrow(/UNUSABLE/);
  });
});

describe('Read-only authenticated dual intelligence API', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  beforeEach(async () => { freshDb(false); market.reset(); app = await buildApp(); });
  afterEach(async () => { await app.close(); closeDb(); market.reset(); });
  it('requires owner session and never creates orders, fills or positions', async () => {
    expect((await app.inject({ url: '/api/choice/dual/fast' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/choice/dual/deep?symbol=BTCUSDT' })).statusCode).toBe(401);
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'dual research test owner' } });
    expect(setup.statusCode).toBe(200);
    const cookie = String(setup.headers['set-cookie']).split(';')[0];
    market.dex = [{ ...dexPair, pairCreatedAt: Date.now() - 60000 }];
    market.dexFetchedAt = Date.now();
    const fast = await app.inject({ url: '/api/choice/dual/fast', headers: { cookie } });
    expect(fast.statusCode).toBe(200);
    expect(fast.json()).toMatchObject({ lane: 'FAST_MEMECOIN', status: 'NO_TRADE', tradingAuthority: false });
    const deep = await app.inject({ url: '/api/choice/dual/deep?symbol=BTCUSDT', headers: { cookie } });
    expect(deep.statusCode).toBe(200);
    expect(deep.json()).toMatchObject({ lane: 'DEEP_FUTURES', state: 'NO_TRADE', tradingAuthority: false, plan: null });
    expect((await app.inject({ url: '/api/choice/dual/deep?symbol=UNKNOWN', headers: { cookie } })).statusCode).toBe(400);
    for (const table of ['orders', 'fills', 'positions', 'ledger_entries'])
      expect(all('SELECT * FROM ' + table)).toHaveLength(0);
  });

  it('returns research-only premium and schedule to a verified owner', async () => {
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'premium research test owner' } });
    expect(setup.statusCode).toBe(200);
    const cookie = String(setup.headers['set-cookie']).split(';')[0];
    const observedAt = Date.now();
    const context = parseFuturesMarketContext('BTCUSDT', { symbol: 'BTCUSDT', time: observedAt,
      markPrice: '101', indexPrice: '100', nextFundingTime: observedAt + 3_600_000 }, null, observedAt);
    vi.mocked(fetchFuturesResearchSnapshot).mockResolvedValueOnce({
      symbol: 'BTCUSDT', market: 'CRYPTO_PERPETUAL_FUTURES', source: 'binance-usdm-public-klines',
      asOf: NOW, candles: { '15m': bars('15m'), '1h': bars('1h'), '4h': bars('4h') }, context,
    });
    const previousOffline = config.offline;
    try {
      config.offline = false;
      const observed = await app.inject({ url: '/api/choice/dual/deep?symbol=BTCUSDT', headers: { cookie } });
      expect(observed.statusCode).toBe(200);
      expect(observed.json()).toMatchObject({ tradingAuthority: false, marketContext: {
        markIndex: { formulaId: 'F31', premiumBps: 100 }, fundingSchedule: { nextFundingTime: observedAt + 3_600_000 },
      } });
    } finally { config.offline = previousOffline; }
  });
});
