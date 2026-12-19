// BrainOS G3: the scan loop on the PostgreSQL rehearsal store (decision/postgresScan.ts) screens, records and decides
// like the incumbent SQLite loop (market/scanner.ts scanOnce) over the same market memory. Not wired to the runtime.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument } from './helpers.js';
import { all, closeDb } from '../src/db/db.js';
import { config } from '../src/config.js';
import { updateControl } from '../src/core/mode.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { postgresAnalyzeInstrument, PostgresScanner } from '../src/decision/postgresScan.js';
import { _scanTest, analyzeInstrument, board, scanOnce } from '../src/market/scanner.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { storageStatus } from '../src/ops/storage.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';

const key = Buffer.alloc(32, 41);
const evidence = Buffer.alloc(32, 43);
const schema = 'mia_rehearsal_scan_loop';
type Row = Record<string, unknown>;

/** A scan's outcome in a store-neutral shape: skipped-signal records, decisions per key, the board's signals. */
const recordShape = (rows: Row[]) => rows.map(r => ({ kind: r.kind, instrument: r.instrument, strategy: r.strategy ?? null,
  dedupe: String(r.dedupe_key).replace(/^proposal:.*/, 'proposal'), reason: JSON.parse(String(r.payload)).reason ?? null }))
  .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const decisionShape = (reports: DecisionReport[]) => reports.map(r => ({ instrument: r.instrumentId, strategy: r.strategy.id,
  decision: r.decision, finalDecision: r.finalDecision, risk: r.risk?.decision ?? null, reasons: r.risk?.reasonCodes ?? [] }))
  .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const boardShape = () => [...board.values()].map(r => ({ id: r.instrumentId, signals: [...r.signals].sort(), regime: r.regime,
  quality: r.quality, safety: r.safety })).sort((a, b) => a.id.localeCompare(b.id));

