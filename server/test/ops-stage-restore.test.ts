import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { freshDb } from './helpers.js';
import { closeDb, getDb } from '../src/db/db.js';
import { config } from '../src/config.js';
import { audit } from '../src/core/audit.js';
import { cashBalance, ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { writeMigrationInventory } from '../src/ops/migrationInventory.js';

const key = Buffer.alloc(32, 19);
const evidence = Buffer.alloc(32, 23);

describe('isolated migration restore', () => {
  let root: string;
  let source: string;
  let destination: string;
  const originalOffline = config.offline;
  beforeEach(() => {
    freshDb(false);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 1250.125, 'migration-fixture');
    audit('test', 'migration-fixture');
    root = mkdtempSync(join(tmpdir(), 'mia-migration-'));
    const manifest = createBackup({ dir: root, key, nowTs: 1_800_000_000_000 });
    source = join(root, manifest.file);
    destination = join(root, 'isolated');
  });
  afterEach(() => {
    config.offline = originalOffline;
    closeDb();
    rmSync(root, { recursive: true, force: true });
  });

  it('restores exact verified bytes and original evidence key while leaving live ledger untouched', () => {
    const before = cashBalance();
    const manifest = stageBackupRestore(source, destination, key, evidence);
    expect(cashBalance()).toBe(before);
    const report = JSON.parse(readFileSync(join(destination, 'restore.json'), 'utf8'));
    expect(report).toMatchObject({ sourceSha256: manifest.sha256, productionReady: false, evidenceKeyVerified: false, evidenceKeySource: 'operator-supplied' });
    expect(report.sourceDatabaseSha256).toEqual(report.stagedDatabaseSha256);
    expect(report.verification.every((check: { ok: boolean }) => check.ok)).toBe(true);
    expect(readFileSync(join(destination, 'evidence.key'), 'utf8')).toEqual(evidence.toString('hex') + '\n');
    if (process.platform !== 'win32') {
      expect(statSync(destination).mode & 0o777).toBe(0o700);
      expect(statSync(join(destination, 'mia.db')).mode & 0o777).toBe(0o600);
      expect(statSync(join(destination, 'evidence.key')).mode & 0o777).toBe(0o600);
    }
    const restored = new DatabaseSync(join(destination, 'mia.db'), { readOnly: true });
    try {
      expect(restored.prepare('SELECT SUM(amount_units) AS total FROM ledger_entries WHERE account=?').get(PAPER_ACCOUNT))
        .toEqual({ total: 125012500000 });
      expect(restored.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='migration-fixture'").get())
        .toEqual({ count: 1 });
    } finally { restored.close(); }
  });

  it('catalogues actual restored data with stable typed row digests, without exposing financial values', () => {
    const manifest = stageBackupRestore(source, destination, key, evidence);
    const report = writeMigrationInventory(destination);
    expect(report).toMatchObject({ format: 'mia-migration-inventory-v1', schema: manifest.schema,
      sourceSha256: manifest.sha256, productionReady: false, destinationVerified: false });
    expect(report.tables.find(t => t.name === 'ledger_entries')).toMatchObject({ kind: 'data', rows: '1',
      dataSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(report.tables.find(t => t.name === 'kb_chunks_fts')).toMatchObject({ kind: 'rebuild-index' });
    expect(report.tables.find(t => t.name === 'sqlite_sequence')).toMatchObject({ kind: 'sequence' });
    const written = readFileSync(join(destination, 'inventory.json'), 'utf8');
    expect(written).not.toContain('125012500000');
    expect(written).not.toContain('migration-fixture');
    expect(written).not.toContain(evidence.toString('hex'));
    if (process.platform !== 'win32') expect(statSync(join(destination, 'inventory.json')).mode & 0o777).toBe(0o600);
    expect(() => writeMigrationInventory(destination)).toThrow(/already exists/);
    const second = join(root, 'second');
    stageBackupRestore(source, second, key, evidence);
    expect(writeMigrationInventory(second)).toEqual(report);
  });

  it('distinguishes adjacent integers above JavaScript safe precision during migration', () => {
    const db = getDb();
    db.exec('CREATE TABLE inventory_precision_fixture (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL)');
    db.prepare('INSERT INTO inventory_precision_fixture (id, amount) VALUES (?, ?)').run(1, 9007199254740992n);
    const first = createBackup({ dir: root, key, nowTs: 1_800_000_002_000 });
    stageBackupRestore(join(root, first.file), destination, key, evidence);
    const a = writeMigrationInventory(destination).tables.find(t => t.name === 'inventory_precision_fixture');
    db.prepare('UPDATE inventory_precision_fixture SET amount=? WHERE id=1').run(9007199254740993n);
    const second = createBackup({ dir: root, key, nowTs: 1_800_000_003_000 });
    const secondDir = join(root, 'precision-second');
    stageBackupRestore(join(root, second.file), secondDir, key, evidence);
    const b = writeMigrationInventory(secondDir).tables.find(t => t.name === 'inventory_precision_fixture');
    expect(a?.rows).toBe('1');
    expect(b?.rows).toBe('1');
    expect(a?.dataSha256).not.toBe(b?.dataSha256);
  });

  it('refuses altered or actively opened staged databases and missing destination safely', () => {
    expect(() => writeMigrationInventory(destination)).toThrow(/does not exist/);
    expect(existsSync(destination)).toBe(false);
    stageBackupRestore(source, destination, key, evidence);
    const dbFile = join(destination, 'mia.db');
    writeFileSync(dbFile + '-wal', 'not an isolated snapshot', { mode: 0o600 });
    expect(() => writeMigrationInventory(destination)).toThrow(/sidecars/);
    rmSync(dbFile + '-wal');
    const bytes = readFileSync(dbFile);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(dbFile, bytes);
    expect(() => writeMigrationInventory(destination)).toThrow(/checksum/);
    expect(existsSync(join(destination, 'inventory.json'))).toBe(false);
  });

  it('runs the inventory CLI without initializing the configured data directory', () => {
    stageBackupRestore(source, destination, key, evidence);
    const missing = join(root, 'must-not-create');
    const env = { ...process.env, MIA_OFFLINE: '1', MIA_DATA_DIR: missing };
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/ops/backup-cli.ts', 'inventory', destination],
      { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 10000 });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('Destination and production readiness are NOT certified');
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(join(destination, 'inventory.json'))).toBe(true);
  });

  it('rejects a wrong backup key with no destination side effects', () => {
    expect(() => stageBackupRestore(source, destination, Buffer.alloc(32, 99), evidence)).toThrow(/decrypt/);
    expect(existsSync(destination)).toBe(false);
  });

  it('rejects tampering and does not restore a changed snapshot', () => {
    const changed = readFileSync(source);
    changed[changed.length - 20] ^= 1;
    writeFileSync(source, changed);
    expect(() => stageBackupRestore(source, destination, key, evidence)).toThrow(/checksum/);
    expect(existsSync(destination)).toBe(false);
  });

  it('does not overwrite an existing directory or its database', () => {
    mkdirSync(destination, { mode: 0o700 });
    const existing = join(destination, 'mia.db');
    writeFileSync(existing, 'protected fixture', { mode: 0o600 });
    expect(() => stageBackupRestore(source, destination, key, evidence)).toThrow();
    expect(readFileSync(existing, 'utf8')).toBe('protected fixture');
  });

  it('refuses the configured data directory and an online restore', () => {
    expect(() => stageBackupRestore(source, config.dataDir, key, evidence)).toThrow(/outside the active/);
    config.offline = false;
    expect(() => stageBackupRestore(source, destination, key, evidence)).toThrow(/MIA_OFFLINE=1/);
    expect(existsSync(destination)).toBe(false);
  });

  it('runs the real staging CLI without initializing source data or starting BrainOS', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, MIA_OFFLINE: '1', MIA_BACKUP_KEY: key.toString('hex'), MIA_EVIDENCE_KEY: evidence.toString('hex') };
    delete env.MIA_DATA_DIR;
    const cwd = fileURLToPath(new URL('../', import.meta.url));
    const args = ['--import', 'tsx', 'src/ops/backup-cli.ts', 'stage', source, destination];
    const missingDir = join(root, 'must-not-create');
    const refused = spawnSync(process.execPath, args, { cwd, env: { ...env, MIA_DATA_DIR: missingDir }, encoding: 'utf8', timeout: 10000 });
    expect(refused.status).toBe(1);
    expect(existsSync(missingDir)).toBe(false);
    expect(existsSync(destination)).toBe(false);
    const staged = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 10000 });
    expect(staged.status).toBe(0);
    expect(staged.stdout).toContain('Production readiness is NOT certified');
    expect(staged.stdout + staged.stderr).not.toContain(evidence.toString('hex'));
    expect(existsSync(join(destination, 'restore.json'))).toBe(true);
  });

  it('refuses a plaintext backup', () => {
    const plain = createBackup({ dir: root, key: null, nowTs: 1_800_000_001_000 });
    expect(() => stageBackupRestore(join(root, plain.file), destination, key, evidence)).toThrow(/encrypted/);
    expect(existsSync(destination)).toBe(false);
  });
});
