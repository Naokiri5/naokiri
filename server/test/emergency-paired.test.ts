// G3 API step 2 (docs/brainos/API_POSTGRES_PLAN.md): the owner's emergency actions through the real API route. The
// PostgreSQL API changes PostgreSQL exactly as the SQLite API changes SQLite, and leaves SQLite's trading rows untouched.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { normalizeApiAnswer } from './apiParity.js';
import { all, closeDb, get, run } from '../src/db/db.js';
import { config } from '../src/config.js';
import { setupOwner } from '../src/api/auth.js';
import { postgresApiStores } from '../src/api/stores.js';
import { updateControl } from '../src/core/mode.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { submitEntry } from '../src/exec/oms.js';
import { VENUE } from '../src/exec/paperOrders.js';
import { buildApp } from '../src/index.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { openPaperSpotSession } from '../src/ops/durableSession.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import type { EngineView } from '../src/ops/readiness.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';

const key = Buffer.alloc(32, 71);
const evidence = Buffer.alloc(32, 73);
const schema = 'mia_rehearsal_emergency';
const PASSPHRASE = 'emergency paired fixture passphrase';
type Row = Record<string, unknown>;

function entryReport(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-emergency',
    asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}

/** Store-neutral views of everything an emergency action may change. */
const controlShape = (value: unknown) => { const { updatedAt: _t, ...rest } = JSON.parse(String(value)); return rest; };
const orderShape = (rows: Row[]) => rows.map(r => ({ id: r.id, status: r.status, reject_reason: r.reject_reason ?? null }));
const sessionShape = (s: Row | undefined) => s && ({ state: s.state, suspend_reason: s.suspend_reason, version: Number(s.version) });
// Rows written in the same millisecond have no shared order across stores, so journal lines compare as a sorted set.
const journalShape = (rows: Row[]) => rows.map(r => `${r.kind}: ${r.summary}`).sort();
const alertShape = (rows: Row[]) => rows.map(r => ({ severity: r.severity, title: r.title, body: r.body, source: r.source }));
// The owner's sign-in is identity (group D) and happens once on SQLite before the actions; trading audit rows only.
const auditShape = (rows: Row[]) => rows.filter(r => !String(r.action).startsWith('auth.')).map(r => ({ actor: r.actor, action: r.action }));