describe('scan loop: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery;
  const offline = config.offline;
  beforeEach(() => {
    freshDb(); market.reset(); _scanTest.reset(); board.clear();
    seedInstrument('BTCUSDT');
    const trending = seedInstrument('ETHUSDT', { drift: 0.001, vol: 0.004, seed: 21 });
    seedInstrument('SOLUSDT', { seed: 5 });
    market.universe = ['crypto:binance:BTCUSDT', trending.inst.id, 'crypto:binance:SOLUSDT'];
    acceptPolicy('owner', DEFAULT_POLICY); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000); updateControl('owner', { mode: 'PAPER' });
    root = mkdtempSync(join(tmpdir(), 'mia-scan-loop-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined; config.offline = offline; closeDb(); market.reset(); board.clear(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Row>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const session = () => new PostgresRehearsalSession(query, schema);
  const scanner = () => new PostgresScanner(session(), { storage: storageStatus });
  const sqliteRecords = (since: number) => recordShape(all<Row>('SELECT * FROM ditas_events WHERE seq>? AND kind IN (\'NO_SIGNAL\',\'REJECTED\',\'PROPOSAL\') ORDER BY seq', since));
  const pgRecords = async (since: number) => recordShape(await query(`SELECT * FROM ditas_events WHERE seq>$1 AND kind IN ('NO_SIGNAL','REJECTED','PROPOSAL') ORDER BY seq`, [since]));
  const sqliteSeq = () => Number(all<Row>('SELECT COALESCE(MAX(seq),0) AS s FROM ditas_events')[0].s);

  it('screens, records and decides the same candidates, writing only to its own store', async () => {
    await importSnapshot();
    const seq = sqliteSeq();
    const pgReports: DecisionReport[] = [];
    const pgResult = await scanner().scanOnce(r => pgReports.push(r));
    const pgBoard = boardShape();
    expect(sqliteSeq()).toBe(seq); // the PostgreSQL scan wrote nothing to SQLite
    board.clear();
    const sqliteReports: DecisionReport[] = [];
    const sqliteResult = await scanOnce(r => sqliteReports.push(r));
    expect(pgResult).toMatchObject({ candidates: sqliteResult.candidates, universe: sqliteResult.universe });
    expect(sqliteResult.candidates).toBeGreaterThan(0);
    expect(decisionShape(pgReports)).toEqual(decisionShape(sqliteReports));
    expect(await pgRecords(seq)).toEqual(sqliteRecords(seq));
    expect(pgBoard).toEqual(boardShape());
    // Every PostgreSQL decision is stored there with its DECISION event.
    for (const r of pgReports) {
      expect(await query('SELECT 1 FROM decisions WHERE id=$1', [r.id])).toHaveLength(1);
      expect(await query(`SELECT 1 FROM ditas_events WHERE kind='DECISION' AND decision_id=$1`, [r.id])).toHaveLength(1);
    }
  });

  it('after a restart, restores from its own decision history and does not decide the same candle twice', async () => {
    await importSnapshot();
    const first: DecisionReport[] = [];
    await scanner().scanOnce(r => first.push(r));
    expect(first.length).toBeGreaterThan(0);
    const decisions = Number((await query('SELECT COUNT(*)::int AS n FROM decisions'))[0].n);
    // A fresh scanner (a restarted engine) has an empty ledger and must read the stored history instead.
    const again: DecisionReport[] = [];
    const result = await scanner().scanOnce(r => again.push(r));
    expect(again).toEqual([]);
    expect(result.candidates).toBe(0);
    expect(Number((await query('SELECT COUNT(*)::int AS n FROM decisions'))[0].n)).toBe(decisions);
  });

  it('honours disabled strategies and waits for a running paper session online, like SQLite', async () => {
    await importSnapshot();
    // Online PAPER with no RUNNING session: signals stay on the board, no candle is consumed as a decision.
    config.offline = false;
    const waiting: DecisionReport[] = [];
    expect(await scanner().scanOnce(r => waiting.push(r))).toMatchObject({ candidates: 0 });
    const pgBoard = boardShape();
    expect(pgBoard.some(r => r.signals.length > 0)).toBe(true);
    board.clear(); _scanTest.reset();
    expect(await scanOnce()).toMatchObject({ candidates: 0 });
    expect(pgBoard).toEqual(boardShape());
    expect(waiting).toEqual([]);
    expect(await query('SELECT 1 FROM decisions')).toHaveLength(0);
    // Offline with every strategy disabled on PostgreSQL: nothing is screened at all.
    config.offline = true;
    updateControl('owner', { disabledStrategies: ['trend_pullback', 'donchian_breakout', 'range_reversion'] });
    const control = String(all<Row>(`SELECT value FROM settings WHERE key='control'`)[0].value);
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [control]);
    expect(await scanner().scanOnce()).toMatchObject({ candidates: 0 });
    expect(await query('SELECT 1 FROM decisions')).toHaveLength(0);
  });

  it('stops between instruments when told to, and isolates a failing candidate', async () => {
    await importSnapshot();
    let turns = 0;
    expect(await scanner().scanOnce(undefined, () => ++turns < 2)).toMatchObject({ candidates: 0 });
    expect(await query('SELECT 1 FROM decisions')).toHaveLength(0);
    // A store fault inside one candidate is logged and retried next scan; the scan itself completes.
    const failing = new PostgresScanner(new PostgresRehearsalSession(async (sql, params) => {
      if (sql.includes('INSERT INTO consensus_records')) throw new Error('simulated store fault');
      return query(sql, params);
    }, schema), { storage: storageStatus });
    const result = await failing.scanOnce();
    expect(result.candidates).toBeGreaterThan(0);
    expect(await query('SELECT 1 FROM decisions')).toHaveLength(0);
    // The key was forgotten, so a healthy scanner decides it.
    const healthy: DecisionReport[] = [];
    await scanner().scanOnce(r => healthy.push(r));
    expect(healthy.length).toBe(result.candidates);
  });

  const historySelect = 'SELECT 1 FROM decisions WHERE instrument=$1 AND strategy=$2 AND created_at>=$3';
  const wrapped = (wrap: PgQuery) => new PostgresScanner(new PostgresRehearsalSession(wrap, schema), { storage: storageStatus });

  it('refuses a second decision on a candle another scanner already decided, and one scan at a time per instance', async () => {
    await importSnapshot();
    const first: DecisionReport[] = [];
    await scanner().scanOnce(r => first.push(r));
    expect(first.length).toBeGreaterThan(0);
    const decisions = Number((await query('SELECT COUNT(*)::int AS n FROM decisions'))[0].n);
    // A second scanner that read its history before the first one committed (simulated: its history read sees nothing).
    const stale = wrapped(async (sql, params) => sql.includes(historySelect) ? [] : query(sql, params));
    const again: DecisionReport[] = [];
    await stale.scanOnce(r => again.push(r));
    expect(again).toEqual([]);
    expect(Number((await query('SELECT COUNT(*)::int AS n FROM decisions'))[0].n)).toBe(decisions);
    const s = scanner();
    const running = s.scanOnce();
    await expect(s.scanOnce()).rejects.toThrow('SCAN_ALREADY_RUNNING');
    await running;
  });

  it('does not decide when the paper session is suspended mid-scan', async () => {
    await importSnapshot();
    config.offline = false;
    await query(`INSERT INTO brainos_sessions(session_id,version,state,environment,mind,fence_epoch,suspend_reason,started_at,updated_at)
      VALUES('brainos-autopilot',1,'RUNNING','PAPER','SPOT_PAPER',1,'NONE',$1,$1)
      ON CONFLICT (session_id) DO UPDATE SET state='RUNNING', environment='PAPER', mind='SPOT_PAPER', started_at=$1`, [Date.now()]);
    let suspended = false;
    const s = wrapped(async (sql, params) => {
      if (!suspended && sql.includes('pg_advisory_xact_lock')) { suspended = true; await query("UPDATE brainos_sessions SET state='ENTRY_SUSPENDED_RISK_HALT', suspend_reason='RISK_HALT'"); }
      return query(sql, params);
    });
    const reports: DecisionReport[] = [];
    const result = await s.scanOnce(r => reports.push(r));
    expect(suspended).toBe(true);
    expect(result.candidates).toBeGreaterThan(0);
    expect(reports).toEqual([]);
    expect(await query('SELECT 1 FROM decisions')).toHaveLength(0);
  });

  it('a store fault on one key is logged and the rest of the universe is still scanned', async () => {
    await importSnapshot();
    const eth = 'crypto:binance:ETHUSDT';
    const before = market.lastScanAt;
    const faulty = wrapped(async (sql, params) => {
      if (sql.includes(historySelect) && params?.[0] === eth) throw new Error('simulated read fault');
      return query(sql, params);
    });
    const result = await faulty.scanOnce();
    expect(result.universe).toBe(3);
    expect(market.lastScanAt).not.toBe(before);
    // The other instruments' outcomes were still recorded on PostgreSQL.
    const others = await query("SELECT DISTINCT instrument FROM ditas_events WHERE kind IN ('NO_SIGNAL','REJECTED') AND instrument<>$1", [eth]);
    expect(others.length).toBeGreaterThan(0);
    // The faulted keys were forgotten, so a healthy scan decides them.
    const healthy: DecisionReport[] = [];
    await scanner().scanOnce(r => healthy.push(r));
    expect(healthy.some(r => r.instrumentId === eth)).toBe(true);
  });

  it('manual analysis decides and records like SQLite, on PostgreSQL only', async () => {
    await importSnapshot();
    const eth = 'crypto:binance:ETHUSDT';
    const seq = sqliteSeq();
    const pg = await postgresAnalyzeInstrument(session(), { storage: storageStatus }, eth);
    expect(sqliteSeq()).toBe(seq); // nothing written to SQLite
    const sq = await analyzeInstrument(eth);
    expect('finalDecision' in pg).toBe(true);
    expect('finalDecision' in sq).toBe(true);
    if ('finalDecision' in pg && 'finalDecision' in sq) {
      expect(decisionShape([pg])).toEqual(decisionShape([sq]));
      expect(pg.source).toBe('MANUAL');
      const row = (await query('SELECT report FROM decisions WHERE id=$1', [pg.id]))[0];
      expect(JSON.parse(String(row.report)).source).toBe('MANUAL');
    }
    // An instrument with no entry condition answers NO_SIGNAL and records it on PostgreSQL.
    const btc = 'crypto:binance:BTCUSDT';
    const pgNone = await postgresAnalyzeInstrument(session(), { storage: storageStatus }, btc, 'range_reversion');
    const sqNone = await analyzeInstrument(btc, 'range_reversion');
    expect('status' in pgNone ? pgNone.status : 'DECIDED').toBe('status' in sqNone ? sqNone.status : 'DECIDED');
    expect(await pgRecords(0)).toEqual(expect.arrayContaining(sqliteRecords(seq).filter(r => String(r.dedupe).startsWith('manual')).map(r => ({ ...r, dedupe: expect.any(String) }))));
  });
});
