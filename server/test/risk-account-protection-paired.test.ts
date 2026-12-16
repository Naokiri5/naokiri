// BrainOS G2: the risk gate's account protection facts (owner control, unreconciled PAPER orders, open protection
// incident, unprotected open positions) must read identically, and reach identical reason codes, from the incumbent
// SQLite store and from the PostgreSQL rehearsal of the same snapshot. Unreadable facts fail closed in both.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb } from './helpers.js';
import { closeDb, run } from '../src/db/db.js';
import { setupOwner } from '../src/api/auth.js';
import { setSetting } from '../src/core/settings.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { PAPER_STOP_TYPE, VENUE } from '../src/exec/paperOrders.js';
import { accountProtectionFacts, controlDenials, incidentDenials, protectionDenials, strategyDisabledDenials, type AccountProtectionFacts } from '../src/risk/accountProtectionContract.js';
import { readAccountProtectionSqlite } from '../src/risk/sqliteAccountProtection.js';
import { readAccountProtectionPostgres } from '../src/risk/postgresAccountProtection.js';

const key = Buffer.alloc(32, 71);
const evidence = Buffer.alloc(32, 73);
const schema = 'mia_rehearsal_protection';
const account = PAPER_ACCOUNT;

function openPosition(id: string, openedAt: number, stop = 90) {
  run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,planned_risk)
    VALUES(?,?,?,?,'LONG','trend_pullback',1,100,?,?,'[]','OPEN',?,10)`, id, account, `binance:${id.toUpperCase()}USDT`, 'spot', stop, stop, openedAt);
}
function canonicalStop(positionId: string, instrument: string, stop = 90) {
  run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,stop_price,status,purpose,position_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'SELL',?,1,?,'ACTIVE','PROTECTIVE_STOP',?,1,1)`, `o-${positionId}`, `stop-${positionId}`, account, VENUE, instrument, PAPER_STOP_TYPE, stop, positionId);
}
function incident(id: string, positionId: string, status: string, openedAt: number) {
  run(`INSERT INTO protection_incidents(id,position_id,instrument,status,reason,opened_at,last_seen_at,last_notified_at,occurrences)
    VALUES(?,?,'x',?,'stop missing',?,?,?,1)`, id, positionId, status, openedAt, openedAt, openedAt);
}
const verdict = (f: AccountProtectionFacts, strategyId = 'trend_pullback') =>
  [...controlDenials(f), ...strategyDisabledDenials(f, strategyId), ...incidentDenials(f), ...protectionDenials(f)];

describe('account protection: SQLite and PostgreSQL rehearsal agree', () => {
  let root: string, pg: PGlite, query: PgQuery;
  beforeEach(() => {
    freshDb(false);
    setupOwner('account protection fixture passphrase');
    root = mkdtempSync(join(tmpdir(), 'mia-protection-'));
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

  it('reads identical facts for a clean PAPER account and admits it', async () => {
    setSetting('control', { mode: 'PAPER', pausedNewOrders: false, emergency: false, disabledStrategies: [], updatedAt: 1 });
    openPosition('aaa', 10);
    canonicalStop('aaa', 'binance:AAAUSDT');
    await importSnapshot();
    const sqlite = readAccountProtectionSqlite({ account });
    const postgres = await readAccountProtectionPostgres(session(), { account });
    expect(postgres).toEqual(sqlite);
    expect(verdict(postgres)).toEqual([]);
  });

  it('reaches identical denials in the incumbent order for a degraded account', async () => {
    setSetting('control', { mode: 'PAPER', pausedNewOrders: true, emergency: true, disabledStrategies: ['trend_pullback'], updatedAt: 1 });
    openPosition('bbb', 30);              // no stop at all
    openPosition('aaa', 20);              // stop present but at the wrong price: not canonical
    canonicalStop('aaa', 'binance:AAAUSDT', 80);
    openPosition('ccc', 10);
    canonicalStop('ccc', 'binance:CCCUSDT');
    incident('inc-2', 'bbb', 'OPEN', 50);
    incident('inc-1', 'aaa', 'OPEN', 40);
    incident('inc-0', 'ccc', 'RECOVERED', 5);
    // A leftover SUBMITTED order is unreconciled.
    run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at)
      VALUES('o-x','x',?,?,'binance:XUSDT','BUY','LIMIT',1,'SUBMITTED','ENTRY',1,1)`, account, VENUE);
    await importSnapshot();
    const sqlite = readAccountProtectionSqlite({ account });
    const postgres = await readAccountProtectionPostgres(session(), { account });
    expect(postgres).toEqual(sqlite);
    expect(verdict(postgres)).toEqual([
      'EMERGENCY_STOP_ACTIVE', 'NEW_ORDERS_PAUSED', 'UNRECONCILED_PAPER_ORDERS',
      'STRATEGY_DISABLED:trend_pullback', 'PROTECTION_INCIDENT_OPEN:inc-1', 'POSITION_PROTECTION_INVALID:aaa,bbb',
    ]);
    expect(verdict(postgres)).toEqual(verdict(sqlite));
  });

  it('defaults to read-only without a control setting and rejects an unavailable mode', async () => {
    await importSnapshot();
    const missing = await readAccountProtectionPostgres(session(), { account });
    expect(missing).toEqual(readAccountProtectionSqlite({ account }));
    expect(controlDenials(missing)).toEqual(['MODE_READ_ONLY']);
    for (const mode of ['BOUNDED_LIVE', 'LIVE', 7]) {
      const facts = accountProtectionFacts({ control: { value: JSON.stringify({ mode }) }, unresolved: { count: 0 }, unprotected: [] });
      expect(controlDenials(facts)).toEqual(['MODE_NOT_PAPER']);
    }
  });

  it('fails closed in both stores on unreadable facts', async () => {
    run("INSERT INTO settings(key,value,updated_at) VALUES ('control','{not json',1)");
    await importSnapshot();
    expect(() => readAccountProtectionSqlite({ account })).toThrow();
    await expect(readAccountProtectionPostgres(session(), { account })).rejects.toThrow();
    for (const count of [undefined, -1, 1.5, '1e3', 'x', Number.MAX_SAFE_INTEGER + 1])
      expect(() => accountProtectionFacts({ unresolved: { count }, unprotected: [] })).toThrow('PAPER_ORDER_RECOVERY_UNAVAILABLE');
    expect(() => accountProtectionFacts({ unresolved: { count: 0 }, incident: { id: '' }, unprotected: [] })).toThrow('PROTECTION_INCIDENT_ROW_INVALID');
    expect(() => accountProtectionFacts({ unresolved: { count: 0 }, unprotected: [{ id: null }] })).toThrow('POSITION_ROW_INVALID');
  });
});
