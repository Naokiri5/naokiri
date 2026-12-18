// BrainOS G3: the paper stop monitor on the PostgreSQL rehearsal store (exec/postgresStopMonitor.ts) reaches the same
// positions, stops, ledger, incidents and EXIT journal rows as the incumbent SQLite monitor (oms.ts monitorPositions)
// on the same market: targets, stops, a trailed stop, and every way protection cannot be verified. Not wired to the runtime.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument, setBook } from './helpers.js';
import { all, closeDb, get } from '../src/db/db.js';
import { updateControl } from '../src/core/mode.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { inProcessStopMonitorMarket, monitorPositions, submitEntry } from '../src/exec/oms.js';
import { CLOCK_SKEW_REASON, PostgresStopMonitor } from '../src/exec/postgresStopMonitor.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { QUALITY_LIMITS } from '../src/market/quality.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';

const key = Buffer.alloc(32, 85);
const evidence = Buffer.alloc(32, 87);
const schema = 'mia_rehearsal_stop_monitor';
type Row = Record<string, unknown>;

function entryReport(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-stop-monitor',
    asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}

const num = (v: unknown) => v == null ? null : Number(v);
/** Positions, stops, incidents and journal rows in a store-neutral shape (ids and times differ between stores). */
const positionShape = (rows: Row[]) => rows.map(r => ({ instrument: r.instrument, status: r.status, qty: num(r.qty), stop: num(r.stop_price),
  exit_reason: r.exit_reason, realized_pnl: num(r.realized_pnl), targets: JSON.parse(String(r.targets)).targets.map((t: { done: boolean }) => t.done) }))
  .sort((a, b) => String(a.instrument).localeCompare(String(b.instrument)));
const stopShape = (rows: Row[]) => rows.map(r => ({ instrument: r.instrument, status: r.status, qty: num(r.qty), stop: num(r.stop_price) }))
  .sort((a, b) => String(a.instrument).localeCompare(String(b.instrument)));
const incidentShape = (rows: Row[]) => rows.map(r => ({ instrument: r.instrument, status: r.status, reason: r.reason }))
  .sort((a, b) => String(a.instrument).localeCompare(String(b.instrument)));
const STOPS = `SELECT * FROM orders WHERE purpose='PROTECTIVE_STOP'`;

