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
import { PostgresScanner } from '../src/decision/postgresScan.js';
import { _scanTest, board, scanOnce } from '../src/market/scanner.js';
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
});
