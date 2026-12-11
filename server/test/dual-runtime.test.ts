import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { FuturesMarketTruthWindow } from '../src/providers/binanceFuturesMarketTruth.js';
import { telemetry } from '../src/core/telemetry.js';
import { market } from '../src/market/store.js';
import type { DexPair } from '../src/providers/dexscreener.js';
import {
  FUTURES_RESEARCH_SYMBOLS, type FuturesResearchSymbol,
  type fetchFuturesResearchSnapshot,
} from '../src/providers/binanceFuturesResearch.js';
import { INTERVAL_MS, type Interval, type Candle } from '../src/market/types.js';
import {
  runDualResearchPass, dualResearchStatus, _resetDualResearchForTests,
} from '../src/choice/dualRuntime.js';
import { buildApp } from '../src/index.js';
import { all, closeDb } from '../src/db/db.js';
import { sessionPreflight } from '../src/ops/sessionPreflight.js';
import { freshDb } from './helpers.js';
import type { MintObservation } from '../src/providers/solanaRpc.js';
import type { FastRoundTripQuote } from '../src/providers/raydiumQuote.js';
import type { FinalizedPumpSwapSample } from '../src/providers/solanaPumpSwaps.js';
import { WRAPPED_SOL_MINT } from '../src/providers/solanaAddress.js';

const NOW = Date.UTC(2026, 10, 23, 12, 0, 5);
const pair: DexPair = {
  chainId: 'solana', dexId: 'fixture', pairAddress: '11111111111111111111111111111111',
  url: 'https://example.invalid/pair', baseSymbol: 'NEW', baseName: 'New Token',
  baseAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', quoteSymbol: 'SOL', priceUsd: 0.01,
  liquidityUsd: 100000, fdv: 1000000, marketCap: 800000,
  volume24h: 100000, volume1h: 9000, buys24h: 50, sells24h: 25,
  buys1h: 8, sells1h: 4, change1h: 1, change24h: 5,
  pairCreatedAt: NOW - 60_000, hasSocials: true, hasWebsite: true,
};

function bars(interval: Interval, asOf = NOW): Candle[] {
  const period = INTERVAL_MS[interval];
  // Every interval ends strictly before the shared snapshot cutoff.
  const lastOpen = Math.floor((asOf - period) / period) * period;
  return Array.from({ length: 45 }, (_, i) => {
    const t = lastOpen - (44 - i) * period;
    const price = 100 + i * 0.5;
    return { t, o: price, h: price + 1, l: price - 1,
      c: price + 0.3, v: 1000 + i, closeTime: t + period - 1 };
  });
}

type Snapshot = Awaited<ReturnType<typeof fetchFuturesResearchSnapshot>>;
const snapshot = (symbol: FuturesResearchSymbol, asOf = NOW): Snapshot => ({
  symbol, market: 'CRYPTO_PERPETUAL_FUTURES', source: 'binance-usdm-public-klines',
  asOf, candles: { '15m': bars('15m', asOf), '1h': bars('1h', asOf), '4h': bars('4h', asOf) },
});

beforeEach(() => {
  market.reset(); market.dexFetchedAt = NOW; market.dex = [pair];
  _resetDualResearchForTests();
});
afterEach(() => {
  market.reset(); market.dexFetchedAt = 0;
  _resetDualResearchForTests();
});

