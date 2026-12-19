// BrainOS G3: the engine's takeover integrity on the PostgreSQL rehearsal store (ops/postgresIntegrity.ts) reaches the
// same checks and verdicts as the incumbent SQLite takeoverIntegrity, and its stored result is the one the PostgreSQL
// entry authority reads for the current lease generation.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { submitFixtureEntry, seedFixtureEntryEvidence } from './entryFixtures.js';
import { closeDb } from '../src/db/db.js';
import { config } from '../src/config.js';
import { openPaperSpotSession } from '../src/ops/durableSession.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import type { EngineView } from '../src/ops/readiness.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { takeoverIntegrity } from '../src/ops/integrity.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresIntegrity } from '../src/ops/postgresIntegrity.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { postgresRuntimeIntegrity } from '../src/ops/postgresRuntimeIntegrity.js';
import { market } from '../src/market/store.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import type { DecisionReport } from '../src/decision/engine.js';

const key = Buffer.alloc(32, 91);
const evidence = Buffer.alloc(32, 93);
const schema = 'mia_rehearsal_integrity';
type Check = { name: string; ok: boolean; detail: string; entriesOnly?: true };
/** Names and verdicts; quick_check's detail differs by engine by design (SQLite pages vs a PostgreSQL server). */
const verdicts = (r: { ok: boolean; checks: Check[] }) => ({ ok: r.ok, checks: r.checks.map(c => ({ name: c.name, ok: c.ok,
  detail: c.name === 'quick_check' ? '' : c.detail, entriesOnly: c.entriesOnly })) });

describe('takeover integrity: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence, instrument: string, last: number;
  const offline = config.offline;
  beforeEach(() => {
    freshDb(); market.reset();
    ({ inst: { id: instrument }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    setupOwner('integrity paired fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'pg-integrity-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    const now = Date.now();
    const engine: EngineView = { running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now,
      lastMonitorAt: Number(laneCheckpoint('protection')!.finished_at), monitorFailing: false };
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    try { config.offline = false; expect(openPaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' }); }
    finally { config.offline = offline; }
    root = mkdtempSync(join(tmpdir(), 'mia-integrity-'));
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
  const integrity = () => new PostgresIntegrity(new PostgresRehearsalSession(query, schema));
  function openPosition() {
    const report = seedFixtureEntryEvidence({ createdAt: new Date(Date.now() - 1).toISOString(), id: `dec_int_${Date.now()}`, candidateId: `cand_int_${Date.now()}`,
      traceId: 'tr-int', asset: 'ETHUSDT', instrumentId: instrument, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' },
      regime: 'TREND_UP', entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 1, r: 1.5 }],
      consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
      decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } } as unknown as DecisionReport);
    expect(submitFixtureEntry(report, 'bot', Date.now(), fence)).toMatchObject({ ok: true });
  }

  it('passes the same checks on a clean store, including an open position with its protective stop', async () => {
    openPosition();
    await importSnapshot();
    const sqlite = takeoverIntegrity(), postgres = await integrity().check(Date.now());
    expect(sqlite.ok).toBe(true);
    expect(verdicts(postgres)).toEqual(verdicts(sqlite));
    expect(postgres.checks.map(c => c.name)).toEqual(['quick_check', 'schema', 'audit chain', 'decision memory chain', 'ledger reconcile', 'paper fill evidence', 'protective stops']);
  });

  it('fails the same checks for a broken audit chain and an unprotected open position', async () => {
    openPosition();
    await importSnapshot();
    await query(`UPDATE audit_log SET detail='tampered' WHERE id=(SELECT MIN(id) FROM audit_log)`);
    await query(`UPDATE orders SET status='CANCELLED' WHERE purpose='PROTECTIVE_STOP'`);
    const result = await integrity().check(Date.now());
    expect(result.ok).toBe(false);
    const failed = Object.fromEntries(result.checks.filter(c => !c.ok).map(c => [c.name, c.detail]));
    expect(Object.keys(failed).sort()).toEqual(['audit chain', 'protective stops']);
    expect(failed['protective stops']).toMatch(/^1 open position\(s\) without a matching active stop/);
  });

  it('stores the result under the fence; the entry authority accepts it only for that lease generation', async () => {
    await importSnapshot();
    const at = Date.now();
    const checks = await integrity().check(at);
    const record = await integrity().store(checks, 'takeover', fence);
    expect(record).toMatchObject({ ok: true, source: 'takeover', fence });
    const read = (f?: LeaseFence) => new PostgresRehearsalSession(query, schema).readSnapshot(q => postgresRuntimeIntegrity(q, Date.now(), f));
    expect(await read(fence)).toMatchObject({ ok: true });
    expect(await read({ ...fence, epoch: fence.epoch + 1 })).toMatchObject({ ok: false });
    // A store under a lost fence writes nothing.
    await expect(integrity().store(checks, 'takeover', { ...fence, holder: 'someone-else' })).rejects.toThrow();
    expect(await read(fence)).toMatchObject({ ok: true });
  });
});
