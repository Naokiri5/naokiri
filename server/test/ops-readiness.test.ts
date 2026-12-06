import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { freshDb, seedProtectionCheckpoint } from './helpers.js';
import { readiness, checkScanStall, staleAfter, _resetWatchdog, type EngineView } from '../src/ops/readiness.js';
import { config } from '../src/config.js';
import { all, closeDb, isDbOpen, run } from '../src/db/db.js';
import { acquireOrRenewLease, currentLease, releaseLease } from '../src/ops/lease.js';
import { RUNTIME_INTEGRITY_KEY, storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { setSetting } from '../src/core/settings.js';
import { buildApp } from '../src/index.js';

const T = 1_800_000_000_000;
const engine = (o: Partial<EngineView> = {}): EngineView => ({ running: true, role: 'LEADER', instanceId: 'leader-a', startedAt: T - 3_600_000, lastTickerAt: T - 1_000, lastScanAt: T - 1_000, lastMonitorAt: T - 1_000, monitorFailing: false, ...o });
const byName = (r: ReturnType<typeof readiness>, n: string) => r.checks.find((c) => c.name === n);

describe('readiness probe', () => {
  const wasOffline = config.offline;
  beforeEach(() => {
    freshDb(); config.offline = false; _resetWatchdog();
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T - 1_000);
    const fence = acquireOrRenewLease('engine', 'leader-a', 7_200_000, T - 2_000)!;
    seedProtectionCheckpoint(fence);
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', Date.now(), fence);
    vi.setSystemTime(T);
  });
  afterEach(() => { config.offline = wasOffline; vi.useRealTimers(); });

  it('is ready for a leader with fresh lanes', () => {
    const r = readiness(engine(), T);
    expect(r.ready).toBe(true);
    expect(byName(r, 'database')!.status).toBe('pass');
    expect(byName(r, 'tickers')!.status).toBe('pass');
    expect(byName(r, 'scanner')!.status).toBe('pass');
  });
  it('rejects a missing, expired or replaced engine lease despite fresh local heartbeats', () => {
    const original = currentLease('engine')!;
    expect(releaseLease(original.name, original.holder, original.acquired_at, original.epoch)).toBe(true);
    expect(readiness(engine(), T).ready).toBe(false);
    expect(readiness(engine({ role: 'STANDBY', instanceId: 'standby' }), T).ready).toBe(false);
    expect(readiness(engine({ role: 'STOPPED' }), T).ready).toBe(false);
    const lease = acquireOrRenewLease('engine', 'former-leader', 1_000, T - 2_000)!;
    expect(readiness(engine(), T).ready).toBe(false);
    expect(releaseLease(lease.name, lease.holder, lease.acquired_at, lease.epoch)).toBe(true);
    acquireOrRenewLease('engine', 'successor', 60_000, T - 1_000);
    expect(readiness(engine(), T).ready).toBe(false);
    expect(readiness(engine({ role: 'STANDBY', instanceId: 'standby' }), T).ready).toBe(false);
  });

  it('fails closed on a stale scanner, a stale ticker or a stopped engine', () => {
    expect(readiness(engine({ lastScanAt: T - staleAfter().scanMs - 1 }), T).ready).toBe(false);
    expect(readiness(engine({ lastTickerAt: T - staleAfter().tickerMs - 1 }), T).ready).toBe(false);
    expect(readiness(engine({ running: false, role: 'STOPPED' }), T).ready).toBe(false);
  });
  it('fails closed on future or malformed protection timestamps and invalid startup grace', () => {
    for (const lastMonitorAt of [T + 1, -1, Number.NaN, Infinity, T - 0.5]) {
      expect(byName(readiness(engine({ lastMonitorAt }), T), 'monitor')!.status).toBe('fail');
    }
    for (const startedAt of [T + 1, 0, Number.NaN, Infinity]) {
      expect(byName(readiness(engine({ startedAt, lastMonitorAt: 0 }), T), 'monitor')!.status).toBe('fail');
    }
    expect(byName(readiness(engine(), Number.NaN), 'monitor')!.status).toBe('fail');
  });
  it('gives a fresh engine a grace period, then fails if nothing ran', () => {
    expect(readiness(engine({ startedAt: T - 1_000, lastTickerAt: 0, lastScanAt: 0 }), T).ready).toBe(true);
    expect(readiness(engine({ startedAt: T - staleAfter().scanMs - 1, lastTickerAt: 0, lastScanAt: 0 }), T).ready).toBe(false);
  });
  it('treats a standby (lease held elsewhere) as healthy with idle lanes', () => {
    const r = readiness(engine({ role: 'STANDBY', instanceId: 'standby', lastScanAt: 0, lastTickerAt: 0 }), T);
    expect(r.ready).toBe(true); expect(byName(r, 'engine')!.status).toBe('info'); expect(byName(r, 'scanner')).toBeUndefined();
  });
  it('fails while the leader position monitor is erroring or stale; standby and offline are unaffected', () => {
    expect(byName(readiness(engine(), T), 'monitor')!.status).toBe('pass');
    const failing = readiness(engine({ monitorFailing: true }), T);
    expect(failing.ready).toBe(false); expect(byName(failing, 'monitor')).toEqual({ name: 'monitor', status: 'fail', detail: 'last position-monitor pass failed' });
    expect(readiness(engine({ lastMonitorAt: T - staleAfter().tickerMs - 1 }), T).ready).toBe(false);
    expect(readiness(engine({ lastMonitorAt: 0, startedAt: T - staleAfter().tickerMs - 1 }), T).ready).toBe(false); // never completed a pass
    const standby = readiness(engine({ role: 'STANDBY', instanceId: 'standby', monitorFailing: true, lastMonitorAt: 0 }), T);
    expect(standby.ready).toBe(true); expect(byName(standby, 'monitor')!.status).toBe('pass');
    (config as any).offline = true;
    expect(readiness(engine({ running: false, role: 'STOPPED', monitorFailing: true }), T).ready).toBe(true);
  });
  it('blocks readiness if the current lease and protection checkpoint lack integrity proof', () => {
    expect(readiness(engine(), T).ready).toBe(true);
    run('DELETE FROM settings WHERE key=?', RUNTIME_INTEGRITY_KEY);
    const r = readiness(engine(), T);
    expect(byName(r, 'monitor')?.status).toBe('pass');
    expect(byName(r, 'runtime integrity')?.status).toBe('fail');
    expect(r.ready).toBe(false);
  });
  it('requires a current-generation completed protection checkpoint without startup grace', () => {
    const standby = engine({ role: 'STANDBY', instanceId: 'standby' });
    expect(readiness(standby, T).ready).toBe(true);
    for (const [sql, params] of [
      ["UPDATE brainos_lane_checkpoints SET lease_epoch=lease_epoch+1 WHERE lane='protection'", []],
      ["UPDATE brainos_lane_checkpoints SET finished_at=? WHERE lane='protection'", [T + 1]],
      ["UPDATE brainos_lane_checkpoints SET finished_at=? WHERE lane='protection'", [T - staleAfter().monitorMs - 1]],
      ["UPDATE brainos_lane_checkpoints SET state='RUNNING',finished_at=NULL WHERE lane='protection'", []],
    ] as const) {
      run(sql, ...params);
      expect(byName(readiness(engine(), T), 'monitor')?.status).toBe('fail');
      expect(byName(readiness(standby, T), 'monitor')?.status).toBe('fail');
      run("DELETE FROM brainos_lane_checkpoints WHERE lane='protection'");
      vi.setSystemTime(T - 1_000);
      seedProtectionCheckpoint(currentLease('engine')!);
      vi.setSystemTime(T);
    }
    run("DELETE FROM brainos_lane_checkpoints WHERE lane='protection'");
    expect(readiness(engine({ startedAt: T - 1, lastMonitorAt: 0 }), T).ready).toBe(false);
  });

  it('fails readiness after the start-to-observation protection deadline despite fresh completion', () => {
    const maxAge = staleAfter().monitorMs;
    const acquiredAt = T - maxAge * 2;
    run("UPDATE runtime_leases SET acquired_at=? WHERE name='engine'", acquiredAt);
    run("UPDATE brainos_lane_checkpoints SET lease_acquired_at=?,started_at=? WHERE lane='protection'", acquiredAt, T - maxAge);
    const leader = engine();
    const standby = engine({ role: 'STANDBY', instanceId: 'standby' });
    for (const view of [leader, standby]) {
      expect(byName(readiness(view, T), 'monitor')?.status).toBe('pass');
      expect(byName(readiness(view, T + 1), 'monitor')?.status).toBe('fail');
    }
  });

  it('reports failed integrity evidence without exposing the stored error details', () => {
    setSetting(RUNTIME_INTEGRITY_KEY, { checkedAt: T, ok: false, source: 'runtime', failed: [{ name: 'db', detail: 'private fixture detail' }] });
    const result = readiness(engine(), T);
    expect(result.ready).toBe(false);
    expect(byName(result, 'runtime integrity')?.status).toBe('fail');
    expect(JSON.stringify(result)).not.toContain('private fixture detail');
  });

  it('does not reopen a closed database to answer readiness', () => {
    closeDb();
    expect(readiness(engine(), T)).toMatchObject({ ready: false, checks: [{ name: 'database', status: 'fail', detail: 'database unavailable' }] });
    expect(isDbOpen()).toBe(false);
  });

  it('fails when the schema is behind the code', () => {
    run('DELETE FROM schema_migrations WHERE version = (SELECT MAX(version) FROM schema_migrations)');
    const r = readiness(engine(), T); expect(r.ready).toBe(false); expect(byName(r, 'database')!.status).toBe('fail');
  });
  it('skips engine checks in offline mode', () => {
    (config as any).offline = true;
    const r = readiness(engine({ running: false, role: 'STOPPED' }), T);
    expect(r.ready).toBe(true); expect(byName(r, 'engine')!.status).toBe('skip');
  });
});