describe('stop monitor: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence;
  let eth: string, sol: string, ethLast: number, solLast: number;
  beforeEach(async () => {
    freshDb(); market.reset();
    const a = seedInstrument('ETHUSDT', { seed: 5 }) as any, b = seedInstrument('SOLUSDT', { seed: 4 }) as any;
    eth = a.inst.id; sol = b.inst.id; ethLast = a.last; solLast = b.last;
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    expect(submitEntry(entryReport(eth, ethLast), 'bot')).toMatchObject({ ok: true });
    expect(submitEntry(entryReport(sol, solLast), 'bot')).toMatchObject({ ok: true });
    expect(openPositions()).toHaveLength(2);
    const lease = acquireOrRenewLease('engine', 'pg-stop-monitor-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    root = mkdtempSync(join(tmpdir(), 'mia-stop-monitor-'));
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  });
  afterEach(async () => { await pg?.close(); pg = undefined; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  const monitor = () => new PostgresStopMonitor(new PostgresRehearsalSession(query, schema));
  const ctx = (f = fence) => ({ fence: f, market: inProcessStopMonitorMarket() });
  /** Both monitors over the same market; returns the PostgreSQL report. */
  const both = async () => { const report = await monitor().run(ctx()); monitorPositions(Date.now(), fence); return report; };
  const sqliteJournal = () => all<Row>(`SELECT summary FROM journal WHERE kind='EXIT' ORDER BY rowid`).map(r => r.summary);
  const pgJournal = async () => (await query(`SELECT summary FROM journal WHERE kind='EXIT' ORDER BY ts, summary`)).map(r => r.summary);
  const agree = async () => {
    expect(positionShape(await query('SELECT * FROM positions'))).toEqual(positionShape(all<Row>('SELECT * FROM positions')));
    expect(stopShape(await query(STOPS))).toEqual(stopShape(all<Row>(STOPS)));
    expect(incidentShape(await query('SELECT * FROM protection_incidents'))).toEqual(incidentShape(all<Row>('SELECT * FROM protection_incidents')));
    expect(String((await query(`SELECT SUM(amount_units)::text AS s FROM ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].s))
      .toBe(String(get<Row>('SELECT SUM(amount_units) AS s FROM ledger_entries WHERE account=?', PAPER_ACCOUNT)!.s));
    expect([...await pgJournal()].sort()).toEqual([...sqliteJournal()].sort());
  };

  it('holds positions on a quiet market and changes nothing', async () => {
    setBook(eth, ethLast); setBook(sol, solLast);
    const report = await both();
    expect(report.positions.map(r => r.outcome)).toEqual(['held', 'held']);
    expect(report.positions.every(r => r.recovered === false)).toBe(true);
    await agree();
  });

  it('sells the first target, trails the stop to breakeven, then stops out the rest exactly like SQLite', async () => {
    setBook(eth, ethLast * 1.05); setBook(sol, solLast);
    const first = await both();
    expect(first.positions.find(r => r.positionId === openPositions().find(p => p.instrument === eth)!.id)?.outcome).toBe('exited');
    await agree();
    expect(positionShape(await query('SELECT * FROM positions')).find(p => p.instrument === eth)).toMatchObject({ status: 'OPEN', targets: [true, false] });
    // Back below the trailed stop: the remainder closes in both stores, with its autopsy notice.
    setBook(eth, ethLast * 0.99);
    const second = await both();
    expect(second.positions.map(r => r.outcome)).toContain('closed');
    expect(second.notices.length).toBe(1);
    await agree();
  });

  it('stops a position out and cancels its protective stop', async () => {
    setBook(eth, ethLast * 0.96); setBook(sol, solLast);
    const report = await both();
    expect(report.positions.map(r => r.outcome).sort()).toEqual(['closed', 'held']);
    await agree();
    expect(stopShape(await query(STOPS)).find(s => s.instrument === eth)?.status).toBe('CANCELLED');
  });

  it('opens the protection incident and sells nothing without a fresh executable book or quote', async () => {
    // Stop hit but the book is stale: nothing sold (never a ticker fill), incident opened.
    setBook(eth, ethLast * 0.96, Date.now() - 600_000); setBook(sol, solLast);
    const t = market.tickers.get(eth)!; Object.assign(t, { receivedAt: Date.now() });
    const report = await both();
    expect(report.positions.find(r => r.outcome === 'unprotected')?.reason).toMatch(/no fresh executable price for exit|stale, future-dated or missing price/);
    await agree();
    expect(positionShape(await query('SELECT * FROM positions')).every(p => p.status === 'OPEN')).toBe(true);
    // Fresh data recovers the incident in both stores.
    setBook(eth, ethLast); setBook(sol, solLast);
    const recovered = await both();
    expect(recovered.positions.some(r => r.recovered === true)).toBe(true);
    await agree();
  });

  it('reports damaged exit metadata and refuses a foreign fence', async () => {
    setBook(eth, ethLast); setBook(sol, solLast);
    const id = openPositions().find(p => p.instrument === eth)!.id;
    await query(`UPDATE positions SET targets='{"broken":true}' WHERE id=$1`, [id]);
    const report = await monitor().run(ctx());
    expect(report.positions.find(r => r.positionId === id)).toMatchObject({ outcome: 'unprotected', reason: 'exit failed: invalid stored position exit metadata' });
    await expect(monitor().run(ctx({ ...fence, holder: 'someone-else' }))).rejects.toThrow('Engine lease lost');
  });

  it('refuses to judge market data when the database clock disagrees with the app clock', async () => {
    setBook(eth, ethLast * 0.96); setBook(sol, solLast);
    const before = positionShape(await query('SELECT * FROM positions'));
    // PGlite reads the process clock, so skew the database side: its clock runs 10 s ahead of the market's.
    const ahead: PgQuery = async (sql, params) => {
      const rows = await query(sql, params);
      return sql.startsWith('SELECT floor(extract(epoch FROM clock_timestamp())') ? rows.map(r => ({ ...r, now: String(Number(r.now) + 10_000) })) : rows;
    };
    const report = await new PostgresStopMonitor(new PostgresRehearsalSession(ahead, schema)).run(ctx());
    expect(report.positions.map(r => [r.outcome, r.reason])).toEqual([['unprotected', CLOCK_SKEW_REASON], ['unprotected', CLOCK_SKEW_REASON]]);
    expect(positionShape(await query('SELECT * FROM positions'))).toEqual(before);
  });

  it('writes nothing when the plan quote ages past the limit while the pass waits for its locks', async () => {
    setBook(eth, ethLast * 1.05); setBook(sol, solLast);
    const before = positionShape(await query('SELECT * FROM positions'));
    // The quote ages between the plan and the locked write: once the ledger lock is held the database clock moves on.
    let locked = false;
    const aging: PgQuery = async (sql, params) => {
      if (/LOCK TABLE ledger_entries/.test(sql)) locked = true;
      const rows = await query(sql, params);
      if (locked && /clock_timestamp/.test(sql))
        return rows.map(r => ({ ...r, now: String(Number(r.now) + QUALITY_LIMITS.maxExecQuoteAgeMs + 1) }));
      return rows;
    };
    const report = await new PostgresStopMonitor(new PostgresRehearsalSession(aging, schema)).run(ctx());
    expect(report.positions.some(r => r.outcome === 'unprotected')).toBe(true);
    expect(positionShape(await query('SELECT * FROM positions'))).toEqual(before);
    expect(await pgJournal()).toEqual([]);
  });
});
