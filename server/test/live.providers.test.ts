import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { login, setupOwner, validSession } from '../src/api/auth.js';
import { config } from '../src/config.js';
import { updateControl } from '../src/core/mode.js';
import { closeDb } from '../src/db/db.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { paperFillEvents } from '../src/exec/fillEvents.js';
import { closePosition, monitorPositions, protectPositions, submitEntry } from '../src/exec/oms.js';
import { listJournal } from '../src/journal/journal.js';
import { STRATEGIES } from '../src/lab/strategies.js';
import { refreshBooks, refreshDeep, refreshRules, refreshTickers } from '../src/market/fabric.js';
import { bookFreshForExecution } from '../src/market/quality.js';
import { market } from '../src/market/store.js';
import { authorizePaperSpotSession, finishDurableClose, requestPaperSpotClose } from '../src/ops/durableSession.js';
import { takeoverIntegrity } from '../src/ops/integrity.js';
import { claimLaneCheckpoint, finishLaneCheckpoint, laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { reconcile } from '../src/portfolio/calendar.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { verifyStepUp } from '../src/security/stepUp.js';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument } from './helpers.js';

/** Opt-in live integration test: MIA_LIVE_TESTS=1 npx vitest run test/live.providers.test.ts */
const LIVE = process.env.MIA_LIVE_TESTS === '1';
const SYMBOL = 'BTCUSDT';
const INSTRUMENT = `crypto:binance:${SYMBOL}`;

describe.skipIf(!LIVE)('live providers (read-only)', () => {
  const originalOffline = config.offline;
  beforeEach(() => { config.offline = false; });
  afterEach(() => { config.offline = originalOffline; });

  it('fetches real data from every key-free provider', async () => {
    const binance = await import('../src/providers/binance.js');
    const coinbase = await import('../src/providers/coinbase.js');
    const kraken = await import('../src/providers/kraken.js');
    const cg = await import('../src/providers/coingecko.js');
    const dex = await import('../src/providers/dexscreener.js');
    const fx = await import('../src/providers/frankfurter.js');
    const news = await import('../src/providers/googlenews.js');
    const t = await binance.tickers24h(); expect(t.length).toBeGreaterThan(100);
    const k = await binance.klines('BTCUSDT', '1h', 5); expect(k).toHaveLength(5);
    const b = await binance.depth('BTCUSDT', 20); expect(b.bids[0][0]).toBeLessThan(b.asks[0][0]);
    const a = await binance.aggTrades('BTCUSDT', 10); expect(a.length).toBe(10);
    const cq = await coinbase.ticker('BTC-USD'); expect(cq.price).toBeGreaterThan(0);
    const kq = await kraken.tickers(['XBTUSD', 'ETHUSD']); expect(kq.XBTUSD.price).toBeGreaterThan(0);
    expect(Math.abs(kq.XBTUSD.price - cq.price) / cq.price).toBeLessThan(0.02);
    const m = await cg.markets(10); expect(m[0].symbol).toBe('BTC');
    const dp = await dex.latestTokenPairs(10); expect(Array.isArray(dp)).toBe(true);
    const f = await fx.fxSeries(30); expect(f.find((x) => x.pair === 'EURUSD')!.rate).toBeGreaterThan(0.5);
    const n = await news.searchNews('bitcoin'); expect(n.length).toBeGreaterThan(0);
  }, 90_000);
});

function fixtureProposal(price: number): DecisionReport {
  const strategy = STRATEGIES.find(({ id }) => id === 'trend_pullback')!;
  return {
    id: 'dec_provider_book_fixture', candidateId: 'candidate_provider_book_fixture', traceId: 'trace_provider_book_fixture',
    createdAt: new Date().toISOString(), asset: SYMBOL, instrumentId: INSTRUMENT, market: 'crypto', venue: 'binance',
    direction: 'LONG', strategy: { id: strategy.id, version: strategy.version }, regime: 'TREND_UP',
    reason: 'Synthetic trade proposal for testing simulator settlement', supportingEvidence: [], opposingEvidence: [],
    entryCondition: 'Current BTCUSDT order book', invalidation: 'Fixture stop', entryRef: price, stopLoss: price * 0.98,
    takeProfit: [{ price: price * 1.03, fraction: 1, r: 1.5 }], positionSize: null,
    expectedCosts: { feesUsd: null, spreadBps: null, slippageBps: null, costR: null, funding: 'N/A (spot)' },
    riskAssessment: [], missingInformation: [], dataFreshness: { quoteAgeMs: null, candleAgeMs: null, bookAgeMs: null, status: 'FIXTURE' },
    opportunity: { score: 70, version: 'fixture', factors: [], missing: [] },
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.6, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    risk: null, decision: 'PAPER_TRADE', finalDecision: 'ENTER', steps: [], indicators: [],
    disclaimer: 'Synthetic decision and qualification fixtures. Execution uses the supplied public-book response.',
  };
}

/** Use the online admission path against a disposable PAPER database even when the market transport is mocked. */
async function verifyPaperBookRoundTrip(loadMarket: () => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'mia-paper-book-'));
  const original = { offline: config.offline, telegramBotToken: config.telegramBotToken };
  try {
    config.offline = false;
    config.telegramBotToken = '';
    freshDb(true, join(dir, 'paper.sqlite'));
    market.reset();
    const password = 'isolated paper book owner';
    const client = 'paper-book-test';
    setupOwner(password);
    const ownerSession = login(password, client);
    acceptPolicy('owner', DEFAULT_POLICY);
    updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);

    await loadMarket();
    const previousBook = market.deep.get(INSTRUMENT)?.book;
    await refreshBooks([INSTRUMENT]);
    const book = market.deep.get(INSTRUMENT)?.book;
    expect(book, 'Expected a new Binance Spot depth response').not.toBe(previousBook);
    expect(book?.lastUpdateId).toBeTypeOf('number');
    expect(bookFreshForExecution(book)).toBe(true);
    const px = market.price(INSTRUMENT);
    if (!px) throw new Error('Expected a fresh BTCUSDT quote');

    const fence = acquireOrRenewLease('engine', client, 60_000);
    if (!fence) throw new Error('Expected the disposable engine lease');
    const integrity = takeoverIntegrity();
    expect(integrity.ok, JSON.stringify(integrity.checks)).toBe(true);
    storeIntegrityResult(integrity, 'takeover', Date.now(), fence);
    const monitor = claimLaneCheckpoint('protection', fence);
    if (!monitor) throw new Error('Expected the engine protection checkpoint');
    monitorPositions(undefined, fence);
    expect(finishLaneCheckpoint(monitor, 'COMPLETED')).toBe(true);
    const lastMonitorAt = laneCheckpoint('protection')?.finished_at;
    if (lastMonitorAt == null) throw new Error('Expected the completed protection timestamp');

    expect(submitEntry(fixtureProposal(px.price), 'bot', undefined, fence)).toEqual({ ok: false, reason: 'PAPER_SPOT_SESSION_REQUIRED' });
    expect(validSession(ownerSession)).toBe(true);
    verifyStepUp({ password }, client);
    const session = authorizePaperSpotSession({
      running: true, role: 'LEADER', instanceId: fence.holder, startedAt: fence.acquired_at,
      lastTickerAt: px.ts, lastScanAt: 0, lastMonitorAt, monitorFailing: false,
    }, fence, { capitalCeiling: 5_000, durationHours: 24, authorizedBy: 'owner:passphrase' });
    expect(session).toMatchObject({ state: 'RUNNING', environment: 'PAPER', lease_epoch: fence.epoch });

    const report = seedFixtureEntryEvidence(fixtureProposal(px.price));
    expect(submitEntry(report, 'bot')).toEqual({ ok: false, reason: 'STALE_OR_LOST_ENGINE_FENCE' });
    const entry = submitEntry(report, 'bot', undefined, fence);
    expect(entry.ok, entry.reason).toBe(true);
    const positions = openPositions();
    expect(positions).toHaveLength(1);
    const [position] = positions;
    expect(position).toMatchObject({ id: entry.positionId, account: PAPER_ACCOUNT });
    expect(position.entry_price).toBeGreaterThanOrEqual(px.ask);
    expect(position.entry_price / px.ask - 1).toBeLessThan(0.001);
    expect(protectPositions()).toMatchObject({ state: 'CONFIRMED', positions: [{ positionId: position.id, protected: true }] });

    expect(requestPaperSpotClose()).toMatchObject({ state: 'CLOSING_DRAINING_ENTRIES' });
    expect(closePosition('owner', position.id)).toMatchObject({ closed: true });
    expect(finishDurableClose(undefined, fence)).toMatchObject({ state: 'CLOSED' });
    expect(openPositions()).toHaveLength(0);
    expect(listJournal()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'FILL', ref: position.id, detail: expect.objectContaining({ fill: expect.objectContaining({ basis: 'BOOK' }) }) }),
      expect.objectContaining({ kind: 'EXIT', ref: position.id, detail: expect.objectContaining({ fill: expect.objectContaining({ basis: 'BOOK' }) }) }),
    ]));
    expect(paperFillEvents(0, 10).events).toMatchObject([
      { environment: 'PAPER', payload: { side: 'BUY', positionId: position.id, sessionEvidence: {
        sessionId: session.session_id, sessionVersion: session.version, fencingEpoch: session.fence_epoch,
      } } },
      { environment: 'PAPER', payload: { side: 'SELL', positionId: position.id, closed: true } },
    ]);
    const reconciled = reconcile();
    expect(reconciled.ok, reconciled.detail).toBe(true);
    expect(reconciled.positionsRealized).toBeLessThan(0); // Fixed book for both fills. Fees and spread reduce paper cash.
  } finally {
    Object.assign(config, original);
    closeDb();
    market.reset();
    rmSync(dir, { recursive: true, force: true });
  }
}