describe('emergency actions: the PostgreSQL API and the SQLite API agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, cookie: string, fence: LeaseFence;
  let auditBase: number, journalBase: number;
  const offline = config.offline;

  beforeEach(async () => {
    freshDb(); market.reset();
    const { inst: { id: instrument }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any;
    setupOwner(PASSPHRASE);
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'pg-emergency-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    const now = Date.now();
    const engine: EngineView = { running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now,
      lastMonitorAt: Number(laneCheckpoint('protection')!.finished_at), monitorFailing: false };
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    try { config.offline = false; expect(openPaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' }); }
    finally { config.offline = offline; }
    // One open position with its stop, and one unfilled entry approval for the owner to cancel.
    expect(submitEntry(entryReport(instrument, last), 'bot', Date.now(), fence)).toMatchObject({ ok: true });
    run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at)
      VALUES ('ord_pending','cl_pending',?,?,?,'BUY','MARKET',0.1,'PENDING_APPROVAL','ENTRY',?,?)`, PAPER_ACCOUNT, VENUE, instrument, now, now);
    auditBase = Number(get<Row>('SELECT MAX(id) AS m FROM audit_log')!.m);
    journalBase = all<Row>('SELECT id FROM journal').length;
    root = mkdtempSync(join(tmpdir(), 'mia-emergency-'));
    await importSnapshot();
    const sqliteApp = await buildApp();
    try {
      const login = await sqliteApp.inject({ method: 'POST', url: '/api/auth/login', payload: { password: PASSPHRASE } });
      expect(login.statusCode).toBe(200);
      cookie = String(login.headers['set-cookie']).split(';')[0];
    } finally { await sqliteApp.close(); }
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

  const sqliteState = () => ({
    control: controlShape(get<Row>(`SELECT value FROM settings WHERE key='control'`)!.value),
    orders: orderShape(all<Row>('SELECT * FROM orders ORDER BY id')),
    session: sessionShape(get<Row>('SELECT * FROM brainos_sessions')),
    journal: journalShape(all<Row>('SELECT * FROM journal ORDER BY ts, rowid').slice(journalBase)),
    alerts: alertShape(all<Row>('SELECT * FROM notifications ORDER BY ts')),
    audit: auditShape(all<Row>('SELECT * FROM audit_log WHERE id > ? ORDER BY id', auditBase)),
  });
  const pgState = async () => ({
    control: controlShape((await query(`SELECT value FROM settings WHERE key='control'`))[0].value),
    orders: orderShape(await query('SELECT * FROM orders ORDER BY id')),
    session: sessionShape((await query('SELECT * FROM brainos_sessions'))[0]),
    journal: journalShape((await query('SELECT * FROM journal ORDER BY ts, id')).slice(journalBase)),
    alerts: alertShape(await query('SELECT * FROM notifications ORDER BY ts')),
    audit: auditShape(await query('SELECT * FROM audit_log WHERE id > $1 ORDER BY id', [auditBase])),
  });
  /** SQLite's trading rows: the PostgreSQL API must leave all of them as they were. */
  const sqliteTrading = () => JSON.stringify({ ...sqliteState(), audit: undefined,
    events: all<Row>('SELECT version FROM brainos_session_events ORDER BY version') });

  async function post(stores: 'sqlite' | 'postgres', url: string, payload: Record<string, unknown> = {}) {
    config.offline = true;
    const app = await buildApp(stores === 'postgres' ? { stores: postgresApiStores(new PostgresRehearsalSession(query, schema)) } : {});
    try {
      return await app.inject({ method: 'POST', url, headers: { cookie, 'x-mia-csrf': '1' }, payload: payload as Record<string, string> });
    } finally { await app.close(); config.offline = offline; }
  }
  const call = (stores: 'sqlite' | 'postgres', action: string, payload: Record<string, unknown> = {}) => post(stores, `/api/emergency/${action}`, payload);

  /** Run the request on PostgreSQL first (SQLite must not move), then on SQLite, and compare everything. */
  async function bothAgree(action: string, url = `/api/emergency/${action}`, payload: Record<string, unknown> = {}) {
    const before = sqliteTrading();
    const onPg = await post('postgres', url, payload);
    expect(onPg.statusCode).toBe(200);
    expect(sqliteTrading()).toBe(before);
    const onSqlite = await post('sqlite', url, payload);
    expect(onSqlite.statusCode).toBe(200);
    expect(normalizeApiAnswer(onPg.json())).toEqual(normalizeApiAnswer(onSqlite.json()));
    expect(await pgState()).toEqual(sqliteState());
    return onPg.json();
  }

  it('the emergency stop: kill switch, cancelled approval, protection check, alert and session halt', async () => {
    const answer = await bothAgree('stop');
    expect(answer).toMatchObject({ pause: 'CONFIRMED', cancel: { cancelled: 1 }, close: 'NOT_REQUESTED' });
    const state = await pgState();
    expect(state.control).toMatchObject({ emergency: true, pausedNewOrders: true });
    expect(state.session).toMatchObject({ state: 'EMERGENCY_KILL_SWITCH', suspend_reason: 'EMERGENCY_HALT' });
    expect(state.orders.find(o => o.id === 'ord_pending')).toMatchObject({ status: 'CANCELLED', reject_reason: 'cancelled by owner' });
    expect(state.alerts.at(-1)).toMatchObject({ severity: 'CRITICAL', title: 'EMERGENCY STOP engaged' });
    // Pressing it again changes nothing new in the session and cancels nothing more, in both stores.
    expect(await bothAgree('stop')).toMatchObject({ cancel: { cancelled: 0 } });
  });

  it('pause, cancel-pending and protect behave the same on both stores', async () => {
    await bothAgree('pause');
    expect((await pgState()).session).toMatchObject({ state: 'ENTRY_SUSPENDED_RISK_HALT', suspend_reason: 'RISK_HALT' });
    expect(await bothAgree('cancel-pending')).toMatchObject({ state: 'CONFIRMED', cancelled: 1 });
    const protect = await bothAgree('protect');
    expect(protect.positions).toHaveLength(1);
  });

  it('keeps the PostgreSQL audit chain linked', async () => {
    await bothAgree('stop');
    const rows = await query('SELECT prev_hash, hash FROM audit_log ORDER BY id');
    for (let i = 1; i < rows.length; i++) expect(rows[i].prev_hash).toBe(rows[i - 1].hash);
  });

  it('close-all still refuses on PostgreSQL and changes nothing; unknown actions are 404', async () => {
    const before = JSON.stringify(await pgState());
    const sqliteBefore = sqliteTrading();
    const res = await call('postgres', 'close-all', { confirm: 'CLOSE ALL', password: PASSPHRASE });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toContain('ROUTE_NOT_ON_POSTGRES');
    expect((await call('postgres', 'launch')).statusCode).toBe(404);
    expect(JSON.stringify(await pgState())).toBe(before);
    expect(sqliteTrading()).toBe(sqliteBefore);
  });

  it('the kill switch still commits when the optional parts fail', async () => {
    // A damaged alert setting: the halt commits, protection is reported UNVERIFIED.
    await query(`INSERT INTO settings(key,value,updated_at) VALUES('notifyPrefs','{bad',0)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
    let res = await call('postgres', 'stop');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ pause: 'CONFIRMED', cancel: { cancelled: 1 }, protect: { state: 'UNVERIFIED' } });
    let state = await pgState();
    expect(state.control).toMatchObject({ emergency: true, pausedNewOrders: true });
    expect(state.session).toMatchObject({ state: 'EMERGENCY_KILL_SWITCH' });
  });

  it('the kill switch commits over a damaged control value, audit chain or session record', async () => {
    await query(`UPDATE settings SET value='{bad' WHERE key='control'`);
    await query(`UPDATE audit_log SET hash='not-a-hash' WHERE id=(SELECT MAX(id) FROM audit_log)`);
    await query(`UPDATE brainos_sessions SET state='NOT_A_STATE'`);
    const sqliteBefore = sqliteTrading();
    const res = await call('postgres', 'stop');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ pause: 'CONFIRMED', auditRecorded: false, sessionHalted: false });
    const control = JSON.parse(String((await query(`SELECT value FROM settings WHERE key='control'`))[0].value));
    // A malformed value restarts from the safe default (OBSERVE), with the kill switch on.
    expect(control).toMatchObject({ mode: 'OBSERVE', emergency: true, pausedNewOrders: true });
    expect(sqliteTrading()).toBe(sqliteBefore);
  });

  it('pause halts a damaged-audit store too, and reports the missing audit row', async () => {
    await query(`UPDATE audit_log SET hash='not-a-hash' WHERE id=(SELECT MAX(id) FROM audit_log)`);
    const res = await call('postgres', 'pause');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ state: 'CONFIRMED', auditRecorded: false });
    const state = await pgState();
    expect(state.control).toMatchObject({ pausedNewOrders: true });
    expect(state.session).toMatchObject({ state: 'ENTRY_SUSPENDED_RISK_HALT' });
  });

  const control = (payload: Record<string, unknown>) => bothAgree('control', '/api/control', payload);

  it('the control panel: pause, disable a strategy and the kill switch agree on both stores', async () => {
    const paused = await control({ pausedNewOrders: true });
    expect(paused).toMatchObject({ pausedNewOrders: true, emergency: false });
    expect((await pgState()).session).toMatchObject({ state: 'ENTRY_SUSPENDED_RISK_HALT' });
    // Repeating it changes nothing in either store.
    await control({ pausedNewOrders: true });
    expect(await control({ disabledStrategies: ['trend_pullback'], expectedDisabledStrategies: [] }))
      .toMatchObject({ disabledStrategies: ['trend_pullback'] });
    expect(await control({ emergency: true })).toMatchObject({ emergency: true });
  });

  it('the kill switch from the control panel halts a running session as an emergency', async () => {
    await control({ emergency: true });
    expect((await pgState()).session).toMatchObject({ state: 'EMERGENCY_KILL_SWITCH', suspend_reason: 'EMERGENCY_HALT' });
  });

  it('refuses risk-raising control changes on PostgreSQL with nothing written', async () => {
    await control({ pausedNewOrders: true, disabledStrategies: ['trend_pullback'] });
    const before = JSON.stringify(await pgState());
    const sqliteBefore = sqliteTrading();
    for (const payload of [{ mode: 'OBSERVE' }, { pausedNewOrders: false }, { emergency: false }, { disabledStrategies: [] },
      { mode: 'PAPER', password: PASSPHRASE }]) {
      const res = await post('postgres', '/api/control', payload);
      expect({ payload, status: res.statusCode }).toEqual({ payload, status: 503 });
      expect(res.json().error).toContain('ROUTE_NOT_ON_POSTGRES');
    }
    expect(JSON.stringify(await pgState())).toBe(before);
    expect(sqliteTrading()).toBe(sqliteBefore);
  });

  it('refuses a stale strategy view with 409 on both stores', async () => {
    for (const stores of ['postgres', 'sqlite'] as const) {
      const res = await post(stores, '/api/control', { disabledStrategies: ['trend_pullback'], expectedDisabledStrategies: ['other'] });
      expect(res.statusCode).toBe(409);
    }
    expect((await pgState()).control).toMatchObject({ disabledStrategies: [] });
  });

  it('the control panel kill switch commits over a damaged control value and audit chain', async () => {
    await query(`UPDATE settings SET value='{bad' WHERE key='control'`);
    await query(`UPDATE audit_log SET hash='not-a-hash' WHERE id=(SELECT MAX(id) FROM audit_log)`);
    const res = await post('postgres', '/api/control', { emergency: true });
    expect(res.statusCode).toBe(200);
    expect((await pgState()).control).toMatchObject({ mode: 'OBSERVE', emergency: true });
  });

  it('the control panel reports a session halt or audit row it could not write', async () => {
    await query(`UPDATE brainos_sessions SET state='NOT_A_STATE'`);
    await query(`UPDATE audit_log SET hash='not-a-hash' WHERE id=(SELECT MAX(id) FROM audit_log)`);
    const res = await post('postgres', '/api/control', { pausedNewOrders: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ pausedNewOrders: true, sessionHalted: false, auditRecorded: false });
  });

  it('an unreadable control value is rewritten and reported, even when the patch matches the default', async () => {
    await query(`UPDATE settings SET value='[1,2]' WHERE key='control'`);
    const res = await post('postgres', '/api/control', { disabledStrategies: [] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mode: 'OBSERVE', controlReset: true });
    const stored = JSON.parse(String((await query(`SELECT value FROM settings WHERE key='control'`))[0].value));
    expect(stored).toMatchObject({ mode: 'OBSERVE', disabledStrategies: [] });
    const notes = await query(`SELECT summary FROM journal WHERE kind='RISK' AND summary LIKE 'Stored owner control was unreadable%'`);
    expect(notes).toHaveLength(1);
  });

  it('leaves a session that is not RUNNING as it is, like SQLite', async () => {
    await control({ pausedNewOrders: true });
    await control({ emergency: true });
    expect((await pgState()).session).toMatchObject({ state: 'ENTRY_SUSPENDED_RISK_HALT' });
  });

  it('refuses the current mode and BOUNDED_LIVE on PostgreSQL', async () => {
    for (const mode of ['PAPER', 'BOUNDED_LIVE']) {
      const res = await post('postgres', '/api/control', { mode, password: PASSPHRASE });
      expect(res.statusCode).toBe(503);
    }
    expect((await pgState()).control).toMatchObject({ mode: 'PAPER' });
  });

  it('still needs an owner session on PostgreSQL', async () => {
    config.offline = true;
    const app = await buildApp({ stores: postgresApiStores(new PostgresRehearsalSession(query, schema)) });
    try {
      const res = await app.inject({ method: 'POST', url: '/api/emergency/stop', headers: { 'x-mia-csrf': '1' }, payload: {} });
      expect(res.statusCode).toBe(401);
      expect((await pgState()).control).toMatchObject({ emergency: false });
    } finally { await app.close(); config.offline = offline; }
  });
});
