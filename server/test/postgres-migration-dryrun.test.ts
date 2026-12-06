import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb } from './helpers.js';
import { closeDb, getDb } from '../src/db/db.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { writeMigrationInventory } from '../src/ops/migrationInventory.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { canonicalMigrationChecksums } from '../src/db/migrations.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';

const schema = 'mia_rehearsal_dryrun';
const key = Buffer.alloc(32, 17);
const evidence = Buffer.alloc(32, 19);

describe('PostgreSQL full dry run and transaction certainty', () => {
  let root: string, stage: string;
  let pg: PGlite;
  let query: PgQuery;
  beforeEach(async () => {
    freshDb(false);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 123.45, 'synthetic-dry-run');
    getDb().prepare("INSERT INTO chat(id,ts,role,content) VALUES(3,1,'user','fixture')").run();
    root = mkdtempSync(join(tmpdir(), 'mia-pg-dryrun-'));
    const backup = createBackup({ dir: root, key, nowTs: 1_800_000_000_000 });
    stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    query = async (sql, params = []) => (await pg.query<Record<string, unknown>>(sql, params)).rows;
    await query('SELECT 1');
  });
  afterEach(async () => {
    await pg?.close();
    closeDb();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  const existingSchema = () => query('SELECT schema_name FROM information_schema.schemata WHERE schema_name=$1', [schema]);

  it('fails closed before schema creation if the advisory lock is not acquired', async () => {
    let createAttempted = false;
    const denied: PgQuery = async (sql, params) => {
      if (sql.startsWith('SELECT pg_try_advisory_xact_lock')) return [{ locked: false }];
      if (sql.startsWith('CREATE SCHEMA')) createAttempted = true;
      return query(sql, params);
    };
    await expect(importPostgresSnapshot(stage, schema, denied)).rejects.toThrow(/rehearsal advisory lock/);
    expect(createAttempted).toBe(false);
    expect(await existingSchema()).toEqual([]);
    expect(await importPostgresSnapshot(stage, schema, query, { dryRun: true })).toMatchObject({ destinationVerified: true, persisted: false });
  }, 60_000);

  it('runs a real verified import, leaves no schema, can repeat identically and never overwrites a committed target', async () => {
    const inventory = writeMigrationInventory(stage);
    const first = await importPostgresSnapshot(stage, schema, query, { dryRun: true });
    expect(first).toMatchObject({ dryRun: true, persisted: false, destinationVerified: true, runtimeActivated: false, productionReady: false });
    const expected = inventory.tables.filter(t => t.kind === 'data').map(({ name, rows, dataSha256 }) => ({ name, rows, dataSha256 }));
    expect(first.verifiedTables).toEqual(expected);
    expect(first.canonicalMigrationChecksums).toEqual(canonicalMigrationChecksums(first.sourceSchema));
    expect(first.canonicalMigrationChecksums.map(x => x.version)).toEqual(Array.from({ length: first.sourceSchema }, (_, i) => i + 1));
    expect(first.canonicalMigrationChecksums.every(x => /^[0-9a-f]{64}$/.test(x.sha256))).toBe(true);
    expect(first.sequences.find(s => s.table === 'chat')).toMatchObject({ lastValue: '3', called: true });
    expect(await existingSchema()).toEqual([]);

    const repeated = await importPostgresSnapshot(stage, schema, query, { dryRun: true });
    expect(repeated).toEqual(first);
    expect(await existingSchema()).toEqual([]);

    const committed = await importPostgresSnapshot(stage, schema, query);
    expect(committed).toEqual({ ...first, dryRun: false, persisted: true });
    const receipts = await query(`SELECT receipt FROM ${schema}.mia_migration_receipt`);
    expect(receipts).toEqual([{ receipt: committed }]);
    await expect(importPostgresSnapshot(stage, schema, query, { dryRun: true })).rejects.toThrow(/target transaction/);
    expect(await query(`SELECT receipt FROM ${schema}.mia_migration_receipt`)).toEqual(receipts);
    expect(await query(`SELECT amount_units::text AS units FROM ${schema}.ledger_entries`)).toEqual([{ units: '12345000000' }]);
  }, 60_000);

  it('never reports successful dry-run verification if rollback acknowledgement is lost', async () => {
    let terminalCommands = 0;
    const loseRollback: PgQuery = async (sql, params) => {
      const result = await query(sql, params);
      if (sql === 'ROLLBACK' || sql === 'COMMIT') {
        terminalCommands++;
        throw new Error('synthetic connection interruption');
      }
      return result;
    };
    await expect(importPostgresSnapshot(stage, schema, loseRollback, { dryRun: true })).rejects.toThrow(/dry-run rollback outcome unconfirmed/);
    expect(terminalCommands).toBe(1);
    expect(await existingSchema()).toEqual([]);
  }, 60_000);

  it('never retries or reports a committed import when commit acknowledgement is lost', async () => {
    let terminalCommands = 0;
    const loseCommit: PgQuery = async (sql, params) => {
      const result = await query(sql, params);
      if (sql === 'ROLLBACK' || sql === 'COMMIT') {
        terminalCommands++;
        throw new Error('synthetic connection interruption');
      }
      return result;
    };
    await expect(importPostgresSnapshot(stage, schema, loseCommit)).rejects.toThrow(/commit outcome unconfirmed/);
    expect(terminalCommands).toBe(1);
    expect(await existingSchema()).toEqual([{ schema_name: schema }]);
    const receipt = (await query(`SELECT receipt FROM ${schema}.mia_migration_receipt`))[0].receipt;
    expect(receipt).toMatchObject({ dryRun: false, persisted: true, productionReady: false });
    await expect(importPostgresSnapshot(stage, schema, query)).rejects.toThrow(/target transaction/);
    expect(await query(`SELECT receipt FROM ${schema}.mia_migration_receipt`)).toEqual([{ receipt }]);
  }, 60_000);
});
