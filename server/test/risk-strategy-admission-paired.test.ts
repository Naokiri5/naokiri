// PHOENIX PH03: strategy admission (owner suspension list and lifecycle row) must read the same facts, and reach the
// same reason codes, from the incumbent SQLite store and from the PostgreSQL rehearsal of the same snapshot.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb } from './helpers.js';
import { closeDb, get, run } from '../src/db/db.js';
import { setupOwner } from '../src/api/auth.js';
import { setSetting } from '../src/core/settings.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { strategyAdmissionFacts, strategyAdmissionVerdict } from '../src/risk/strategyAdmissionContract.js';
import { readStrategyAdmissionSqlite } from '../src/risk/sqliteStrategyAdmission.js';
import { readStrategyAdmissionPostgres } from '../src/risk/postgresStrategyAdmission.js';

const key = Buffer.alloc(32, 91);
const evidence = Buffer.alloc(32, 93);
const schema = 'mia_rehearsal_admission';

describe('strategy admission: SQLite and PostgreSQL rehearsal agree', () => {
  let root: string, pg: PGlite, query: PgQuery;
  beforeEach(() => {
    freshDb(false);
    setupOwner('strategy admission fixture passphrase');
    root = mkdtempSync(join(tmpdir(), 'mia-admission-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined as unknown as PGlite; closeDb(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    query = async (sql, params = []) => (await pg.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const session = () => new PostgresRehearsalSession(query, schema);
  const version = () => get<{ version: string }>("SELECT version FROM strategies WHERE id='trend_pullback'")!.version;

  it('reads identical facts and reaches identical verdicts across the fixture cases', async () => {
    run("UPDATE strategies SET status='PAPER' WHERE id='trend_pullback'");
    run("UPDATE strategies SET status='LIVE_CANDIDATE' WHERE id='range_reversion'");
    setSetting('suspendedStrategies', ['range_reversion', 'other']);
    await importSnapshot();
    const v = version();
    const cases: Array<[string, string | undefined]> = [
      ['trend_pullback', undefined], ['trend_pullback', v], ['trend_pullback', 'bogus'],
      ['range_reversion', undefined], ['no_such_strategy', undefined],
    ];
    for (const [strategyId, strategyVersion] of cases) {
      const sqlite = readStrategyAdmissionSqlite({ strategyId });
      const postgres = await readStrategyAdmissionPostgres(session(), { strategyId });
      expect(postgres).toEqual(sqlite);
      expect(strategyAdmissionVerdict(postgres, strategyId, strategyVersion)).toEqual(strategyAdmissionVerdict(sqlite, strategyId, strategyVersion));
    }
    expect(strategyAdmissionVerdict(await readStrategyAdmissionPostgres(session(), { strategyId: 'trend_pullback' }), 'trend_pullback', 'bogus'))
      .toEqual({ deny: ['STRATEGY_VERSION_MISMATCH'], qualify: false });
    expect(strategyAdmissionVerdict(await readStrategyAdmissionPostgres(session(), { strategyId: 'range_reversion' }), 'range_reversion', undefined))
      .toEqual({ deny: ['STRATEGY_SUSPENDED:range_reversion'], qualify: true });
    expect(strategyAdmissionVerdict(await readStrategyAdmissionPostgres(session(), { strategyId: 'no_such_strategy' }), 'no_such_strategy', undefined))
      .toEqual({ deny: ['STRATEGY_NOT_REGISTERED:no_such_strategy'], qualify: false });
  });

  it('orders suspension before a promotion failure and withholds qualification', async () => {
    setSetting('suspendedStrategies', ['trend_pullback']);
    await importSnapshot();
    const facts = await readStrategyAdmissionPostgres(session(), { strategyId: 'trend_pullback' });
    expect(facts).toEqual(readStrategyAdmissionSqlite({ strategyId: 'trend_pullback' }));
    const status = facts.strategy!.status;
    expect(strategyAdmissionVerdict(facts, 'trend_pullback', undefined)).toEqual({
      deny: ['STRATEGY_SUSPENDED:trend_pullback', `STRATEGY_NOT_PROMOTED:trend_pullback is ${status} (promote to PAPER in Strategy Lab)`], qualify: false });
  });

  it('fails closed in both stores on a corrupt or non-list suspension setting', async () => {
    run("INSERT INTO settings(key,value,updated_at) VALUES ('suspendedStrategies','{not json',1)");
    await importSnapshot();
    const corrupt = () => { try { JSON.parse('{not json'); } catch (e: any) { return String(e.message); } return ''; };
    expect(() => readStrategyAdmissionSqlite({ strategyId: 'trend_pullback' })).toThrow(corrupt());
    await expect(readStrategyAdmissionPostgres(session(), { strategyId: 'trend_pullback' })).rejects.toThrow(corrupt());
    run("UPDATE settings SET value='\"trend_pullback\"' WHERE key='suspendedStrategies'");
    expect(() => readStrategyAdmissionSqlite({ strategyId: 'trend_pullback' })).toThrow('SUSPENDED_STRATEGIES_INVALID');
    expect(() => strategyAdmissionFacts('x', { suspended: { value: '5' } })).toThrow('SUSPENDED_STRATEGIES_INVALID');
    // Malformed list entries cannot name who is suspended; a lifecycle row with non-text fields is corrupt.
    for (const value of ['[{"id":"x"}]', '[""]', '["x", null]'])
      expect(() => strategyAdmissionFacts('x', { suspended: { value } })).toThrow('SUSPENDED_STRATEGIES_INVALID');
    expect(() => strategyAdmissionFacts('x', { strategy: { status: 'PAPER', version: null } })).toThrow('STRATEGY_ROW_INVALID');
    expect(() => strategyAdmissionFacts('x', { strategy: { status: null, version: '1.0.0' } })).toThrow('STRATEGY_ROW_INVALID');
  });
});
