// Bounded lane tick: the same lanes as the timers, protective first, entries only behind current protection.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument, setBook } from './helpers.js';
import { market } from '../src/market/store.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { run } from '../src/db/db.js';
import { config } from '../src/config.js';
import { acquireOrRenewLease, currentLease } from '../src/ops/lease.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import * as checkpoints from '../src/ops/laneCheckpoint.js';
import { protectionMaxAgeMs } from '../src/ops/protectionHealth.js';
import { _resetWatchdog } from '../src/ops/readiness.js';
import { attachBoundedRuntime, botStatus, drainBot, ENGINE_LEASE, MAX_TICK_BUDGET_MS, runBoundedTick, startBot, stopBot, _test } from '../src/bot/bot.js';
import * as oms from '../src/exec/oms.js';
import * as scanner from '../src/market/scanner.js';
import type { DecisionReport } from '../src/decision/engine.js';

// Network lanes are replaced; lease, checkpoint, OMS and ledger writes are the real code.
const hooks = vi.hoisted(() => ({
  books: async (): Promise<void> => {},
  tickers: async (): Promise<void> => {},
  deep: async (): Promise<void> => {},
  background: async (): Promise<void> => {},
  calls: [] as string[],
}));
vi.mock('../src/market/fabric.js', async (orig) => ({
  ...(await orig<object>()),
  ensureRules: async () => {},
  refreshTickers: async () => { hooks.calls.push('ticker'); await hooks.tickers(); },
  refreshBooks: async () => { hooks.calls.push('books'); await hooks.books(); },
  refreshDeep: async () => { hooks.calls.push('scan'); await hooks.deep(); },
  refreshBackground: async () => { hooks.calls.push('background'); await hooks.background(); },
}));
vi.mock('../src/ops/backup.js', async (orig) => ({ ...(await orig<object>()), maybeScheduledBackup: () => null }));
vi.mock('../src/whales/prints.js', async (orig) => ({ ...(await orig<object>()), scanPrints: async () => {} }));
vi.mock('../src/news/news.js', async (orig) => ({ ...(await orig<object>()), refreshNews: async () => 0 }));
vi.mock('../src/exec/oms.js', async (orig) => {
  const real = await orig<typeof import('../src/exec/oms.js')>();
  return { ...real, monitorPositions: vi.fn((...args: Parameters<typeof real.monitorPositions>) => { hooks.calls.push('protection'); return real.monitorPositions(...args); }) };
});
vi.mock('../src/market/scanner.js', async (orig) => {
  const real = await orig<typeof import('../src/market/scanner.js')>();
  return { ...real, scanOnce: vi.fn(real.scanOnce) };
});
vi.mock('../src/ops/laneCheckpoint.js', async (orig) => {
  const real = await orig<typeof import('../src/ops/laneCheckpoint.js')>();
  return { ...real, finishLaneCheckpoint: vi.fn(real.finishLaneCheckpoint) };
});

