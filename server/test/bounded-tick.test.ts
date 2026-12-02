// Bounded lane tick: the same lanes as the timers, protective first, entries only behind current protection.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { freshDb, seedInstrument } from './helpers.js';
import { market } from '../src/market/store.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { run } from '../src/db/db.js';
import { config } from '../src/config.js';
import { currentLease } from '../src/ops/lease.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { _resetWatchdog } from '../src/ops/readiness.js';
import { botStatus, ENGINE_LEASE, MAX_TICK_BUDGET_MS, runBoundedTick, startBot, stopBot, _test } from '../src/bot/bot.js';
import * as oms from '../src/exec/oms.js';

// Network lanes are replaced; lease, checkpoint, OMS and ledger writes are the real code.
const hooks = vi.hoisted(() => ({
  books: async (): Promise<void> => {},
  tickers: async (): Promise<void> => {},
  deep: vi.fn(async (): Promise<void> => {}),
  calls: [] as string[],
}));
vi.mock('../src/market/fabric.js', async (orig) => ({
  ...(await orig<object>()),
  ensureRules: async () => {},
  refreshTickers: async () => { hooks.calls.push('ticker'); await hooks.tickers(); },
  refreshBooks: async () => { hooks.calls.push('books'); await hooks.books(); },
  refreshDeep: async () => { hooks.calls.push('scan'); await hooks.deep(); },
  refreshBackground: async () => { hooks.calls.push('background'); },
}));
vi.mock('../src/ops/backup.js', async (orig) => ({ ...(await orig<object>()), maybeScheduledBackup: () => null }));
vi.mock('../src/whales/prints.js', async (orig) => ({ ...(await orig<object>()), scanPrints: async () => {} }));
vi.mock('../src/news/news.js', async (orig) => ({ ...(await orig<object>()), refreshNews: async () => 0 }));
vi.mock('../src/exec/oms.js', async (orig) => {
  const real = await orig<typeof import('../src/exec/oms.js')>();
  return { ...real, monitorPositions: vi.fn((...args: Parameters<typeof real.monitorPositions>) => { hooks.calls.push('protection'); return real.monitorPositions(...args); }) };
});

const steal = () => run('UPDATE runtime_leases SET holder=?, expires_at=? WHERE name=?', 'other-host:1:x', Date.now() + 600_000, ENGINE_LEASE);
const statusOf = (report: Awaited<ReturnType<typeof runBoundedTick>>) =>
  Object.fromEntries(report.lanes.map(({ lane, status, reason }) => [lane, reason ? `${status}:${reason}` : status]));

describe('bounded lane tick', () => {
  const wasOffline = config.offline;
  beforeEach(() => {
    freshDb(); market.reset(); seedInstrument('ETHUSDT', { seed: 2 });
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    stopBot(); _test.resetTakeoverRefusal(); _resetWatchdog();
    Object.assign(botStatus, { lastError: null, lastMonitorAt: 0, lastTickerAt: 0, monitorFailing: false });
    hooks.books = async () => {}; hooks.tickers = async () => {}; hooks.deep.mockClear(); hooks.calls = [];
    vi.mocked(oms.monitorPositions).mockClear();
  });
  afterEach(() => { stopBot(); vi.useRealTimers(); (config as any).offline = wasOffline; });

  it('attaches a stopped engine and runs every lane once, protective lanes first', async () => {
    const report = await runBoundedTick(30_000);
    expect(report.role).toBe('LEADER');
    expect(statusOf(report)).toEqual({ positionBooks: 'COMPLETED', protection: 'COMPLETED', ticker: 'COMPLETED', scan: 'COMPLETED', background: 'COMPLETED' });
    expect(report.protectionCurrent).toBe(true);
    expect(hooks.calls.slice(0, 4)).toEqual(['books', 'protection', 'ticker', 'scan']);
    expect(laneCheckpoint('protection')).toMatchObject({ state: 'COMPLETED' });
    expect(botStatus.lastMonitorAt).toBeGreaterThan(0);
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
    steal(); hooks.calls = []; vi.mocked(oms.monitorPositions).mockClear();
    const report = await runBoundedTick(30_000);
    expect(report.role).toBe('STANDBY');
    expect(report.protectionCurrent).toBe(false);
    expect(report.lanes.every(({ status, reason }) => status === 'SKIPPED' && ['STANDBY', 'PROTECTION_NOT_CURRENT'].includes(reason!))).toBe(true);
    expect(oms.monitorPositions).not.toHaveBeenCalled();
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
    expect(hooks.deep).not.toHaveBeenCalled();
  });

  it('never skips protection for budget, and starts no entry or background lane once the budget is spent', async () => {
    hooks.books = () => new Promise<void>(resolve => setTimeout(resolve, 30));
    const report = await runBoundedTick(5);
    expect(statusOf(report)).toEqual({
      positionBooks: 'COMPLETED', protection: 'COMPLETED', ticker: 'SKIPPED:BUDGET_EXHAUSTED',
      scan: 'SKIPPED:BUDGET_EXHAUSTED', background: 'SKIPPED:BUDGET_EXHAUSTED',
    });
    expect(report.protectionCurrent).toBe(true);
    expect(hooks.deep).not.toHaveBeenCalled();
  });

  it('does not scan on a ticker failure', async () => {
    hooks.tickers = async () => { throw new Error('synthetic ticker outage'); };
    const report = await runBoundedTick(30_000);
    expect(statusOf(report)).toMatchObject({ protection: 'COMPLETED', ticker: 'FAILED:synthetic ticker outage', scan: 'SKIPPED:TICKER_NOT_CURRENT' });
    expect(hooks.deep).not.toHaveBeenCalled();
  });

  it('rejects invalid budgets and refuses to run beside the perpetual timers', async () => {
    for (const budget of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_TICK_BUDGET_MS + 1])
      await expect(runBoundedTick(budget)).rejects.toThrow('INVALID_TICK_BUDGET');
    (config as any).offline = false;
    startBot();
    await expect(runBoundedTick(30_000)).rejects.toThrow('BOUNDED_TICK_TIMERS_ACTIVE');
  });
});