describe('running dual-intelligence background research', () => {
  it('consumes existing FAST evidence and evaluates real DEEP chart functions without order authority', async () => {
    const reader = vi.fn(async (symbol: FuturesResearchSymbol) => snapshot(symbol));
    const state = await runDualResearchPass(reader, NOW);
    expect(state.fast.result?.lane).toBe('FAST_MEMECOIN');
    expect(state.fast.result?.candidates).toHaveLength(1);
    expect(state.fast.result?.tradingAuthority).toBe(false);
    expect(state.deep.symbol).toBe('BTCUSDT');
    expect(state.deep.result?.lane).toBe('DEEP_FUTURES');
    expect(state.deep.result?.tradingAuthority).toBe(false);
    expect(state.deep.error).toBeNull();
    expect(state.deep.stale).toBe(false);
    expect(state.backgroundRunning).toBe(false);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('automatically projects scoped SMC research on the fenced DEEP pass and drops it at source-bar expiry', async () => {
    const reader = vi.fn(async (symbol: FuturesResearchSymbol, cutoff = NOW) => snapshot(symbol, cutoff));
    const state = await runDualResearchPass(reader, NOW);
    const evidence = state.deep.result?.smcEvidence;
    const expiry = Math.floor((NOW - 2000) / INTERVAL_MS['15m']) * INTERVAL_MS['15m'] + INTERVAL_MS['15m'];
    expect(evidence).toMatchObject({
      version: 'smc-structure-v1', instrument: 'futures:binance-usdm:BTCUSDT',
      asOf: NOW - 2000, expiresAt: expiry, tradingAuthority: false, stance: 'ABSTAIN',
    });
    expect(state.deepInstruments[0].result?.smcEvidence).toEqual(evidence);
    expect(state.deepInstruments[1].result).toBeNull();
    expect(reader).toHaveBeenCalledExactlyOnceWith('BTCUSDT', NOW - 2000);

    // The evidence expires at the next 15m close, even if the parent
    // runtime window of 20 minutes would otherwise still be fresh.
    expect(dualResearchStatus(expiry - 1).deep.result?.smcEvidence).toEqual(evidence);
    expect(dualResearchStatus(expiry).deep.result?.smcEvidence).toBeNull();
    expect(dualResearchStatus(NOW - 1).deep.result?.smcEvidence).toBeNull();
    expect(reader).toHaveBeenCalledTimes(1); // status reads never fetch market data

    // A separate instrument receives its own generation, not an earlier result.
    const rotated = await runDualResearchPass(reader, NOW + 5 * 60_000);
    expect(rotated.deep.result?.smcEvidence).toMatchObject({
      instrument: 'futures:binance-usdm:ETHUSDT', asOf: NOW + 5 * 60_000 - 2000,
      tradingAuthority: false,
    });
    expect(rotated.deepInstruments[0].result?.smcEvidence).toEqual(evidence);
  });

  it('describes invalid SMC candles as abstention without turning invalid data into a DEEP plan', async () => {
    const state = await runDualResearchPass(async (symbol, cutoff = NOW) => {
      const data = snapshot(symbol, cutoff);
      return { ...data, candles: { ...data.candles, '4h': [] } };
    }, NOW);
    expect(state.deep.result).toMatchObject({
      state: 'NO_TRADE', plan: null, tradingAuthority: false,
      reason: 'INVALID_OR_INSUFFICIENT_CLOSED_CANDLES',
      smcEvidence: { status: 'INVALID', tradingAuthority: false, expiresAt: null,
        stance: 'ABSTAIN', range: null, sweep: null, displacement: null },
    });
    expect(dualResearchStatus(NOW - 1).deep.result?.smcEvidence).toBeNull();
  });

  it('publishes a fenced stream observation separately from the closed-candle hypothesis and expires it', async () => {
    const at = NOW - 10_000;
    const truth = new FuturesMarketTruthWindow('BTCUSDT', at);
    const depth = (id: number, t: number) => ({ e: 'depthUpdate', s: 'BTCUSDT', E: t, T: t, U: id, u: id, pu: id - 1, b: [], a: [] });
    const trade = (id: number, t: number) => ({ e: 'aggTrade', s: 'BTCUSDT', E: t, T: t, a: id, f: id, l: id, p: '100', q: '1', m: false });
    truth.depth(depth(100, at + 50), at + 50);
    truth.snapshot({ E: at + 75, T: at + 75, lastUpdateId: 100, bids: [['99', '1']], asks: [['101', '1']] }, at + 75);
    truth.depth(depth(101, at + 100), at + 100);
    truth.trade(trade(1, at + 150), at + 150);
    truth.trade(trade(2, at + 200), at + 200);
    const sample = truth.finish(at + 250);
    // The sample was initiated at the pass clock, not borrowed from an older pass.
    const reader = vi.fn(async () => ({ ...sample, startedAt: at, observedAt: NOW + 60_000 }));
    const result = await runDualResearchPass(async symbol => snapshot(symbol, at - 2000), at,
      () => true, async () => [], {}, reader);
    // A future-dated completion cannot be published at this historical pass clock.
    expect(result.deep.marketTruth).toBeNull();
    _resetDualResearchForTests();
    const sampled = { ...sample, startedAt: NOW, observedAt: NOW,
      evidence: sample.evidence && { ...sample.evidence, depthAt: NOW, tradeAt: NOW }, expiresAt: NOW + 3_000 };
    const state = await runDualResearchPass(async symbol => snapshot(symbol, NOW - 2000), NOW,
      () => true, async () => [], {}, async () => sampled);
    expect(state.deep.marketTruth).toMatchObject({ symbol: 'BTCUSDT', status: 'OBSERVED', tradingAuthority: false,
      evidence: { depth: { imbalanceBps: 0, bidLevels: 1, askLevels: 1 }, flow: null } });
    expect(dualResearchStatus(NOW).deep.orderFlow).toMatchObject({ skillId: 'S51', status: 'WARMING_UP',
      stance: 'ABSTAIN', financialAuthority: false, integrity: { coveredSeconds: 0, coverage: 0 } });
    expect(state.asOf).toBeGreaterThanOrEqual(NOW);
    expect(dualResearchStatus(NOW).asOf).toBe(NOW);
    expect(state.deep.result?.asOf).toBe(NOW - 2000);
    expect(state.deep.result?.tradingAuthority).toBe(false);
    expect(state.deep.result?.smcEvidence).toMatchObject({ asOf: NOW - 2000, tradingAuthority: false });
    expect(dualResearchStatus(NOW + 3000).deep.result?.smcEvidence).toEqual(state.deep.result?.smcEvidence);
    expect(dualResearchStatus(NOW + 3_000).deep.marketTruth).toMatchObject({ status: 'STALE', evidence: null });
    expect(dualResearchStatus(NOW + 3_000).deep.orderFlow).toMatchObject({ status: 'STALE', features: null });
  });

  it('prepares a Solana snapshot once and persists finalized mint restrictions in its existing candidate', async () => {
    freshDb(false);
    try {
      const listed = { ...pair, quoteAddress: 'So11111111111111111111111111111111111111112' };
      market.dex = [listed, { ...listed, chainId: 'ethereum' }];
      const observation: MintObservation = { mintAddress: pair.baseAddress, commitment: 'finalized',
        slot: 1234, checkedAt: NOW, program: 'SPL_TOKEN', status: 'BLOCKED', reasons: ['ACTIVE_FREEZE_AUTHORITY'] };
      const mintReader = vi.fn(async () => [observation]);
      const reader = async (symbol: FuturesResearchSymbol) => snapshot(symbol);
      const route = vi.fn(async () => null);
      const state = await runDualResearchPass(reader, NOW, () => true, mintReader, { route });
      expect(mintReader).toHaveBeenCalledExactlyOnceWith([pair.baseAddress]);
      expect(route).not.toHaveBeenCalled();
      expect(state.fast.result).toMatchObject({ mintSourceStatus: 'OBSERVED', tradingAuthority: false, candidates: [
        { mintObservation: observation, knownQuote: true, safetyStatus: 'REJECTED', eligibleForAutomation: false },
      ] });
      expect(all<{ state: string; evidence_json: string }>('SELECT state,evidence_json FROM flin_launch_candidates')).toEqual([
        { state: 'REJECTED', evidence_json: expect.stringContaining('ACTIVE_FREEZE_AUTHORITY') },
      ]);
      await runDualResearchPass(reader, NOW + 30_000, () => true, mintReader);
      expect(mintReader).toHaveBeenCalledTimes(1);
      expect(dualResearchStatus(NOW + 240_001).fast.stale).toBe(true);
      expect(all('SELECT id FROM orders')).toHaveLength(0);
    } finally { closeDb(); }
  });

  it('attaches one quote and one finalized sample by their respective mint and pool identities', async () => {
    freshDb(false);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      const pump = { ...pair, dexId: 'pumpfun', quoteAddress: WRAPPED_SOL_MINT };
      const other = { ...pump, dexId: 'not-pumpfun', liquidityUsd: 250_000,
        pairAddress: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', baseAddress: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' };
      market.dex = [pump, other];
      const mintReader = vi.fn(async (mints: readonly string[]): Promise<MintObservation[]> => mints.map((mintAddress) => ({
        mintAddress, commitment: 'finalized', slot: 100, checkedAt: NOW, program: 'SPL_TOKEN', status: 'MINT_CHECKS_PASSED', reasons: [],
      })));
      const route = vi.fn(async (mintAddress: string): Promise<FastRoundTripQuote> => ({
        source: 'RAYDIUM_COMPUTE', mintAddress, checkedAt: NOW, completedAt: NOW,
        buy: { inputMint: WRAPPED_SOL_MINT, outputMint: mintAddress, inputAmount: '1000000', outputAmount: '2000', minimumOutputAmount: '1990', poolIds: [other.pairAddress] },
        sell: { inputMint: mintAddress, outputMint: WRAPPED_SOL_MINT, inputAmount: '1990', outputAmount: '999000', minimumOutputAmount: '994005', poolIds: [other.pairAddress] },
      }));
      const swaps = vi.fn(async (query: { mintAddress: string; poolAddress: string; quoteAddress: string }): Promise<FinalizedPumpSwapSample> => ({
        ...query, sampledAt: NOW, lookbackMs: 300_000, swaps: [], signaturesSeen: 3, transactionsChecked: 2,
        status: 'INCOMPLETE', completeness: 'BOUNDED_SAMPLE', tradingAuthority: false,
      }));
      const reader = async (symbol: FuturesResearchSymbol) => snapshot(symbol);
      const view = await runDualResearchPass(reader, NOW, () => true, mintReader, { route, swaps });
      expect(route).toHaveBeenCalledExactlyOnceWith(other.baseAddress);
      expect(swaps).toHaveBeenCalledExactlyOnceWith({ mintAddress: pump.baseAddress, poolAddress: pump.pairAddress, quoteAddress: WRAPPED_SOL_MINT });
      expect(view.fast.result?.candidates).toMatchObject([
        { mintAddress: other.baseAddress, routeObservation: { status: 'OBSERVED', quote: { mintAddress: other.baseAddress } }, swapObservation: null, eligibleForAutomation: false },
        { mintAddress: pump.baseAddress, routeObservation: null, swapObservation: { status: 'INCOMPLETE' }, eligibleForAutomation: false },
      ]);
      const rows = all<{ state: string; evidence_json: string }>('SELECT state,evidence_json FROM flin_launch_candidates ORDER BY mint_address');
      expect(rows.map((row) => ({ state: row.state, ...JSON.parse(row.evidence_json) }))).toEqual(expect.arrayContaining([
        expect.objectContaining({ state: 'QUARANTINED', route: expect.objectContaining({ status: 'OBSERVED' }), swaps: null,
          routeCost: { inputLamports: '1000000', minimumQuotedReturnLamports: '994005', routeCostLamports: '5995',
            evidence: 'INDICATIVE_ONLY', allInCostKnown: false, tradingAuthority: false } }),
        expect.objectContaining({ state: 'QUARANTINED', route: null, swaps: expect.objectContaining({ status: 'INCOMPLETE' }) }),
      ]));
      const expired = await runDualResearchPass(reader, NOW + 30_000, () => true, mintReader, { route, swaps });
      expect(expired.fast.result?.candidates[0]).toMatchObject({ routeObservation: { status: 'STALE', quote: null } });
      expect(route).toHaveBeenCalledTimes(1);
      expect(swaps).toHaveBeenCalledTimes(1);
      expect(all('SELECT id FROM orders')).toHaveLength(0);
    } finally { vi.useRealTimers(); closeDb(); }
  });

  it('keeps candidates with missing liquidity or sell counts visible without qualifying them for route research', async () => {
    freshDb(false);
    try {
      const withMissingSells = { ...pair, quoteAddress: WRAPPED_SOL_MINT, sells24h: null };
      const withMissingLiquidity = { ...withMissingSells, liquidityUsd: null, sells24h: 30,
        baseAddress: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' };
      market.dex = [withMissingSells, withMissingLiquidity];
      const mintReader = vi.fn(async (): Promise<MintObservation[]> => []);
      const route = vi.fn(async () => null);
      const reader = async (symbol: FuturesResearchSymbol) => snapshot(symbol);
      const status = await runDualResearchPass(reader, NOW, () => true, mintReader, { route });
      expect(mintReader).not.toHaveBeenCalled();
      expect(route).not.toHaveBeenCalled();
      const candidates = status.fast.result?.candidates;
      expect(candidates).toHaveLength(2);
      expect(candidates).toEqual(expect.arrayContaining([
        expect.objectContaining({ liquidityUsd: null, routeObservation: null, eligibleForAutomation: false,
          reasons: expect.arrayContaining(['pool liquidity: Liquidity observation unavailable']) }),
        expect.objectContaining({ routeObservation: null, eligibleForAutomation: false,
          reasons: expect.arrayContaining(['sell activity: 24h buy or sell count unavailable']) }),
      ]));
      expect(all('SELECT state,reason FROM flin_launch_candidates')).toEqual(Array(2).fill({
        state: 'QUARANTINED', reason: 'DEX_REQUIRED_OBSERVATIONS_UNAVAILABLE',
      }));
      expect(all('SELECT id FROM orders')).toHaveLength(0);
    } finally { closeDb(); }
  });

  it('drops completed FAST observations after its leader loses authority', async () => {
    freshDb(false);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      market.dex = [{ ...pair, quoteAddress: WRAPPED_SOL_MINT }];
      let current = true;
      const reader = vi.fn(async (symbol: FuturesResearchSymbol) => snapshot(symbol));
      const mintReader = async (): Promise<MintObservation[]> => [{ mintAddress: pair.baseAddress, commitment: 'finalized',
        slot: 100, checkedAt: NOW, program: 'SPL_TOKEN', status: 'MINT_CHECKS_PASSED', reasons: [] }];
      const route = async () => { current = false; return null; };
      const view = await runDualResearchPass(reader, NOW, () => current, mintReader, { route });
      expect(view.fast.result).toBeNull();
      expect(view.backgroundRunning).toBe(false);
      expect(reader).not.toHaveBeenCalled();
      expect(all('SELECT candidate_id FROM flin_launch_candidates')).toHaveLength(0);
    } finally { vi.useRealTimers(); closeDb(); }
  });

  it('does not persist a FAST cohort that expires during the mint read', async () => {
    freshDb(false);
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = NOW + 240_000 - 1;
    vi.setSystemTime(start);
    try {
      market.dex = [{ ...pair, quoteAddress: 'So11111111111111111111111111111111111111112' }];
      const state = await runDualResearchPass(async (symbol) => snapshot(symbol), start, () => true, async () => {
        vi.setSystemTime(start + 2);
        return [];
      });
      expect(state.fast).toMatchObject({ stale: true, launchIntake: { status: 'STALE_SOURCE' },
        result: { candidates: [], mintSourceStatus: 'NOT_CHECKED' } });
      expect(all('SELECT candidate_id FROM flin_launch_candidates')).toHaveLength(0);
    } finally { vi.useRealTimers(); closeDb(); }
  });

  it('bounds futures requests and rotates known supported symbols only', async () => {
    const reader = vi.fn(async (symbol: FuturesResearchSymbol) => snapshot(symbol));
    await runDualResearchPass(reader, NOW);
    await runDualResearchPass(reader, NOW + 60_000);
    expect(reader).toHaveBeenCalledTimes(1);
    const next = await runDualResearchPass(reader, NOW + 5 * 60_000);
    expect(next.deep.symbol).toBe('ETHUSDT');
    expect(reader).toHaveBeenCalledTimes(2);
    expect(FUTURES_RESEARCH_SYMBOLS).toContain(next.deep.symbol);
  });

  it('invalidates the existing health stream once, after each committed DEEP refresh, without carrying trading evidence', async () => {
    const poll = 5 * 60_000;
    const received: { payload: unknown; symbol: FuturesResearchSymbol | null; error: string | null }[] = [];
    const stop = telemetry.subscribe(event => {
      if (event.topic !== 'health' || typeof event.payload !== 'object' || event.payload === null ||
          !('type' in event.payload) || event.payload.type !== 'deep-research-refresh') return;
      const { deep } = dualResearchStatus(NOW);
      received.push({ payload: event.payload, symbol: deep.symbol, error: deep.error });
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      await runDualResearchPass(async symbol => snapshot(symbol), NOW);
      expect(received).toEqual([{ payload: { type: 'deep-research-refresh', instrumentId: 'futures:binance-usdm:BTCUSDT', at: NOW },
        symbol: 'BTCUSDT', error: null }]);
      await runDualResearchPass(async symbol => snapshot(symbol), NOW + 60_000);
      expect(received).toHaveLength(1);
      vi.setSystemTime(NOW + poll);
      await runDualResearchPass(async () => { throw new Error('PROVIDER_DOWN'); }, NOW + poll);
      expect(received[1]).toEqual({ payload: { type: 'deep-research-refresh', instrumentId: 'futures:binance-usdm:ETHUSDT', at: NOW + poll },
        symbol: 'ETHUSDT', error: 'PROVIDER_DOWN' });
      expect(received).toHaveLength(2);
    } finally { stop(); vi.useRealTimers(); }
  });

  it('retains one result per contract and isolates a failed refresh from the other instruments', async () => {
    const poll = 5 * 60_000;
    const reader = vi.fn(async (symbol: FuturesResearchSymbol, cutoff = NOW) => snapshot(symbol, cutoff));
    expect(dualResearchStatus(NOW).deepInstruments).toMatchObject(FUTURES_RESEARCH_SYMBOLS.map((symbol) => ({
      instrumentId: `futures:binance-usdm:${symbol}`, symbol, result: null, stale: true,
    })));
    await runDualResearchPass(reader, NOW);
    await runDualResearchPass(reader, NOW + poll);
    const ready = await runDualResearchPass(reader, NOW + 2 * poll);
    expect(reader.mock.calls.map(([symbol]) => symbol)).toEqual(FUTURES_RESEARCH_SYMBOLS);
    expect(ready.deepInstruments).toMatchObject(FUTURES_RESEARCH_SYMBOLS.map((symbol) => ({
      symbol, result: { symbol, tradingAuthority: false }, stale: false, error: null,
    })));

    reader.mockRejectedValueOnce(new Error('BTC unavailable'));
    const partial = await runDualResearchPass(reader, NOW + 3 * poll);
    expect(partial.deep).toMatchObject({ symbol: 'BTCUSDT', result: null, stale: true, error: 'BTC unavailable' });
    expect(partial.deepInstruments).toMatchObject([
      { symbol: 'BTCUSDT', attemptAt: NOW + 3 * poll, successAt: NOW, result: null, stale: true, consecutiveFailures: 1 },
      { symbol: 'ETHUSDT', attemptAt: NOW + poll, successAt: NOW + poll, result: { symbol: 'ETHUSDT' }, stale: false },
      { symbol: 'SOLUSDT', attemptAt: NOW + 2 * poll, successAt: NOW + 2 * poll, result: { symbol: 'SOLUSDT' }, stale: false },
    ]);
    expect(dualResearchStatus(NOW + 7 * poll).deepInstruments.every((instrument) => instrument.stale)).toBe(true);

    freshDb(false);
    try {
      const at = NOW + 3 * poll;
      const preflight = sessionPreflight({ running: false, role: 'STOPPED', startedAt: 0, lastTickerAt: 0,
        lastScanAt: 0, lastMonitorAt: 0, monitorFailing: false }, 'DEEP', 'PAPER', at);
      expect(preflight.checks).toContainEqual(expect.objectContaining({ id: 'market-data', status: 'PASS' }));
      expect(preflight.canRun).toBe(false);
    } finally { closeDb(); }
  });

  it('rejects wrong-symbol and future snapshots without poisoning another instrument', async () => {
    const poll = 5 * 60_000;
    await runDualResearchPass(async (symbol) => snapshot(symbol), NOW);
    await runDualResearchPass(async () => snapshot('BTCUSDT'), NOW + poll);
    const status = await runDualResearchPass(async (symbol) => snapshot(symbol, NOW + 2 * poll + 1), NOW + 2 * poll);
    expect(status.deepInstruments).toMatchObject([
      { symbol: 'BTCUSDT', stale: false, result: { symbol: 'BTCUSDT' } },
      { symbol: 'ETHUSDT', stale: true, error: 'FUTURES_SNAPSHOT_IDENTITY_MISMATCH', result: null },
      { symbol: 'SOLUSDT', stale: true, error: 'FUTURES_SNAPSHOT_IDENTITY_MISMATCH', result: null },
    ]);
    expect(dualResearchStatus(NOW - 1).deepInstruments.every((instrument) => instrument.stale)).toBe(true);
  });

  it('fails closed on provider outage, rather than reusing old DEEP plans', async () => {
    await runDualResearchPass(async (symbol) => snapshot(symbol), NOW);
    const broken = await runDualResearchPass(async () => { throw new Error('PROVIDER_DOWN'); }, NOW + 5 * 60_000);
    expect(broken.deep.result).toBeNull();
    expect(broken.deep.stale).toBe(true);
    expect(broken.deep.consecutiveFailures).toBe(1);
    expect(broken.deep.error).toContain('PROVIDER_DOWN');
    expect(broken.fast.result?.candidates).toHaveLength(0); // source is now over four minutes old
    expect(broken.fast.stale).toBe(true);
  });

  it('ignores concurrent passes, while the first provider request is in flight', async () => {
    let release!: (value: Snapshot) => void;
    const reader = vi.fn((_symbol: FuturesResearchSymbol) => new Promise<Snapshot>((resolve) => { release = resolve; }));
    const first = runDualResearchPass(reader, NOW);
    const second = await runDualResearchPass(reader, NOW);
    expect(second.backgroundRunning).toBe(true);
    expect(reader).toHaveBeenCalledTimes(1);
    release(snapshot('BTCUSDT'));
    expect((await first).backgroundRunning).toBe(false);
  });

  it('discards a completed provider request after its lease check fails', async () => {
    const at = NOW + 5 * 60_000;
    await runDualResearchPass(async (symbol) => snapshot(symbol), NOW);
    let release!: (value: Snapshot) => void;
    let stillLeader = true;
    const reader = vi.fn((_symbol: FuturesResearchSymbol) => new Promise<Snapshot>((resolve) => { release = resolve; }));
    const updates = vi.fn();
    const unsubscribe = telemetry.subscribe(event => {
      if (event.topic === 'health' && typeof event.payload === 'object' && event.payload !== null &&
          'type' in event.payload && event.payload.type === 'deep-research-refresh') updates(event.payload);
    });
    try {
      const pending = runDualResearchPass(reader, at, () => stillLeader);
      expect(reader).toHaveBeenCalledWith('ETHUSDT', at - 2000);
      stillLeader = false;
      release(snapshot('ETHUSDT', at - 2000));

      const status = await pending;
      expect(status.backgroundRunning).toBe(false);
      expect(status.deep).toMatchObject({ symbol: 'BTCUSDT', successAt: NOW, stale: false });
      expect(status.deepInstruments.find(({ symbol }) => symbol === 'ETHUSDT')).toMatchObject({
        attemptAt: 0, successAt: 0, stale: true, result: null,
      });
      expect(updates).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });
});

describe('authenticated background research status', () => {
  it('is protected, observable and cannot alter orders, fills or the financial ledger', async () => {
    freshDb(false);
    const app = await buildApp();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const anonymous = await app.inject({ url: '/api/choice/dual/status' });
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.headers['cache-control']).toBe('no-store');
      const setup = await app.inject({
        method: 'POST', url: '/api/auth/setup',
        payload: { password: 'dual runtime status owner' },
      });
      expect(setup.statusCode).toBe(200);
      const cookie = String(setup.headers['set-cookie']).split(';')[0];
      const reader = vi.fn(async (symbol: FuturesResearchSymbol) => snapshot(symbol));
      await runDualResearchPass(reader, NOW);
      const response = await app.inject({ url: '/api/choice/dual/status', headers: { cookie } });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toMatchObject({
        version: 'dual-runtime-v1', tradingAuthority: false,
        fast: { result: { lane: 'FAST_MEMECOIN', tradingAuthority: false } },
        deep: { result: { lane: 'DEEP_FUTURES', tradingAuthority: false,
          smcEvidence: { instrument: 'futures:binance-usdm:BTCUSDT', asOf: NOW,
            tradingAuthority: false, stance: 'ABSTAIN' } } },
        deepInstruments: [
          { symbol: 'BTCUSDT', instrumentId: 'futures:binance-usdm:BTCUSDT', result: { tradingAuthority: false } },
          { symbol: 'ETHUSDT', instrumentId: 'futures:binance-usdm:ETHUSDT', result: null },
          { symbol: 'SOLUSDT', instrumentId: 'futures:binance-usdm:SOLUSDT', result: null },
        ],
      });
      for (const table of ['orders', 'fills', 'positions', 'ledger_entries'])
        expect(all('SELECT * FROM ' + table)).toHaveLength(0);
      expect(dualResearchStatus(NOW).backgroundRunning).toBe(false);
    } finally {
      clock.mockRestore();
      await app.close();
      closeDb();
    }
  });
});