it('rehearses the same fenced PAPER round trip offline against a mocked public depth response', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 0, 1, 1, 1));
  const transport = vi.fn(async (input: string | URL, request: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe('https://data-api.binance.vision');
    expect(url.pathname).toBe('/api/v3/depth');
    expect(url.searchParams.get('symbol')).toBe(SYMBOL);
    expect(request.method ?? 'GET').toBe('GET');
    const headers = new Headers(request.headers);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('x-mbx-apikey')).toBe(false);
    const book = market.deep.get(INSTRUMENT)?.book;
    if (!book) throw new Error('Expected synthetic depth for the mock response');
    return Response.json({ lastUpdateId: 42, bids: book.bids.map(level => level.map(String)), asks: book.asks.map(level => level.map(String)) });
  });
  vi.stubGlobal('fetch', transport);
  try {
    await verifyPaperBookRoundTrip(() => { seedInstrument(SYMBOL); });
    expect(transport).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

describe.skipIf(!LIVE)('live paper execution (real order book, simulated fills)', () => {
  it('enters and exits BTCUSDT against the live Binance book and reconciles', async () => {
    await verifyPaperBookRoundTrip(async () => {
      await refreshRules();
      await refreshTickers();
      await refreshDeep([INSTRUMENT]);
      await refreshTickers(); // Keep the quote fresh after candle and cross-venue requests.
    });
  }, 90_000);
});
