import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { login, setupOwner, validSession } from '../src/api/auth.js';
import { config } from '../src/config.js';
import { updateControl } from '../src/core/mode.js';
import { closeDb } from '../src/db/db.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { paperFillEvents } from '../src/exec/fillEvents.js';
import { closePosition, monitorPositions, protectPositions, submitEntry } from '../src/exec/oms.js';
import { listJournal } from '../src/journal/journal.js';
import { STRATEGIES } from '../src/lab/strategies.js';
import { refreshBooks } from '../src/market/fabric.js';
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
import { freshDb } from './helpers.js';

export const PAPER_BOOK_SYMBOL = 'BTCUSDT';
export const PAPER_BOOK_INSTRUMENT = `crypto:binance:${PAPER_BOOK_SYMBOL}`;

function fixtureProposal(price: number): DecisionReport {
  const strategy = STRATEGIES.find(({ id }) => id === 'trend_pullback')!;
  return {
    id: 'dec_provider_book_fixture', candidateId: 'candidate_provider_book_fixture', traceId: 'trace_provider_book_fixture',
    createdAt: new Date().toISOString(), asset: PAPER_BOOK_SYMBOL, instrumentId: PAPER_BOOK_INSTRUMENT, market: 'crypto', venue: 'binance',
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
export async function verifyPaperBookRoundTrip(loadMarket: () => void | Promise<void>) {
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
    const previousBook = market.deep.get(PAPER_BOOK_INSTRUMENT)?.book;
    await refreshBooks([PAPER_BOOK_INSTRUMENT]);
    const book = market.deep.get(PAPER_BOOK_INSTRUMENT)?.book;
    expect(book, 'Expected a new Binance Spot depth response').not.toBe(previousBook);
    expect(book?.lastUpdateId).toBeTypeOf('number');
    expect(bookFreshForExecution(book)).toBe(true);
    const px = market.price(PAPER_BOOK_INSTRUMENT);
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
