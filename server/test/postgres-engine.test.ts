// BrainOS G3: the engine driven over the PostgreSQL rehearsal store (exec/postgresEngine.ts). A tick holds the lease on
// PostgreSQL, takes over only after the integrity checks pass there, runs protection first, and hands the scan's
// decisions to the entry lane only after that protection completed. SQLite is never written by the driver.
import { storageStatus } from '../src/ops/storage.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { mirrorEntryEvidence, seedFixtureEntryEvidence } from './entryFixtures.js';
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
import { PostgresEngine, type PostgresEngineHost } from '../src/exec/postgresEngine.js';
import type { DecisionReport } from '../src/decision/engine.js';

const key = Buffer.alloc(32, 101);
const evidence = Buffer.alloc(32, 103);
const schema = 'mia_rehearsal_engine';
// Every lane is due on every tick (1 ms cadence), so each tick runs protection before any entry.
const cadences = Object.fromEntries(BRAINOS_LANES.map(l => [l, 1])) as LaneCadences;
const HOLDER = 'pg-engine-holder';

function entryReport(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date(Date.now() - 1).toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-engine',
    asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}

describe('PostgreSQL engine driver', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence, instrument: string, last: number;
  const offline = config.offline;
  beforeEach(() => {
    freshDb(); market.reset();
    ({ inst: { id: instrument }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    setupOwner('engine driver fixture passphrase');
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
    root = mkdtempSync(join(tmpdir(), 'mia-pg-engine-'));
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
  /** An engine whose scan hands over the given decisions (their evidence copied to PostgreSQL first, as a scan would write it). */
  const engine = (decisions: DecisionReport[], over: Partial<PostgresEngineHost> = {}) => new PostgresEngine(new PostgresRehearsalSession(query, schema), {
    instanceId: HOLDER, leaseTtlMs: 60_000, cadences, riskGate: { storage: storageStatus }, market: inProcessStopMonitorMarket(), markFor: executableMarkFor,
    scan: async onReport => { for (const d of decisions) { await mirrorEntryEvidence(query, d); await onReport(d); } }, ...over });
  const count = async (table: string) => Number((await query(`SELECT count(*)::text AS n FROM ${table}`))[0].n);
  const sqliteCount = (table: string) => get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n;

  it('takes over after integrity passes, runs protection first, then books the scan decision on PostgreSQL only', async () => {
    await importSnapshot();
    const sqlitePositions = sqliteCount('positions'), sqliteOrders = sqliteCount('orders');
    const report = await engine([entryReport(instrument, last)]).tick(10_000);
    expect(report).toMatchObject({ role: 'LEADER', reason: null, protectionCompleted: true, monitorFailing: false });
    expect(report.takeover?.ok).toBe(true);
    expect(report.lanes.find(l => l.lane === 'protection')).toMatchObject({ status: 'COMPLETED' });
    expect(report.lanes.find(l => l.lane === 'scan')).toMatchObject({ status: 'COMPLETED' });
    expect(report.entries).toEqual([expect.objectContaining({ kind: 'ENTRY', result: expect.objectContaining({ ok: true }) })]);
    expect(await count(`positions WHERE status='OPEN'`)).toBe(1);
    // The integrity result for this generation is on PostgreSQL; SQLite gained nothing.
    const stored = JSON.parse(String((await query('SELECT value FROM settings WHERE key=$1', [RUNTIME_INTEGRITY_KEY]))[0].value));
    expect(stored).toMatchObject({ ok: true, source: 'takeover', fence: { holder: HOLDER } });
    expect([sqliteCount('positions'), sqliteCount('orders')]).toEqual([sqlitePositions, sqliteOrders]);
  });

  it('stays on standby while another holder owns the PostgreSQL lease, and runs nothing', async () => {
    await importSnapshot();
    const before = await count('orders');
    const report = await engine([entryReport(instrument, last)], { instanceId: 'someone-else' }).tick(10_000);
    expect(report).toMatchObject({ role: 'STANDBY', fence: null, lanes: [], entries: [] });
    expect(await count('orders')).toBe(before);
  });

  it('a failed protection pass denies every entry: the scan never runs', async () => {
    await importSnapshot();
    // One engine across ticks; its market and the scan's decisions change between them.
    const decisions: DecisionReport[] = [entryReport(instrument, last)];
    let feedDown = false;
    const live = inProcessStopMonitorMarket();
    const driver = engine([], {
      market: { ...live, quote: (i: string) => { if (feedDown) throw new Error('market feed down'); return live.quote(i); } },
      scan: async onReport => { for (const d of decisions.splice(0)) { await mirrorEntryEvidence(query, d); await onReport(d); } },
    });
    const seed = await driver.tick(10_000);
    expect(seed.entries).toEqual([expect.objectContaining({ kind: 'ENTRY', result: expect.objectContaining({ ok: true }) })]);
    // An open position whose market can no longer be read: the stop monitor fails, so protection fails.
    feedDown = true;
    decisions.push(entryReport(instrument, last));
    const orders = await count('orders');
    const report = await driver.tick(10_000);
    expect(report).toMatchObject({ role: 'LEADER', protectionCompleted: false, monitorFailing: true, entries: [] });
    expect(report.lanes.find(l => l.lane === 'scan')).toMatchObject({ status: 'SKIPPED', reason: 'protection_not_completed' });
    expect(await count('orders')).toBe(orders);
  });

  it('refuses the takeover and releases the lease when an integrity check fails', async () => {
    await importSnapshot();
    await query(`UPDATE audit_log SET detail='tampered' WHERE id=(SELECT MIN(id) FROM audit_log)`);
    const before = await count('orders');
    const driver = engine([entryReport(instrument, last)]);
    const report = await driver.tick(10_000);
    expect(report).toMatchObject({ role: 'STANDBY', fence: null, lanes: [], entries: [] });
    expect(report.reason).toMatch(/^TAKEOVER_REFUSED: audit chain: broken at entry/);
    expect(report.takeover?.ok).toBe(false);
    expect(await query(`SELECT 1 FROM runtime_leases WHERE name='engine'`)).toHaveLength(0);
    // A refused engine does not retry on its own: the owner investigates first.
    expect(await driver.tick(10_000)).toMatchObject({ role: 'STANDBY', reason: report.reason });
    expect(await count('orders')).toBe(before);
  });

  // The engine's internals, for the failure-injection tests below.
  const parts = (driver: PostgresEngine) => driver as unknown as { integrity: { check: Function; store: Function }; approvals: { expire: Function }; sessions: { recoverAfterTakeover: Function } };
  const leaseRows = () => query(`SELECT holder FROM runtime_leases WHERE name='engine'`);
  const openPositions = () => count(`positions WHERE status='OPEN'`);

  it('a takeover check that throws counts as a failed check: refused and released, never a held lease without protection', async () => {
    await importSnapshot();
    const driver = engine([entryReport(instrument, last)]);
    parts(driver).integrity.check = async () => { throw new Error('snapshot unavailable'); };
    const report = await driver.tick(10_000);
    expect(report).toMatchObject({ role: 'STANDBY', fence: null, lanes: [] });
    expect(report.reason).toBe('TAKEOVER_REFUSED: takeover verification: snapshot unavailable');
    expect(await leaseRows()).toHaveLength(0);
  });

  it('a failed approval expiry at takeover refuses and releases the lease', async () => {
    await importSnapshot();
    const driver = engine([entryReport(instrument, last)]);
    parts(driver).approvals.expire = async () => { throw new Error('approvals table locked'); };
    const report = await driver.tick(10_000);
    expect(report).toMatchObject({ role: 'STANDBY', fence: null, lanes: [] });
    expect(report.reason).toBe('TAKEOVER_REFUSED: approval expiry: approvals table locked');
    expect(await leaseRows()).toHaveLength(0);
  });

  it('a failed integrity store still protects, but without a stored record for this generation every online entry is denied', async () => {
    await importSnapshot();
    await query('DELETE FROM settings WHERE key=$1', [RUNTIME_INTEGRITY_KEY]);
    // Online: the entry authority requires this generation's integrity proof (offline evaluation skips it, as on SQLite).
    const driver = engine([entryReport(instrument, last)], { offline: false });
    parts(driver).integrity.store = async () => { throw new Error('settings write failed'); };
    const report = await driver.tick(10_000);
    expect(report).toMatchObject({ role: 'LEADER', protectionCompleted: true });
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]).toMatchObject({ result: { ok: false, reason: 'SESSION_INTEGRITY_UNVERIFIED' } });
    expect(await openPositions()).toBe(0);
  });

  it('online, with the takeover record stored, the same entry books (the control for the case above)', async () => {
    await importSnapshot();
    await query('DELETE FROM settings WHERE key=$1', [RUNTIME_INTEGRITY_KEY]);
    const report = await engine([entryReport(instrument, last)], { offline: false }).tick(10_000);
    expect(report.entries).toEqual([expect.objectContaining({ kind: 'ENTRY', result: expect.objectContaining({ ok: true }) })]);
  });

  it('a failed session recovery is noted, and the engine still leads and protects', async () => {
    await importSnapshot();
    const driver = engine([]);
    parts(driver).sessions.recoverAfterTakeover = async () => { throw new Error('session row locked'); };
    const report = await driver.tick(10_000);
    expect(report).toMatchObject({ role: 'LEADER', protectionCompleted: true });
    expect(driver.lastError).toBe('session recovery: session row locked');
  });

  it('an entries-only failure (historical fill evidence) keeps protection running and denies entries', async () => {
    await importSnapshot();
    const driver = engine([entryReport(instrument, last)]);
    parts(driver).integrity.check = async () => ({ ok: false, checks: [{ name: 'paper fill evidence', ok: false, detail: 'fill price mismatch', entriesOnly: true }] });
    const report = await driver.tick(10_000);
    expect(report).toMatchObject({ role: 'LEADER', reason: null, protectionCompleted: true });
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]).not.toMatchObject({ result: expect.objectContaining({ ok: true }) });
    expect(await openPositions()).toBe(0);
  });

  it('losing the lease during the scan returns the engine to standby', async () => {
    await importSnapshot();
    const driver = engine([], { scan: async () => { await query(`UPDATE runtime_leases SET holder='someone-else' WHERE name='engine'`); } });
    const report = await driver.tick(10_000);
    expect(report).toMatchObject({ role: 'STANDBY', reason: 'LEASE_LOST' });
    expect(await openPositions()).toBe(0);
  });

  it('the background lane refreshes a stale integrity record for this generation (source runtime)', async () => {
    await importSnapshot();
    const driver = engine([]);
    const first = await driver.tick(10_000);
    expect(first.integrity).toBeNull();
    const stale = JSON.parse(String((await query('SELECT value FROM settings WHERE key=$1', [RUNTIME_INTEGRITY_KEY]))[0].value));
    stale.checkedAt -= 2 * 60 * 60_000;
    await query('UPDATE settings SET value=$2 WHERE key=$1', [RUNTIME_INTEGRITY_KEY, JSON.stringify(stale)]);
    const second = await driver.tick(10_000);
    expect(second.integrity).toMatchObject({ ok: true, source: 'runtime', fence: { holder: HOLDER } });
    expect(second.integrity!.checkedAt).toBeGreaterThan(stale.checkedAt);
  });
});
