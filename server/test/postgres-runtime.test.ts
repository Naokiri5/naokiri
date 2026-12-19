// BrainOS G3: the PostgreSQL runtime (exec/postgresRuntime.ts): the PostgreSQL engine joined to the PostgreSQL scan
// loop and run on a timer, one tick at a time, draining by releasing the engine lease. Not reachable from the server.
import { storageStatus } from '../src/ops/storage.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { closeDb, get } from '../src/db/db.js';
import { config } from '../src/config.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { openPaperSpotSession } from '../src/ops/durableSession.js';
import { BRAINOS_LANES } from '../src/ops/laneCheckpointContract.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import type { LaneCadences } from '../src/ops/postgresLaneCheckpoint.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import type { EngineView } from '../src/ops/readiness.js';
import { RUNTIME_INTEGRITY_KEY, storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { market } from '../src/market/store.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { executableMarkFor } from '../src/portfolio/executableMarks.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { inProcessStopMonitorMarket } from '../src/exec/oms.js';
import { PostgresRuntime } from '../src/exec/postgresRuntime.js';
import { resolveFinancialWriter } from '../src/ops/financialWriter.js';

const key = Buffer.alloc(32, 101);
const evidence = Buffer.alloc(32, 103);
const schema = 'mia_rehearsal_runtime';
// Every lane is due on every tick (1 ms cadence), so each tick runs protection before any entry.
const cadences = Object.fromEntries(BRAINOS_LANES.map(l => [l, 1])) as LaneCadences;
const HOLDER = 'pg-engine-holder';


describe('PostgreSQL runtime', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence;
  const offline = config.offline;
  beforeEach(() => {
    freshDb(); market.reset();
    seedInstrument('BTCUSDT');
    const trending = seedInstrument('ETHUSDT', { drift: 0.001, vol: 0.004, seed: 21 });
    market.universe = ['crypto:binance:BTCUSDT', trending.inst.id];
    setupOwner('runtime fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', HOLDER, 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    const now = Date.now();
    const engine: EngineView = { running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now,
      lastMonitorAt: Number(laneCheckpoint('protection')!.finished_at), monitorFailing: false };
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    try { config.offline = false; expect(openPaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' }); }
    finally { config.offline = offline; }
    root = mkdtempSync(join(tmpdir(), 'mia-pg-runtime-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined; config.offline = offline; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const runtime = (over: Partial<ConstructorParameters<typeof PostgresRuntime>[1]> = {}) => new PostgresRuntime(new PostgresRehearsalSession(query, schema), {
    instanceId: HOLDER, leaseTtlMs: 60_000, cadences, riskGate: { storage: storageStatus }, market: inProcessStopMonitorMarket(), markFor: executableMarkFor,
    tickIntervalMs: 50, tickBudgetMs: 30_000, ...over });
  const count = async (table: string) => Number((await query(`SELECT count(*)::text AS n FROM ${table}`))[0].n);
  const sqliteCount = (table: string) => get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n;

  it('PostgreSQL is still refused as the financial writer', () => {
    expect(() => resolveFinancialWriter('postgres')).toThrow(/not authorized/);
    expect(resolveFinancialWriter(undefined)).toBe('sqlite');
  });

  it('a tick takes over, runs protection, and scans and decides on PostgreSQL only', async () => {
    await importSnapshot();
    const sqliteDecisions = sqliteCount('decisions'), sqliteOrders = sqliteCount('orders');
    const before = await count('decisions');
    const report = await runtime().tickOnce();
    expect(report).toMatchObject({ role: 'LEADER', protectionCompleted: true });
    expect(report!.lanes.find(l => l.lane === 'scan')).toMatchObject({ status: 'COMPLETED' });
    expect(await count('decisions')).toBeGreaterThan(before);
    expect([sqliteCount('decisions'), sqliteCount('orders')]).toEqual([sqliteDecisions, sqliteOrders]);
  });

  it('never overlaps ticks, and a drain releases the lease to a successor', async () => {
    await importSnapshot();
    const first = runtime();
    const running = first.tickOnce();
    expect(await first.tickOnce()).toBeNull();
    await running;
    // While the first holds the lease, another instance stands by.
    expect(await runtime({ instanceId: 'successor' }).tickOnce()).toMatchObject({ role: 'STANDBY' });
    expect(await first.drain()).toBe(true);
    expect(await first.tickOnce()).toBeNull();
    expect(await runtime({ instanceId: 'successor' }).tickOnce()).toMatchObject({ role: 'LEADER' });
  });

  it('runs on its timer until drained, and reports a failing tick instead of throwing', async () => {
    await importSnapshot();
    const ticks: unknown[] = [];
    const errors: unknown[] = [];
    let fail = false;
    const r = new PostgresRuntime(new PostgresRehearsalSession(async (sql, params) => {
      if (fail) throw new Error('store down');
      return query(sql, params);
    }, schema), { instanceId: HOLDER, leaseTtlMs: 60_000, cadences, riskGate: { storage: storageStatus }, market: inProcessStopMonitorMarket(),
      markFor: executableMarkFor, tickIntervalMs: 20, tickBudgetMs: 30_000, onTick: t => ticks.push(t), onError: e => errors.push(e) });
    r.start();
    expect(r.running).toBe(true);
    await expect.poll(() => ticks.length, { timeout: 20_000 }).toBeGreaterThan(0);
    fail = true;
    await expect.poll(() => errors.length + ticks.filter((t: any) => t.role !== 'LEADER').length, { timeout: 20_000 }).toBeGreaterThan(0);
    fail = false;
    await r.drain();
    expect(r.running).toBe(false);
  });
});
