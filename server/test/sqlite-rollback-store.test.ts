// BrainOS G3: exactly one authoritative financial writer. SQLite is that writer, or it is a frozen read-only source of
// record for a cutover's rollback window, opened read-only at the engine level with no writer at all.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { config } from '../src/config.js';
import { closeDb, isReadOnlyStore, openDb, run, tx } from '../src/db/db.js';
import { SCHEMA_VERSION } from '../src/db/migrations.js';
import { assertAuthoritativeWriter, authoritativeWriter, resolveFinancialWriter, resolveSqliteRole } from '../src/ops/financialWriter.js';
import { cashBalance, ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { buildApp } from '../src/index.js';
import { startBot } from '../src/bot/bot.js';

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

describe('G3 single authoritative writer', () => {
  it('names SQLite as the only writer and refuses PostgreSQL and unknown roles', () => {
    expect(resolveFinancialWriter(undefined)).toBe('sqlite');
    expect(() => resolveFinancialWriter('postgres')).toThrow(/not authorized/);
    expect(resolveSqliteRole(undefined)).toBe('authoritative');
    expect(resolveSqliteRole(' Rollback-Read-Only ')).toBe('rollback-read-only');
    expect(() => resolveSqliteRole('read-write')).toThrow(/MIA_SQLITE_ROLE/);
    expect(authoritativeWriter('sqlite', 'authoritative')).toBe('sqlite');
    expect(authoritativeWriter('sqlite', 'rollback-read-only')).toBeNull();
    expect(() => assertAuthoritativeWriter('sqlite', 'rollback-read-only')).toThrow(/^NO_AUTHORITATIVE_WRITER/);
    expect(config.sqliteRole).toBe('authoritative');
  });
});

describe('G3 SQLite as a read-only source of record', () => {
  let root: string, file: string;
  const role = config.sqliteRole;
  beforeEach(() => {
    closeDb();
    root = mkdtempSync(join(tmpdir(), 'mia-rollback-'));
    file = join(root, 'mia.db');
    openDb(file);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 2_500);
    run('PRAGMA wal_checkpoint(TRUNCATE)');
    closeDb();
  });
  afterEach(() => { closeDb(); config.sqliteRole = role; rmSync(root, { recursive: true, force: true }); });
  const readOnly = () => { config.sqliteRole = 'rollback-read-only'; };

  it('reads the recorded state and refuses every write at the engine and transaction level', () => {
    const before = sha(file);
    readOnly();
    openDb(file);
    expect(isReadOnlyStore()).toBe(true);
    expect(cashBalance(PAPER_ACCOUNT)).toBe(2_500);
    expect(() => tx(() => run(`UPDATE settings SET value='x' WHERE key='none'`))).toThrow(/^FINANCIAL_STORE_READ_ONLY/);
    // Writes that bypass tx() are refused by SQLite itself.
    expect(() => run(`INSERT INTO settings(key, value) VALUES ('g3', '1')`)).toThrow(/readonly/);
    expect(() => ledger(PAPER_ACCOUNT, 'DEPOSIT', 1)).toThrow();
    expect(() => run('CREATE TABLE g3_probe(a)')).toThrow(/readonly/);
    expect(cashBalance(PAPER_ACCOUNT)).toBe(2_500);
    closeDb();
    expect(sha(file)).toBe(before);
  });

  it('never creates or migrates a store', () => {
    readOnly();
    const missing = join(root, 'absent.db');
    expect(() => openDb(missing)).toThrow(/^READ_ONLY_STORE_MISSING/);
    expect(existsSync(missing)).toBe(false);
    expect(() => openDb(':memory:')).toThrow(/^READ_ONLY_STORE_MISSING/);

    // A store recorded at another schema version is refused, never migrated (the version row is left as found).
    const raw = new DatabaseSync(file);
    raw.prepare('UPDATE schema_migrations SET version=? WHERE version=?').run(SCHEMA_VERSION + 1, SCHEMA_VERSION);
    raw.close();
    expect(() => openDb(file)).toThrow(new RegExp(`^READ_ONLY_STORE_SCHEMA_MISMATCH: store is at v${SCHEMA_VERSION + 1}`));
    expect(isReadOnlyStore()).toBe(false);
    const check = new DatabaseSync(file, { readOnly: true });
    expect((check.prepare('SELECT MAX(version) v FROM schema_migrations').get() as { v: number }).v).toBe(SCHEMA_VERSION + 1);
    check.close();
  });

  it('refuses to start the server or the engine without an authoritative writer', async () => {
    readOnly();
    await expect(buildApp()).rejects.toThrow(/^NO_AUTHORITATIVE_WRITER/);
    expect(() => startBot()).toThrow(/^NO_AUTHORITATIVE_WRITER/);
  });
});
