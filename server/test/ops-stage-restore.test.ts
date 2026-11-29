import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { freshDb } from './helpers.js';
import { closeDb } from '../src/db/db.js';
import { config } from '../src/config.js';
import { audit } from '../src/core/audit.js';
import { cashBalance, ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';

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
