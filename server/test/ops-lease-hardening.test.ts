import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { freshDb, seedInstrument, setBook } from './helpers.js';
import { market } from '../src/market/store.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { fillEvidenceMismatches, reconcile } from '../src/portfolio/calendar.js';
import { all, get, getDb, run } from '../src/db/db.js';
import { config } from '../src/config.js';
import { currentLease, tryAcquireLease } from '../src/ops/lease.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { durableSessionStatus } from '../src/ops/durableSession.js';
import { BRAINOS_SESSION_ID } from '../src/ops/paperSpotEntry.js';
import { readiness, protectionIntervalMs, _resetWatchdog } from '../src/ops/readiness.js';
import { protectionMaxAgeMs } from '../src/ops/protectionHealth.js';
import { botStatus, botStatusView, startBot, stopBot, drainBot, ENGINE_LEASE, SETTLEMENT_RESCAN_MIN_MS, engineLeaseTtlMs, _test } from '../src/bot/bot.js';
import * as lab from '../src/lab/lab.js';
import * as oms from '../src/exec/oms.js';
import * as forecastVerifier from '../src/ditas/forecastVerifier.js';
import { internalProcessOverview, REFLECTION_STALL_AFTER_MS } from '../src/knowledge/cognitive/internalProcesses.js';
import { performance } from 'node:perf_hooks';
import { setCrashHook } from '../src/exec/crashpoint.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { takeoverIntegrity } from '../src/ops/integrity.js';
import { refreshRuntimeIntegrity, runtimeIntegrityStatus, storeIntegrityResult, RUNTIME_INTEGRITY_INTERVAL_MS, RUNTIME_INTEGRITY_KEY } from '../src/ops/runtimeIntegrity.js';

// Network lanes are replaced; everything that writes (OMS, ledger, lease, journal) is the real code.
const hooks = vi.hoisted(() => ({
  duringAwait: (): void => {},
  tickers: async (): Promise<void> => {},
  books: async (): Promise<void> => {},
  deep: async (): Promise<void> => {},
}));
vi.mock('../src/market/fabric.js', async (orig) => ({
  ...(await orig<object>()),
  ensureRules: async () => {},
  refreshTickers: async () => { hooks.duringAwait(); await hooks.tickers(); },
  refreshBooks: () => hooks.books(),
  refreshDeep: () => hooks.deep(),
  refreshBackground: async () => { hooks.duringAwait(); },
}));
vi.mock('../src/ops/backup.js', async (orig) => ({ ...(await orig<object>()), maybeScheduledBackup: () => null }));
vi.mock('../src/whales/prints.js', async (orig) => ({ ...(await orig<object>()), scanPrints: async () => {} }));
vi.mock('../src/news/news.js', async (orig) => ({ ...(await orig<object>()), refreshNews: async () => 0 }));
vi.mock('../src/lab/lab.js', async (orig) => { const real = await orig<typeof import('../src/lab/lab.js')>(); return { ...real, checkStrategyHealth: vi.fn(real.checkStrategyHealth) }; });
vi.mock('../src/exec/oms.js', async (orig) => { const real = await orig<typeof import('../src/exec/oms.js')>(); return { ...real, monitorPositions: vi.fn(real.monitorPositions), submitEntry: vi.fn(real.submitEntry) }; });

vi.mock('../src/ditas/forecastVerifier.js', async (orig) => {
  const real = await orig<typeof import('../src/ditas/forecastVerifier.js')>();
  return { ...real, verifyDueForecasts: vi.fn(real.verifyDueForecasts) };
});

