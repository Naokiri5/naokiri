// BrainOS G2: storage capacity of the PostgreSQL database for the risk gate. A managed host has no visible disk, so the
// database size is measured against the stated plan quota with the SQLite volume's thresholds; anything unknown denies.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument } from './helpers.js';
import { closeDb } from '../src/db/db.js';
import { MIA_ENV_VARS } from '../src/config.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { postgresStorageQuotaBytes, postgresStorageStatus } from '../src/ops/postgresStorage.js';
import { STORAGE_THRESHOLDS, storageStatus } from '../src/ops/storage.js';
import { market } from '../src/market/store.js';
import { evaluateRisk, type RiskProposal } from '../src/risk/gate.js';
import { readRiskPostgres } from '../src/risk/postgresGate.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';

const MB = 1024 * 1024;
const fixed = (bytes: unknown): PgQuery => async () => [{ bytes }];

describe('PostgreSQL storage capacity', () => {
  it('parses the quota strictly and registers the variable', () => {
    expect(postgresStorageQuotaBytes({ MIA_POSTGRES_STORAGE_QUOTA_MB: '512' })).toBe(512 * MB);
    for (const raw of [undefined, '', '0', '-5', '1.5', '10GB', '0512', '9999999999'])
      expect(postgresStorageQuotaBytes({ MIA_POSTGRES_STORAGE_QUOTA_MB: raw })).toBeNull();
    expect(MIA_ENV_VARS).toContain('MIA_POSTGRES_STORAGE_QUOTA_MB');
  });

  it('classifies size against the quota with the SQLite thresholds', async () => {
    const quota = 1000 * MB;
    expect((await postgresStorageStatus(fixed(String(100 * MB)), quota, 7)))
      .toEqual({ level: 'OK', freeBytes: 900 * MB, totalBytes: quota, databaseBytes: 100 * MB, checkedAt: 7 });
    expect((await postgresStorageStatus(fixed(String(900 * MB)), quota, 7)).level).toBe('LOW');
    expect((await postgresStorageStatus(fixed(String(980 * MB)), quota, 7)).level).toBe('CRITICAL');
    // Over the quota: free is clamped to zero, never negative.
    expect(await postgresStorageStatus(fixed(String(1200 * MB)), quota, 7)).toMatchObject({ level: 'CRITICAL', freeBytes: 0 });
    // A small quota still keeps the absolute reserve.
    expect((await postgresStorageStatus(fixed(String(10 * MB)), 30 * MB, 7)).level).toBe('CRITICAL');
    expect(STORAGE_THRESHOLDS.criticalMinBytes).toBe(25 * MB);
  });

  it('is UNKNOWN without a quota, on a failed read or an implausible size', async () => {
    expect(await postgresStorageStatus(fixed('4096'), null, 7)).toEqual({ level: 'UNKNOWN', freeBytes: null, totalBytes: null, databaseBytes: 4096, checkedAt: 7 });
    expect((await postgresStorageStatus(async () => { throw new Error('down'); }, 1000 * MB, 7)).level).toBe('UNKNOWN');
    for (const bytes of [null, '-1', 'abc', '99999999999999999999']) expect((await postgresStorageStatus(fixed(bytes), 1000 * MB, 7)).level).toBe('UNKNOWN');
  });

  describe('in the risk gate', () => {
    let root: string, pg: PGlite | undefined, query: PgQuery, id: string, last: number;
    const schema = 'mia_rehearsal_storage';
    beforeEach(async () => {
      freshDb(); market.reset();
      ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
      acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
      root = mkdtempSync(join(tmpdir(), 'mia-pg-storage-'));
      const backup = createBackup({ dir: root, key: Buffer.alloc(32, 7), nowTs: Date.now() });
      const stage = join(root, 'stage');
      stageBackupRestore(join(root, backup.file), stage, Buffer.alloc(32, 7), Buffer.alloc(32, 9));
      const db = new PGlite(); pg = db;
      query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
      await importPostgresSnapshot(stage, schema, query);
      await query(`SET search_path TO ${schema}`);
    });
    afterEach(async () => { await pg?.close(); pg = undefined; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });
    const prop = (): RiskProposal => ({ instrumentId: id, strategyId: 'trend_pullback', side: 'buy', entryPrice: last,
      stopPrice: last * 0.97, idempotencyKey: 'k-storage', traceId: 't' });
    const gate = (storageQuotaBytes: number | null, nowTs: number) =>
      readRiskPostgres(new PostgresRehearsalSession(query, schema), prop(), nowTs, { storageQuotaBytes });

    it('measures the real database and otherwise reaches the SQLite decision', async () => {
      const [{ bytes }] = await query('SELECT pg_database_size(current_database())::text AS bytes');
      expect(Number(bytes)).toBeGreaterThan(0);
      const nowTs = Date.now();
      const sqlite = evaluateRisk(prop(), nowTs);
      const postgres = await gate(100_000 * MB, nowTs);
      expect(postgres.evaluated.storage).toBe('OK');
      expect(sqlite.evaluated.storage).toBe(storageStatus(nowTs).level);
      expect({ ...postgres, evaluated: { ...postgres.evaluated, storage: undefined } })
        .toEqual({ ...sqlite, evaluated: { ...sqlite.evaluated, storage: undefined } });
    });

    it('denies new exposure when the quota is nearly used or not stated', async () => {
      const [{ bytes }] = await query('SELECT pg_database_size(current_database())::text AS bytes');
      const full = await gate(Number(bytes) + MB, Date.now());
      expect(full.decision).toBe('DENY');
      expect(full.reasonCodes).toContain('STORAGE_CRITICAL: database volume too full to accept new exposure safely');
      const unstated = await gate(null, Date.now());
      expect(unstated.decision).toBe('DENY');
      expect(unstated.reasonCodes).toContain('STORAGE_UNKNOWN: database volume too full to accept new exposure safely');
    });
  });
});