const steal = () => run('UPDATE runtime_leases SET holder=?, expires_at=? WHERE name=?', 'other-host:1:x', Date.now() + 600_000, ENGINE_LEASE);
const statusOf = (report: Awaited<ReturnType<typeof runBoundedTick>>) =>
  Object.fromEntries(report.lanes.map(({ lane, status, reason }) => [lane, reason ? `${status}:${reason}` : status]));
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
function entry(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr', asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}

describe('bounded lane tick', () => {
  const wasOffline = config.offline;
  let id = ''; let last = 0;
  beforeEach(() => {
    freshDb(); market.reset(); ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    stopBot(); _test.resetTakeoverRefusal(); _resetWatchdog();
    Object.assign(botStatus, { lastError: null, lastMonitorAt: 0, lastTickerAt: 0, monitorFailing: false });
    hooks.books = async () => {}; hooks.tickers = async () => {}; hooks.deep = async () => {}; hooks.background = async () => {}; hooks.calls = [];
    vi.mocked(oms.monitorPositions).mockClear(); vi.mocked(scanner.scanOnce).mockClear();
    vi.mocked(checkpoints.finishLaneCheckpoint).mockClear();
    attachBoundedRuntime();
  });
  afterEach(async () => {
    vi.useRealTimers();
    // The timer-mode case starts lanes immediately. Finish them before a
    // shuffled successor replaces the database and attaches a bounded runner.
    try { expect(await drainBot(5_000)).toBe(true); }
    finally { (config as any).offline = wasOffline; }
  });

  it('runs every lane once, protective lanes first', async () => {
    const report = await runBoundedTick(30_000);
    expect(report.role).toBe('LEADER');
    expect(statusOf(report)).toEqual({ positionBooks: 'COMPLETED', protection: 'COMPLETED', ticker: 'COMPLETED', scan: 'COMPLETED', background: 'COMPLETED' });
    expect(report.protectionCurrent).toBe(true);
    expect(hooks.calls.slice(0, 4)).toEqual(['books', 'protection', 'ticker', 'scan']);
    expect(scanner.scanOnce).toHaveBeenCalledTimes(1);
    expect(laneCheckpoint('protection')).toMatchObject({ state: 'COMPLETED' });
    expect(botStatus).toMatchObject({ boundedMode: true, lastBoundedTickAt: expect.any(Number) });
  });

  it('keeps one lease generation across ticks, so no takeover recovery runs between them', async () => {
    await runBoundedTick(30_000);
    const first = currentLease(ENGINE_LEASE)!;
    const second = await runBoundedTick(30_000);
    expect(currentLease(ENGINE_LEASE)).toMatchObject({ holder: first.holder, epoch: first.epoch, acquired_at: first.acquired_at });
    expect(second.protectionCurrent).toBe(true);
  });

  it('runs nothing on standby when another holder owns the engine', async () => {
    await runBoundedTick(30_000);
    steal(); hooks.calls = []; vi.mocked(oms.monitorPositions).mockClear(); vi.mocked(scanner.scanOnce).mockClear();
    const report = await runBoundedTick(30_000);
    expect(report.role).toBe('STANDBY');
    expect(report.protectionCurrent).toBe(false);
    expect(report.lanes.every(({ status, reason }) => status === 'SKIPPED' && ['STANDBY', 'PROTECTION_NOT_CURRENT'].includes(reason!))).toBe(true);
    expect(oms.monitorPositions).not.toHaveBeenCalled();
    expect(scanner.scanOnce).not.toHaveBeenCalled();
    expect(hooks.calls).toEqual([]);
  });

  it('never reaches the entry lanes when protection fails, but keeps background maintenance', async () => {
    vi.mocked(oms.monitorPositions).mockImplementationOnce(() => { throw new Error('synthetic protection fault'); });
    const report = await runBoundedTick(30_000);
    expect(statusOf(report)).toMatchObject({
      protection: 'FAILED:synthetic protection fault', ticker: 'SKIPPED:PROTECTION_NOT_CURRENT',
      scan: 'SKIPPED:PROTECTION_NOT_CURRENT', background: 'COMPLETED',
    });
    expect(report.protectionCurrent).toBe(false);
    expect(botStatus.monitorFailing).toBe(true);
    expect(scanner.scanOnce).not.toHaveBeenCalled();
  });

  it('treats a protection pass whose durable checkpoint cannot complete as not current', async () => {
    const real = vi.mocked(checkpoints.finishLaneCheckpoint).getMockImplementation()!;
    vi.mocked(checkpoints.finishLaneCheckpoint).mockImplementation((claim, result) => claim.lane === 'protection' && result === 'COMPLETED' ? false : real(claim, result));
    try {
      const report = await runBoundedTick(30_000);
      expect(statusOf(report)).toMatchObject({ protection: 'FAILED:lane checkpoint completion unavailable', scan: 'SKIPPED:PROTECTION_NOT_CURRENT' });
      expect(scanner.scanOnce).not.toHaveBeenCalled();
    } finally { vi.mocked(checkpoints.finishLaneCheckpoint).mockImplementation(real); }
  });

  it('re-checks protection right before the scan: a new lease generation or a stale heartbeat stops entries', async () => {
    hooks.tickers = async () => { run('UPDATE runtime_leases SET epoch=epoch+1 WHERE name=?', ENGINE_LEASE); };
    const replaced = await runBoundedTick(30_000);
    expect(statusOf(replaced)).toMatchObject({ protection: 'COMPLETED', scan: 'SKIPPED:PROTECTION_NOT_CURRENT' });
    expect(replaced.protectionCurrent).toBe(false);
    expect(scanner.scanOnce).not.toHaveBeenCalled();

    stopBot(); attachBoundedRuntime(); vi.mocked(scanner.scanOnce).mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now());
    hooks.tickers = async () => { vi.setSystemTime(Date.now() + protectionMaxAgeMs() + 1); };
    const stale = await runBoundedTick(30_000);
    expect(statusOf(stale)).toMatchObject({ protection: 'COMPLETED', scan: 'SKIPPED:PROTECTION_NOT_CURRENT' });
    expect(stale.protectionCurrent).toBe(false);
    expect(scanner.scanOnce).not.toHaveBeenCalled();
  });

  it('reports expired protection at return after a completed background lane', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    hooks.background = async () => {
      const lease = currentLease(ENGINE_LEASE)!;
      const elapsed = protectionMaxAgeMs() + 1;
      expect(acquireOrRenewLease(ENGINE_LEASE, lease.holder, elapsed + 10_000)).toMatchObject({ epoch: lease.epoch });
      vi.setSystemTime(Date.now() + elapsed);
    };
    const report = await runBoundedTick(30_000);
    expect(statusOf(report)).toMatchObject({ protection: 'COMPLETED', scan: 'COMPLETED', background: 'COMPLETED' });
    expect(report.protectionCurrent).toBe(false);
  });

  it('never skips protection for budget, and starts no entry or background lane once the budget is spent', async () => {
    hooks.books = () => new Promise<void>(resolve => setTimeout(resolve, 30));
    const report = await runBoundedTick(5);
    expect(statusOf(report)).toEqual({
      positionBooks: 'COMPLETED', protection: 'COMPLETED', ticker: 'SKIPPED:BUDGET_EXHAUSTED',
      scan: 'SKIPPED:BUDGET_EXHAUSTED', background: 'SKIPPED:BUDGET_EXHAUSTED',
    });
    expect(report.protectionCurrent).toBe(true);
    expect(scanner.scanOnce).not.toHaveBeenCalled();
  });

  it('does not scan on a ticker failure', async () => {
    hooks.tickers = async () => { throw new Error('synthetic ticker outage'); };
    const report = await runBoundedTick(30_000);
    expect(statusOf(report)).toMatchObject({ protection: 'COMPLETED', ticker: 'FAILED:synthetic ticker outage', scan: 'SKIPPED:TICKER_NOT_CURRENT' });
    expect(scanner.scanOnce).not.toHaveBeenCalled();
  });

  it('defers a settlement rescan to the tick instead of starting a scan outside its gates', async () => {
    await runBoundedTick(30_000);
    expect(oms.submitEntry(entry(id, last), 'bot').ok).toBe(true);
    setBook(id, last * 0.96); // through the stop: protection settles the position
    const rescans = botStatus.settlementRescans;
    vi.mocked(scanner.scanOnce).mockClear();
    const report = await runBoundedTick(30_000);
    await settle();
    expect(openPositions()).toHaveLength(0);
    expect(botStatus.settlementRescans).toBe(rescans);
    expect(statusOf(report)).toMatchObject({ protection: 'COMPLETED', scan: 'COMPLETED' });
    expect(scanner.scanOnce).toHaveBeenCalledTimes(1); // only the tick's own gated scan
  });

  it('requires an explicit attach, and never re-attaches after an integrity takeover refusal', async () => {
    stopBot();
    await expect(runBoundedTick(30_000)).rejects.toThrow('BOUNDED_TICK_NOT_ATTACHED');
    _test.markTakeoverRefused();
    expect(() => attachBoundedRuntime()).toThrow('BOUNDED_ATTACH_REFUSED_AFTER_INTEGRITY_FAILURE');
    await expect(runBoundedTick(30_000)).rejects.toThrow('BOUNDED_TICK_NOT_ATTACHED');
    expect(oms.monitorPositions).not.toHaveBeenCalled();
  });

  it('rejects overlapping ticks, invalid budgets, a timer start in bounded mode, and attaching beside the timers', async () => {
    let release!: () => void;
    hooks.books = () => new Promise<void>(resolve => { release = resolve; });
    const first = runBoundedTick(30_000);
    try { await expect(runBoundedTick(30_000)).rejects.toThrow('BOUNDED_TICK_IN_FLIGHT'); }
    finally {
      // The timer-mode startup below also refreshes books; hold only the bounded tick.
      hooks.books = async () => {};
      release();
      await first;
    }
    for (const budget of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_TICK_BUDGET_MS + 1])
      await expect(runBoundedTick(budget)).rejects.toThrow('INVALID_TICK_BUDGET');
    expect(() => startBot()).toThrow('BOUNDED_MODE_ACTIVE');
    stopBot();
    (config as any).offline = false;
    startBot();
    expect(() => attachBoundedRuntime()).toThrow('BOUNDED_ATTACH_ENGINE_ALREADY_RUNNING');
    await expect(runBoundedTick(30_000)).rejects.toThrow('BOUNDED_TICK_TIMERS_ACTIVE');
  });
});