function report(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr', asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}
const steal = () => run('UPDATE runtime_leases SET holder=?, expires_at=? WHERE name=?', 'other-host:1:x', Date.now() + 600_000, ENGINE_LEASE);
const count = (t: string) => get<{ n: number }>(`SELECT COUNT(*) n FROM ${t}`)!.n;
const settleScan = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('engine lease hardening (additive to holdEngine)', () => {
  let id = ''; let last = 0;
  const wasOffline = config.offline;
  beforeEach(() => {
    freshDb(); market.reset(); ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    Object.assign(botStatus, { running: true, role: 'STOPPED', lastError: null, lastMonitorAt: 0, lastTickerAt: 0,
      lastSettlementRescanAt: 0, monitorFailing: false, startedAt: Date.now() });
    hooks.duringAwait = () => {};
    hooks.tickers = async () => {};
    hooks.books = async () => {};
    hooks.deep = async () => {};
    vi.mocked(oms.monitorPositions).mockClear(); vi.mocked(oms.submitEntry).mockClear(); vi.mocked(lab.checkStrategyHealth).mockClear(); vi.mocked(forecastVerifier.verifyDueForecasts).mockClear(); _resetWatchdog();
  });
  afterEach(() => { stopBot(); setCrashHook(null); vi.useRealTimers(); _test.resetTakeoverRefusal(); (config as any).offline = wasOffline; });

  it('checkpoints PAPER risk baselines from the leader protection lane independently of dashboard reads', async () => {
    const key = `marks2:${PAPER_ACCOUNT}`;
    const checkpoint = () => get<{ value: string }>('SELECT value FROM settings WHERE key=?', key);
    expect(checkpoint()).toBeUndefined();
    await _test.protectionLane();
    const before = checkpoint();
    expect(before).toBeDefined();
    expect(JSON.parse(before!.value)).toMatchObject({ sodPerf: 0, sowPerf: 0, hwmPerf: 0 });

    expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
    setBook(id, last * 1.02);
    const equity = botStatusView().equity;
    expect(equity).toBeGreaterThan(10_000);
    expect(checkpoint()).toEqual(before);
    await _test.protectionLane();
    const updated = JSON.parse(checkpoint()!.value);
    expect(updated).toMatchObject({ sodPerf: 0, sowPerf: 0 });
    expect(updated.hwmPerf).toBeCloseTo(equity - 10_000, 6);
  });

  it('finishes a reconciled drain even if the risk checkpoint cannot be written', async () => {
    expect(_test.holdEngine()).toBe(true);
    const now = Date.now();
    run(`INSERT INTO brainos_sessions(session_id,version,state,environment,mind,fence_epoch,suspend_reason,started_at,updated_at)
      VALUES (?,1,'CLOSING_DRAINING_ENTRIES','PAPER','SPOT_PAPER',1,'OWNER_CLOSE_REQUESTED',?,?)`, BRAINOS_SESSION_ID, now, now);
    run(`CREATE TEMP TRIGGER block_portfolio_marks BEFORE INSERT ON settings WHEN NEW.key='marks2:${PAPER_ACCOUNT}'
      BEGIN SELECT RAISE(ABORT, 'checkpoint storage unavailable'); END`);

    await _test.protectionLane();
    expect(durableSessionStatus()?.state).toBe('CLOSED');
    expect(botStatus.monitorFailing).toBe(true);
    expect(botStatus.lastError).toContain('checkpoint storage unavailable');
  });

  it('drains a suspended scanner and ingress before releasing the captured lease', async () => {
    await _test.hotLane();
    await _test.protectionLane();
    let resumeScan!: () => void, finishIngress!: () => void, ingressStarted!: () => void;
    const provider = new Promise<void>(resolve => { resumeScan = resolve; });
    const ingress = new Promise<void>(resolve => { finishIngress = resolve; });
    const entered = new Promise<void>(resolve => { ingressStarted = resolve; });
    let scans = 0;
    hooks.deep = async () => { scans++; await provider; };
    const scan = _test.scanLane();
    expect(botStatusView().lanes.scan.inFlight).toBe(true);
    const lease = currentLease(ENGINE_LEASE);
    expect(lease).not.toBeNull();
    const drained = drainBot(2_000, async () => { ingressStarted(); await ingress; });
    try {
      expect(drainBot(2_000)).toBe(drained);
      await _test.scanLane();
      _test.onDecision(report(id, last));
      expect(scans).toBe(1);
      expect(oms.submitEntry).not.toHaveBeenCalled();
      expect(currentLease(ENGINE_LEASE)).toEqual(lease);
      resumeScan();
      await scan;
      await entered;
      expect(currentLease(ENGINE_LEASE)).toEqual(lease);
      expect(count('fills')).toBe(0);
      finishIngress();
      expect(await drained).toBe(true);
      expect(currentLease(ENGINE_LEASE)).toBeNull();
    } finally { resumeScan(); finishIngress(); await scan; await drained; }
  });

  it('retains the lease when the ingress drain exceeds its deadline', async () => {
    expect(_test.holdEngine()).toBe(true);
    const lease = currentLease(ENGINE_LEASE);
    let complete!: () => void;
    const ingress = new Promise<void>(resolve => { complete = resolve; });
    try {
      expect(await drainBot(30, () => ingress)).toBe(false);
      expect(currentLease(ENGINE_LEASE)).toEqual(lease);
    } finally { complete(); }
  });

  it('a ticker refresh that loses the lease leaves scheduling authority with the successor', async () => {
    hooks.duringAwait = steal;
    await _test.hotLane();
    expect(oms.monitorPositions).not.toHaveBeenCalled();
    expect(botStatus.role).toBe('STANDBY'); expect(botStatus.lastMonitorAt).toBe(0);
    expect(currentLease(ENGINE_LEASE)!.holder).toBe('other-host:1:x');
    expect(all("SELECT title FROM notifications WHERE source='engine-lease'").map((n: any) => n.title)).toEqual(['Engine lease lost']);
  });

  it('onDecision re-checks the lease synchronously: a decision after the lease was lost writes nothing', async () => {
    expect(_test.holdEngine()).toBe(true);
    await _test.protectionLane();
    _test.onDecision(report(id, last)); expect(count('positions')).toBe(1); // control: the leader trades
    steal();
    const before = [count('orders'), count('positions'), count('ledger_entries')];
    _test.onDecision(report(id, last));
    expect(oms.submitEntry).toHaveBeenCalledTimes(1);
    expect([count('orders'), count('positions'), count('ledger_entries')]).toEqual(before);
    expect(botStatus.role).toBe('STANDBY');
  });

  it('fences entry commits when another holder takes over after the scheduler check', async () => {
    await _test.protectionLane();
    setCrashHook((point) => { if (point === 'entry.preTx') steal(); });
    _test.onDecision(report(id, last));
    expect(botStatus.role).toBe('STANDBY');
    expect(count('orders')).toBe(0);
    expect(count('fills')).toBe(0);
    expect(count('positions')).toBe(0);
  });

  it('re-evaluates opportunities right after a position settles, at most once per window', async () => {
    await _test.hotLane();
    const before = botStatus.settlementRescans;
    await _test.protectionLane(); // nothing open: nothing settles, no early scan
    expect(botStatus.settlementRescans).toBe(before);
    expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
    setBook(id, last * 0.96); // through the stop
    await _test.protectionLane();
    expect(openPositions()).toHaveLength(0);
    expect(botStatus.settlementRescans).toBe(before + 1);
    await settleScan();
  });

  it('manages protective exits for two concurrent PAPER instruments independently', async () => {
    const next = seedInstrument('SOLUSDT', { seed: 3 });
    await _test.protectionLane();
    _test.onDecision(report(id, last));
    _test.onDecision(report(next.inst.id, next.last));
    expect(openPositions().map((position) => position.instrument)).toEqual(expect.arrayContaining([id, next.inst.id]));

    setBook(id, last * 0.96);
    await _test.protectionLane();
    expect(openPositions().map((position) => position.instrument)).toEqual([next.inst.id]);

    setBook(next.inst.id, next.last * 0.96);
    await _test.protectionLane();
    expect(openPositions()).toHaveLength(0);
    expect(count('fills')).toBe(4);
    expect(reconcile()).toMatchObject({ ok: true, closedPositions: 2 });
  });

  it('retries settlements during the cooldown, including a committed close with no post-commit notification', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await _test.hotLane();
    await _test.protectionLane();
    let passes = 0;
    hooks.deep = async () => { passes++; };
    const before = botStatus.settlementRescans;

    expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
    expect(oms.closePosition('owner', openPositions()[0].id).closed).toBe(true);
    await _test.protectionLane();
    await settleScan();
    expect(passes).toBe(1);
    expect(botStatus.settlementRescans).toBe(before + 1);

    const firstWakeAt = botStatus.lastSettlementRescanAt;
    const next = seedInstrument('SOLUSDT', { seed: 3 });
    expect(oms.submitEntry(report(next.inst.id, next.last), 'bot').ok).toBe(true);
    setCrashHook((point) => { if (point === 'exit.committed') throw new Error('crash after commit'); });
    expect(() => oms.closePosition('owner', openPositions()[0].id)).toThrow('crash after commit');
    setCrashHook(null);
    expect(openPositions()).toHaveLength(0);
    expect(count('fills')).toBe(4);

    vi.setSystemTime(firstWakeAt + SETTLEMENT_RESCAN_MIN_MS - 1);
    await _test.protectionLane();
    await settleScan();
    expect(passes).toBe(1);
    vi.setSystemTime(firstWakeAt + SETTLEMENT_RESCAN_MIN_MS);
    await _test.protectionLane();
    await settleScan();
    expect(passes).toBe(2);
    expect(botStatus.settlementRescans).toBe(before + 2);

    vi.setSystemTime(firstWakeAt + 2 * SETTLEMENT_RESCAN_MIN_MS);
    await _test.protectionLane();
    await settleScan();
    expect(passes).toBe(2);
  });

  describe('coalescing scan scheduler', () => {
    let passes = 0; let release!: () => void; let entered!: () => void;
    const settle = settleScan;
    const settlePosition = async () => {
      expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
      expect(oms.closePosition('owner', openPositions()[0].id).closed).toBe(true);
      await _test.protectionLane();
    };
    /** Blocks the first scan pass on a promise; later passes return at once. */
    const blockFirstPass = () => {
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { entered = resolve; });
      hooks.deep = async () => { passes++; if (passes === 1) { entered(); await gate; } };
      return started;
    };
    beforeEach(() => { passes = 0; botStatus.lastTickerAt = Date.now(); expect(_test.holdEngine()).toBe(true); });

    it('a settlement rescan during a pass causes exactly one extra pass after it finishes', async () => {
      const started = blockFirstPass();
      const first = _test.scanLane(); await started;
      const before = botStatus.settlementRescans;
      await settlePosition();
      await settle();
      expect(botStatus.settlementRescans).toBe(before + 1);
      expect(passes).toBe(1); expect(_test.scanDirty()).toBe(true);
      release(); await first; await settle();
      expect(passes).toBe(2); expect(_test.scanDirty()).toBe(false);
    });

    it('three wakes during one pass coalesce into one extra pass', async () => {
      const started = blockFirstPass();
      const first = _test.scanLane(); await started;
      void _test.scanLane(); void _test.scanLane(); void _test.scanLane();
      await settle(); expect(passes).toBe(1);
      release(); await first; await settle();
      expect(passes).toBe(2);
    });

    it('no extra pass when nothing arrived during the pass', async () => {
      await _test.scanLane(); await settle();
      expect(passes).toBe(0);
      const started = blockFirstPass();
      const first = _test.scanLane(); await started;
      release(); await first; await settle();
      expect(passes).toBe(1); expect(_test.scanDirty()).toBe(false);
    });

    it('no extra pass after stopBot()', async () => {
      const started = blockFirstPass();
      const first = _test.scanLane(); await started;
      void _test.scanLane();
      expect(_test.scanDirty()).toBe(true);
      stopBot(); expect(_test.scanDirty()).toBe(false);
      release(); await first; await settle();
      expect(passes).toBe(1);
    });

    it('no extra pass after the lease is lost', async () => {
      const started = blockFirstPass();
      const first = _test.scanLane(); await started;
      await settlePosition();
      await settle(); expect(_test.scanDirty()).toBe(true);
      steal();
      release(); await first; await settle();
      expect(passes).toBe(1); expect(_test.scanDirty()).toBe(false); expect(botStatus.role).toBe('STANDBY');
    });
  });

  it('fences protective exits at the write lock and leaves the position for the successor', async () => {
    expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
    setBook(id, last * 0.96);
    setCrashHook((point) => { if (point === 'monitor.preTx') steal(); });
    await _test.protectionLane();
    expect(botStatus.role).toBe('STANDBY');
    expect(openPositions()).toHaveLength(1);
    expect(count('fills')).toBe(1);
    expect(count('protection_incidents')).toBe(0);
  });

  it('closes a protected paper position on schedule while ticker and book refreshes are still pending', async () => {
    vi.useFakeTimers();
    stopBot();
    expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
    (config as any).offline = false;
    let releaseRefreshes!: () => void;
    const pending = new Promise<void>((resolve) => { releaseRefreshes = resolve; });
    hooks.tickers = () => pending;
    hooks.books = () => pending;
    try {
      startBot();
      await vi.advanceTimersByTimeAsync(1);
      const priorPass = botStatus.lastMonitorAt;
      expect(botStatusView().lanes.ticker.inFlight).toBe(true);
      expect(botStatusView().lanes.positionBooks.inFlight).toBe(true);
      setBook(id, last * 0.96);
      await vi.advanceTimersByTimeAsync(protectionIntervalMs());
      expect(openPositions()).toHaveLength(0);
      expect(botStatus.lastMonitorAt - priorPass).toBe(protectionIntervalMs());
      expect(botStatusView().lanes.ticker.inFlight).toBe(true);
      expect(readiness(botStatus).checks.find((check) => check.name === 'monitor')?.status).toBe('pass');
    } finally {
      stopBot();
      releaseRefreshes();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('keeps checking positions while the scanner waits on deep market data', async () => {
    vi.useFakeTimers();
    stopBot();
    expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
    (config as any).offline = false;
    let releaseScan!: () => void;
    const pending = new Promise<void>((resolve) => { releaseScan = resolve; });
    hooks.deep = () => pending;
    try {
      startBot();
      await vi.advanceTimersByTimeAsync(1);
      expect(botStatusView().lanes.scan.inFlight).toBe(true);
      setBook(id, last * 0.96);
      await vi.advanceTimersByTimeAsync(protectionIntervalMs());
      expect(openPositions()).toHaveLength(0);
      expect(botStatusView().lanes.scan.inFlight).toBe(true);
    } finally {
      stopBot();
      releaseScan();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('protects and closes an open PAPER position while REFLECT awaits and then fails', async () => {
    const utilization = vi.spyOn(performance, 'eventLoopUtilization')
      .mockReturnValue({ idle: 1, active: 0, utilization: 0 });
    let started!: () => void;
    let fail!: (error: Error) => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const pending = new Promise<Awaited<ReturnType<typeof forecastVerifier.verifyDueForecasts>>>((_resolve, reject) => { fail = reject; });
    let running: Promise<unknown> | undefined;
    try {
      await _test.protectionLane();
      expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
      vi.mocked(forecastVerifier.verifyDueForecasts).mockImplementationOnce(() => { started(); return pending; });
      running = _test.backgroundLane();
      await Promise.race([entered, running.then(() => { throw new Error('REFLECT did not start'); })]);
      const view = () => internalProcessOverview(Date.now(), 180_000);
      expect(view().continuousLearning.state).toBe('RUNNING');
      expect(internalProcessOverview(Date.now() + REFLECTION_STALL_AFTER_MS, 180_000).continuousLearning.state).toBe('STALLED');
      await _test.backgroundLane(); // no second attempt while the original is in flight
      expect(forecastVerifier.verifyDueForecasts).toHaveBeenCalledTimes(1);
      setBook(id, last * 0.96);
      await _test.protectionLane();
      expect(openPositions()).toHaveLength(0);
      expect(reconcile().ok).toBe(true);
      expect(view().autonomicProtection.observation?.researchAllowed).toBe(true);
      fail(new Error('synthetic reflection failure'));
      await running;
      expect(view().continuousLearning).toMatchObject({ state: 'FAILED', observation: null });
      expect(view().autonomicProtection.observation?.researchAllowed).toBe(true);
    } finally {
      // Do not leave an unresolved async operation on a failed assertion.
      if (running) { fail(new Error('fixture cleanup')); await running; }
      utilization.mockRestore();
    }
  });

  it('invalidates protection evidence when the same leader acquires a new lease epoch', async () => {
    await _test.protectionLane();
    expect(botStatus.lastMonitorAt).toBeGreaterThan(0);
    const prior = currentLease(ENGINE_LEASE)!;
    expect(internalProcessOverview(Date.now(), 180_000).autonomicProtection.observation).not.toBeNull();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(prior.expires_at + 1);
    expect(_test.holdEngine()).toBe(true);
    expect(botStatus.role).toBe('LEADER');
    expect(currentLease(ENGINE_LEASE)!.epoch).toBeGreaterThan(prior.epoch);
    expect(botStatus.lastMonitorAt).toBe(0);
    expect(internalProcessOverview(Date.now(), 180_000).autonomicProtection.observation).toBeNull();
  });

  it('freezes automated exposure while the monitor fails and resumes after a successful pass', async () => {
    vi.mocked(oms.monitorPositions).mockImplementationOnce(() => { throw new Error('protection failure'); });
    await _test.protectionLane();
    _test.onDecision(report(id, last));
    expect(count('fills')).toBe(0);
    await _test.protectionLane();
    _test.onDecision(report(id, last));
    expect(count('fills')).toBe(1);
  });

  it('settles protective exits but refuses a late protection heartbeat until a timely pass recovers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    vi.setSystemTime(now);
    const maxAge = protectionMaxAgeMs();
    const previousTtl = config.engineLeaseTtlMs;
    // Keep the incumbent lease current independently of the protection deadline.
    // This deliberately tests the deadline, not lease expiration.
    config.engineLeaseTtlMs = maxAge * 4;
    const monitor = vi.mocked(oms.monitorPositions).getMockImplementation()!;
    try {
      await _test.protectionLane();
      const healthy = botStatus.lastMonitorAt;
      expect(healthy).toBe(now);
      expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
      setBook(id, last * 0.96);
      vi.mocked(oms.monitorPositions).mockImplementationOnce((...args) => {
        monitor(...args); // real, fenced exit settles before the delayed pass returns
        vi.setSystemTime(now + maxAge + 1);
      });
      await _test.protectionLane();
      expect(openPositions()).toHaveLength(0);
      expect(reconcile().ok).toBe(true);
      expect(count('fills')).toBe(2);
      expect(currentLease(ENGINE_LEASE)!.expires_at).toBeGreaterThan(Date.now());
      expect(botStatus.lastMonitorAt).toBe(healthy);
      expect(botStatus.monitorFailing).toBe(true);
      expect(botStatus.lastError).toContain('protection lane completion exceeded its freshness deadline');
      expect(laneCheckpoint('protection')?.state).toBe('FAILED');
      vi.mocked(oms.submitEntry).mockClear();
      _test.onDecision(report(id, last));
      expect(oms.submitEntry).not.toHaveBeenCalled();
      // A subsequent timely attempt is new durable evidence; no exit repeats.
      setBook(id, last);
      await _test.protectionLane();
      expect(laneCheckpoint('protection')?.state).toBe('COMPLETED');
      expect(botStatus.lastMonitorAt).toBe(Date.now());
      expect(botStatus.monitorFailing).toBe(false);
      expect(count('fills')).toBe(2);
    } finally { config.engineLeaseTtlMs = previousTtl; }
  });

  it('rejects invalid local heartbeats before dispatching automated orders', async () => {
    await _test.protectionLane();
    const completed = botStatus.lastMonitorAt;
    for (const invalid of [0, NaN, Infinity, completed + 0.5, Date.now() + 60_000]) {
      botStatus.lastMonitorAt = invalid;
      _test.onDecision(report(id, last));
    }
    expect(oms.submitEntry).not.toHaveBeenCalled();
    expect(count('fills')).toBe(0);
    botStatus.lastMonitorAt = completed;
    _test.onDecision(report(id, last));
    expect(oms.submitEntry).toHaveBeenCalledOnce();
    expect(count('fills')).toBe(1);
  });

  it('settles protective exits when checkpoint completion fails without certifying new exposure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now(); vi.setSystemTime(now);
    await _test.protectionLane();
    const completed = botStatus.lastMonitorAt;
    expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
    vi.setSystemTime(now + 1_000);
    setBook(id, last * 0.96);
    run(`CREATE TEMP TRIGGER fail_protection_completion BEFORE UPDATE ON brainos_lane_checkpoints
      WHEN NEW.lane='protection' AND NEW.state IN ('COMPLETED','FAILED')
      BEGIN SELECT RAISE(ABORT, 'fixture checkpoint completion failure'); END`);
    try {
      await _test.protectionLane();
      expect(openPositions()).toHaveLength(0);
      expect(reconcile().ok).toBe(true);
      expect(laneCheckpoint('protection')?.state).toBe('RUNNING');
      expect(botStatus.lastMonitorAt).toBe(completed);
      expect(botStatus.monitorFailing).toBe(true);
      vi.mocked(oms.submitEntry).mockClear();
      _test.onDecision(report(id, last));
      expect(oms.submitEntry).not.toHaveBeenCalled();
    } finally { run('DROP TRIGGER fail_protection_completion'); }
    // The ambiguous attempt is not replayed or relabelled as completed.
    await _test.protectionLane();
    expect(oms.monitorPositions).toHaveBeenCalledTimes(3);
    expect(laneCheckpoint('protection')?.state).toBe('RUNNING');
    expect(botStatus.monitorFailing).toBe(true);
    const previous = currentLease(ENGINE_LEASE)!;
    vi.setSystemTime(previous.expires_at + 1);
    await _test.protectionLane();
    expect(currentLease(ENGINE_LEASE)!.epoch).toBeGreaterThan(previous.epoch);
    expect(laneCheckpoint('protection')).toMatchObject({ state: 'COMPLETED', lease_epoch: currentLease(ENGINE_LEASE)!.epoch });
    expect(botStatus.monitorFailing).toBe(false);
    expect(botStatus.lastMonitorAt).toBeGreaterThan(completed);
    expect(count('fills')).toBe(2);
  });

  it('lastMonitorAt advances only after an error-free monitor pass; readiness fails while the monitor errors or is stale', async () => {
    (config as any).offline = false;
    const monitor = (e: typeof botStatus) => readiness(e).checks.find((c) => c.name === 'monitor');
    await _test.protectionLane();
    const ok = botStatus.lastMonitorAt; expect(ok).toBeGreaterThan(0); expect(monitor(botStatus)!.status).toBe('pass');
    vi.mocked(oms.monitorPositions).mockImplementationOnce(() => { throw new Error('boom'); });
    vi.useFakeTimers();
    vi.setSystemTime(ok + 5);
    await _test.protectionLane();
    expect(botStatus.lastMonitorAt).toBe(ok); expect(botStatus.monitorFailing).toBe(true);
    expect(monitor(botStatus)).toMatchObject({ status: 'fail', detail: 'last position-monitor pass failed' });
    expect(readiness(botStatus).ready).toBe(false);
    await _test.protectionLane();
    expect(botStatus.lastMonitorAt).toBeGreaterThan(ok); expect(botStatus.monitorFailing).toBe(false); expect(monitor(botStatus)!.status).toBe('pass');
  });

  it('takeover runs the integrity checks; a failure releases the lease, stops the engine and records why', () => {
    run("UPDATE audit_log SET hash='tampered' WHERE id=(SELECT MIN(id) FROM audit_log)");
    botStatus.role = 'STANDBY';
    expect(_test.holdEngine()).toBe(false);
    expect(botStatus).toMatchObject({ running: false, role: 'STOPPED' });
    expect(botStatus.lastError).toMatch(/^integrity: audit chain: broken at entry/);
    expect(currentLease(ENGINE_LEASE)).toBeNull();
    expect(get<any>("SELECT title FROM notifications WHERE source='engine-lease'")!.title).toBe('Engine stopped: integrity check failed');
  });

  it('takeover records its integrity result for the risk gate; a failed takeover records the failure', () => {
    expect(_test.holdEngine()).toBe(true);
    expect(runtimeIntegrityStatus().record).toMatchObject({ ok: true, source: 'takeover' });
    stopBot(); _test.resetTakeoverRefusal(); run('DELETE FROM runtime_leases');
    run("UPDATE audit_log SET hash='tampered' WHERE id=(SELECT MIN(id) FROM audit_log)");
    Object.assign(botStatus, { running: true, role: 'STANDBY' });
    expect(_test.holdEngine()).toBe(false);
    const status = runtimeIntegrityStatus();
    expect(status.ok).toBe(false);
    expect(status.reasons[0]).toMatch(/^RUNTIME_INTEGRITY_FAILED: audit chain/);
  });

  it('pauses entries on a historical fill-price discrepancy while protecting a verifiable open position', async () => {
    const first = oms.submitEntry(report(id, last), 'bot');
    expect(first.ok).toBe(true);
    setBook(id, last * 0.96);
    oms.monitorPositions();
    expect(openPositions()).toHaveLength(0);

    const next = seedInstrument('SOLUSDT', { seed: 3 });
    expect(oms.submitEntry(report(next.inst.id, next.last), 'bot').ok).toBe(true);
    expect(fillEvidenceMismatches()).toBe(0);
    run('UPDATE fills SET price=price+1 WHERE order_id=?', first.orderId);
    expect(reconcile().ok).toBe(true);
    expect(fillEvidenceMismatches()).toBe(1);
    setBook(next.inst.id, next.last * 0.96);

    await _test.protectionLane();
    expect(botStatus.role).toBe('LEADER');
    expect(runtimeIntegrityStatus().record).toMatchObject({
      ok: false, source: 'takeover', failed: [{ name: 'paper fill evidence' }],
    });
    expect(openPositions()).toHaveLength(0);
    const candidate = seedInstrument('BNBUSDT', { seed: 4 });
    // An offline entry must still see the disagreement without a persisted runtime latch.
    run('DELETE FROM settings WHERE key=?', RUNTIME_INTEGRITY_KEY);
    const denied = oms.submitEntry(report(candidate.inst.id, candidate.last), 'bot');
    expect(denied).toMatchObject({ ok: false, reason: expect.stringContaining('EXECUTION_NOT_RECONCILED') });
  });

  it('refuses takeover when an open position has inconsistent fill quantity evidence', () => {
    const entry = oms.submitEntry(report(id, last), 'bot');
    expect(entry.ok).toBe(true);
    run('UPDATE fills SET qty=qty/2 WHERE order_id=?', entry.orderId);
    expect(reconcile().ok).toBe(true);
    expect(_test.holdEngine()).toBe(false);
    expect(runtimeIntegrityStatus().record).toMatchObject({
      ok: false, source: 'takeover', failed: [{ name: 'paper fill evidence' }],
    });
    expect(openPositions()).toHaveLength(1);
  });

  it('does not classify missing closed fills as a historical price discrepancy', () => {
    const entry = oms.submitEntry(report(id, last), 'bot');
    expect(entry.ok).toBe(true);
    setBook(id, last * 0.96);
    oms.monitorPositions();
    expect(openPositions()).toHaveLength(0);
    run('DELETE FROM fills WHERE order_id=?', entry.orderId);
    expect(reconcile().ok).toBe(true);
    expect(_test.holdEngine()).toBe(false);
    expect(runtimeIntegrityStatus().record?.failed).toMatchObject([{ name: 'paper fill evidence' }]);
  });

  it('requires canonical settled order identity and quantity before a protection-only takeover', () => {
    const entry = oms.submitEntry(report(id, last), 'bot');
    expect(entry.ok).toBe(true);
    setBook(id, last * 0.96);
    oms.monitorPositions();
    run('UPDATE fills SET price=price+1 WHERE order_id=?', entry.orderId);
    expect(fillEvidenceMismatches(PAPER_ACCOUNT, 'protection')).toBe(0);
    run('UPDATE orders SET qty=qty+1 WHERE id=?', entry.orderId);
    expect(fillEvidenceMismatches(PAPER_ACCOUNT, 'protection')).toBe(1);
    run("UPDATE orders SET qty=filled_qty,purpose='WRONG' WHERE id=?", entry.orderId);
    expect(fillEvidenceMismatches(PAPER_ACCOUNT, 'protection')).toBe(1);
    expect(_test.holdEngine()).toBe(false);
  });

  it('refuses takeover for a fill without an owning order', () => {
    getDb().exec('PRAGMA foreign_keys=OFF');
    try {
      run("INSERT INTO fills(id,order_id,qty,price,fee,liquidity,ts) VALUES ('orphan-fill','missing-order',1,100,0,'TAKER',?)", Date.now());
    } finally { getDb().exec('PRAGMA foreign_keys=ON'); }
    expect(reconcile().ok).toBe(true);
    expect(fillEvidenceMismatches()).toBe(1);
    expect(_test.holdEngine()).toBe(false);
    expect(runtimeIntegrityStatus().record?.failed).toMatchObject([{ name: 'paper fill evidence' }]);
  });

  it('refreshes the runtime latch from real fill evidence without relying on cash drift', () => {
    const entry = oms.submitEntry(report(id, last), 'bot');
    expect(entry.ok).toBe(true);
    const now = Date.now();
    storeIntegrityResult(takeoverIntegrity(), 'takeover', now - RUNTIME_INTEGRITY_INTERVAL_MS);
    expect(runtimeIntegrityStatus(now).ok).toBe(true);
    run('UPDATE fills SET price=price+1 WHERE order_id=?', entry.orderId);
    expect(reconcile().ok).toBe(true);
    expect(refreshRuntimeIntegrity(takeoverIntegrity, now)).toMatchObject({
      ok: false, source: 'runtime', failed: [{ name: 'paper fill evidence' }],
    });
    expect(runtimeIntegrityStatus(now).ok).toBe(false);
  });

  it('a failure to store the takeover result does not refuse takeover (protection keeps running)', () => {
    run(`CREATE TRIGGER block_integrity_insert BEFORE INSERT ON settings WHEN NEW.key='${RUNTIME_INTEGRITY_KEY}' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(_test.holdEngine()).toBe(true);
    expect(botStatus.role).toBe('LEADER');
    expect(botStatus.lastError).toMatch(/^runtime-integrity store: .*disk full/);
    expect(runtimeIntegrityStatus().record).toBeNull();
  });

  it('a failed runtime check pauses entries with one alert, retries sooner, and never blocks a protective exit', async () => {
    expect(_test.holdEngine()).toBe(true);
    await _test.protectionLane();
    expect(oms.submitEntry(report(id, last), 'bot').ok).toBe(true);
    // Simulate the background lane finding a fault: the stored result fails, as refreshRuntimeIntegrity would store it.
    storeIntegrityResult({ ok: false, checks: [{ name: 'ledger reconcile', ok: false, detail: 'drift' }] }, 'runtime', Date.now());
    expect(oms.submitEntry(report(id, last * 1.001), 'bot').ok).toBe(false);
    setBook(id, last * 0.96); // through the stop
    await _test.protectionLane();
    expect(openPositions()).toHaveLength(0); // the exit was not gated
  });

  it('the background lane alerts once when the runtime check turns from clean to failed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now(); vi.setSystemTime(start);
    expect(_test.holdEngine()).toBe(true);
    // Keep the same lease generation while time advances through the verification cadence.
    run('UPDATE runtime_leases SET expires_at=? WHERE name=?', start + 60 * 60_000, ENGINE_LEASE);
    vi.setSystemTime(start + 31 * 60_000);
    run("UPDATE audit_log SET hash='tampered' WHERE id=(SELECT MIN(id) FROM audit_log)");
    await _test.backgroundLane();
    expect(runtimeIntegrityStatus().reasons[0]).toMatch(/^RUNTIME_INTEGRITY_FAILED: audit chain/);
    const alerts = () => all<any>("SELECT title FROM notifications WHERE title='New entries paused: integrity check failed'").length;
    expect(alerts()).toBe(1);
    vi.setSystemTime(start + 37 * 60_000);
    await _test.backgroundLane(); // retried after 5 minutes, still failing: no second alert
    expect(alerts()).toBe(1);
    expect(runtimeIntegrityStatus().record!.checkedAt).toBeGreaterThan(Date.now() - 60_000);
  });

  it('takeover integrity also fails on an open position without its protective stop, and on a newer schema', async () => {
    const restart = () => { stopBot(); _test.resetTakeoverRefusal(); Object.assign(botStatus, { running: true, role: 'STANDBY' }); };
    expect(_test.holdEngine()).toBe(true);
    await _test.protectionLane();
    _test.onDecision(report(id, last));
    run("DELETE FROM orders WHERE purpose='PROTECTIVE_STOP'");
    restart(); run('DELETE FROM runtime_leases');
    expect(_test.holdEngine()).toBe(false); expect(botStatus.lastError).toMatch(/protective stops: 1 open position\(s\) without a matching active stop/);
    freshDb(); run('INSERT INTO schema_migrations(version, applied_at) VALUES (999, 0)');
    restart();
    expect(_test.holdEngine()).toBe(false); expect(botStatus.lastError).toMatch(/schema: v999/);
  });

  it('a refused takeover stays refused: the process cannot re-acquire the lease or trade from an in-flight scan', () => {
    run("UPDATE audit_log SET hash='tampered' WHERE id=(SELECT MIN(id) FROM audit_log)");
    botStatus.role = 'STANDBY';
    expect(_test.holdEngine()).toBe(false);
    const before = [count('orders'), count('positions'), count('ledger_entries')];
    expect(_test.holdEngine()).toBe(false);
    _test.onDecision(report(id, last));
    expect(oms.submitEntry).not.toHaveBeenCalled();
    expect([count('orders'), count('positions'), count('ledger_entries')]).toEqual(before);
    expect(currentLease(ENGINE_LEASE)).toBeNull();
  });

  it('backgroundPass re-checks the lease after its awaits before backups and strategy suspension', async () => {
    expect(_test.holdEngine()).toBe(true);
    hooks.duringAwait = steal;
    await _test.backgroundLane();
    expect(lab.checkStrategyHealth).not.toHaveBeenCalled();
    expect(botStatus.role).toBe('STANDBY');
    expect(count("journal WHERE summary LIKE 'Backup %'")).toBe(0);
  });

  it('the lease TTL override applies only offline; an online engine always keeps the 45 s minimum', () => {
    const was = config.engineLeaseTtlMs;
    try {
      (config as any).engineLeaseTtlMs = 1_500;
      (config as any).offline = true; expect(engineLeaseTtlMs()).toBe(1_500);
      (config as any).offline = false; expect(engineLeaseTtlMs()).toBeGreaterThanOrEqual(45_000);
    } finally { (config as any).engineLeaseTtlMs = was; }
  });

  it('a healthy takeover passes; renewals by the current leader do not re-run the checks', () => {
    tryAcquireLease(ENGINE_LEASE, 'other-host:1:x', 1, 0); // an expired lease from a crashed leader
    botStatus.role = 'STANDBY';
    expect(_test.holdEngine()).toBe(true); expect(botStatus.role).toBe('LEADER');
    run("UPDATE audit_log SET hash='tampered' WHERE id=(SELECT MIN(id) FROM audit_log)");
    expect(_test.holdEngine()).toBe(true); expect(botStatus.role).toBe('LEADER');
  });

  it('reconciles again when the same holder returns after its lease expired', () => {
    expect(_test.holdEngine()).toBe(true);
    const old = currentLease(ENGINE_LEASE)!;
    run("UPDATE audit_log SET hash='tampered' WHERE id=(SELECT MIN(id) FROM audit_log)");
    vi.useFakeTimers();
    vi.setSystemTime(old.expires_at + 1);
    expect(_test.holdEngine()).toBe(false);
    expect(botStatus.role).toBe('STOPPED');
    expect(currentLease(ENGINE_LEASE)).toBeNull();
  });
});