describe('scan-stall watchdog', () => {
  const wasOffline = config.offline;
  beforeEach(() => { freshDb(); (config as any).offline = false; _resetWatchdog(); });
  afterEach(() => { (config as any).offline = wasOffline; });
  const alerts = () => all<{ severity: string; title: string }>("SELECT severity, title FROM notifications WHERE source='watchdog' ORDER BY rowid");

  it('alerts once per stall and once on recovery', () => {
    const stale = engine({ lastScanAt: T - staleAfter().scanMs - 1 });
    expect(checkScanStall(stale, T)).toBe('STALLED');
    expect(checkScanStall(stale, T + 1_000)).toBe('STALLED');
    expect(alerts()).toEqual([{ severity: 'CRITICAL', title: 'Scanner stalled' }]);
    expect(checkScanStall(engine({ lastScanAt: T + 1_500 }), T + 2_000)).toBe('RECOVERED');
    expect(alerts().map((a) => a.title)).toEqual(['Scanner stalled', 'Scanner recovered']);
  });
  it('stays quiet on a standby or stopped engine', () => {
    expect(checkScanStall(engine({ role: 'STANDBY', instanceId: 'standby', lastScanAt: 0, startedAt: 0 }), T)).toBe('IDLE');
    expect(checkScanStall(engine({ running: false, lastScanAt: 0, startedAt: 0 }), T)).toBe('IDLE');
    expect(alerts()).toEqual([]);
  });
});

describe('GET /api/ready', () => {
  beforeEach(() => freshDb());
  it('is reachable without a session and exposes no secrets or error text', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/ready' });
      expect(res.statusCode).toBe(200); // tests run offline: engine skipped, database current
      const alias = await app.inject({ method: 'GET', url: '/api/health/ready' });
      expect(alias.statusCode).toBe(200);
      expect(alias.headers['cache-control']).toBe('no-store');
      expect(alias.json()).toEqual({ ...res.json(), at: alias.json().at });
      const body = res.json();
      expect(body.ready).toBe(true);
      expect(Object.keys(body).sort()).toEqual(['at', 'checks', 'ready', 'role', 'schema']);
      for (const c of body.checks) expect(Object.keys(c).sort()).toEqual(['detail', 'name', 'status']);
      run('DELETE FROM schema_migrations WHERE version = (SELECT MAX(version) FROM schema_migrations)');
      for (const url of ['/api/ready', '/api/health/ready']) {
        const denied = await app.inject({ method: 'GET', url });
        expect(denied.statusCode).toBe(503);
        expect(denied.json().ready).toBe(false);
      }
      expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    } finally { await app.close(); }
  });
});
