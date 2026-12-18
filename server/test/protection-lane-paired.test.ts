// BrainOS G3: the engine's protection lane on the PostgreSQL rehearsal store (exec/postgresProtectionLane.ts) follows the
// incumbent lane (bot.ts protectionLane): stop monitor, mandate expiry, the drain close and the marks checkpoint, in that
// order, with the same results in both stores.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint, setBook } from './helpers.js';
import { all, closeDb, get, run } from '../src/db/db.js';
import { config } from '../src/config.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { inProcessStopMonitorMarket, monitorPositions, submitEntry } from '../src/exec/oms.js';
import { PostgresProtectionLane } from '../src/exec/postgresProtectionLane.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { drainExpiredMandate, durableSessionStatus, finishDurableClose, openPaperSpotSession } from '../src/ops/durableSession.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import type { EngineView } from '../src/ops/readiness.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { executableMarkFor } from '../src/portfolio/executableMarks.js';
import { checkpointPortfolioMarks, ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { marksKey } from '../src/portfolio/marksContract.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';

const key = Buffer.alloc(32, 101);
const evidence = Buffer.alloc(32, 103);
const schema = 'mia_rehearsal_protection_lane';
type Row = Record<string, unknown>;

function entryReport(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-protection-lane',
    asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}

const num = (v: unknown) => v == null ? null : Number(v);
const positionShape = (rows: Row[]) => rows.map(r => ({ instrument: r.instrument, status: r.status, qty: num(r.qty), stop: num(r.stop_price),
  exit_reason: r.exit_reason })).sort((a, b) => String(a.instrument).localeCompare(String(b.instrument)));
const sessionShape = (s: Row | undefined) => s && ({ state: s.state, suspend_reason: s.suspend_reason, version: Number(s.version) });
/** The stored marks without their timestamps, which differ between the two checkpoints by construction. */
const marksShape = (value: unknown) => {
  if (value == null) return null;
  const { updatedAt: _u, ...rest } = JSON.parse(String(value)) as Record<string, unknown>;
  void _u;
  return rest;
};

describe('protection lane: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence, engine: EngineView;
  let eth: string, ethLast: number;
  const offline = config.offline;
  beforeEach(() => {
    freshDb(); market.reset();
    const a = seedInstrument('ETHUSDT', { seed: 6 }) as any;
    eth = a.inst.id; ethLast = a.last;
    setupOwner('protection lane paired fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'pg-protection-lane-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    root = mkdtempSync(join(tmpdir(), 'mia-protection-lane-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined; config.offline = offline; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  /** A RUNNING owner session; `withPosition` books one ETH entry (offline, before the session) as carry-in exposure. */
  function runningSession(withPosition: boolean) {
    if (withPosition) expect(submitEntry(entryReport(eth, ethLast), 'bot')).toMatchObject({ ok: true });
    setBook(eth, ethLast);
    seedProtectionCheckpoint(fence);
    const now = Date.now();
    engine = { running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now,
      lastMonitorAt: Number(laneCheckpoint('protection')!.finished_at), monitorFailing: false };
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    config.offline = false;
    expect(openPaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' });
  }

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, 'stage');
    const online = config.offline;
    config.offline = true;
    try { stageBackupRestore(join(root, backup.file), stage, key, evidence); } finally { config.offline = online; }
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }

  const lane = () => new PostgresProtectionLane(new PostgresRehearsalSession(query, schema));
  const input = (f = fence) => ({ fence: f, market: inProcessStopMonitorMarket(), markFor: executableMarkFor });
  /** The incumbent lane's steps, in the same order and with the same containment (bot.ts protectionLane). */
  function sqliteLane() {
    monitorPositions(Date.now(), fence);
    drainExpiredMandate();
    if (durableSessionStatus()?.state === 'CLOSING_DRAINING_ENTRIES') {
      try { finishDurableClose(undefined, fence); }
      catch (e) { if (!['SESSION_DRAIN_RECONCILIATION_INCOMPLETE', 'SESSION_NOT_DRAINING'].includes((e as Error).message)) throw e; }
    }
    checkpointPortfolioMarks(fence);
  }
  const SESSION = `SELECT * FROM brainos_sessions`;
  const MARKS = `SELECT value FROM settings WHERE key=`;
  async function agree() {
    expect(positionShape(await query('SELECT * FROM positions'))).toEqual(positionShape(all<Row>('SELECT * FROM positions')));
    expect(sessionShape((await query(SESSION))[0])).toEqual(sessionShape(get<Row>(SESSION)));
    expect(marksShape((await query(`${MARKS}$1`, [marksKey(PAPER_ACCOUNT)]))[0]?.value))
      .toEqual(marksShape(get<Row>(`${MARKS}?`, marksKey(PAPER_ACCOUNT))?.value));
  }

  it('protects an open position, keeps the session running and checkpoints the same marks', async () => {
    runningSession(true);
    await importSnapshot();
    setBook(eth, ethLast);
    const report = await lane().run(input());
    sqliteLane();
    expect(report).toMatchObject({ status: 'COMPLETED', monitorFailing: false, sessionState: 'RUNNING', notes: [] });
    expect(report.monitor?.positions.map(p => p.outcome)).toEqual(['held']);
    await agree();
    expect(get<Row>(`${MARKS}?`, marksKey(PAPER_ACCOUNT))).toBeTruthy();
  });

  it('drains an expired mandate and closes the session in the same pass when nothing is open', async () => {
    runningSession(false);
    const past = Date.now() - 1;
    run('UPDATE brainos_sessions SET expires_at=? WHERE state=?', past, 'RUNNING');
    await importSnapshot();
    const report = await lane().run(input());
    sqliteLane();
    expect(report).toMatchObject({ status: 'COMPLETED', sessionState: 'CLOSED' });
    await agree();
  });

  it('keeps draining while a position is open, then closes once the stop settles it', async () => {
    runningSession(true);
    run('UPDATE brainos_sessions SET expires_at=? WHERE state=?', Date.now() - 1, 'RUNNING');
    await importSnapshot();
    setBook(eth, ethLast);
    const draining = await lane().run(input());
    sqliteLane();
    expect(draining).toMatchObject({ status: 'COMPLETED', sessionState: 'CLOSING_DRAINING_ENTRIES' });
    await agree();
    // The stop is hit: the exit settles the position, and the same pass closes the drained session.
    setBook(eth, ethLast * 0.96);
    const closed = await lane().run(input());
    sqliteLane();
    expect(closed.monitor?.positions.map(p => p.outcome)).toEqual(['closed']);
    expect(closed.sessionState).toBe('CLOSED');
    expect(openPositions()).toHaveLength(0);
    await agree();
  });

  it('fails closed when the marks cannot be valued, and refuses a foreign fence', async () => {
    runningSession(true);
    await importSnapshot();
    setBook(eth, ethLast);
    const unmarked = await lane().run({ ...input(), markFor: () => null });
    expect(unmarked.status).toBe('COMPLETED');
    const failing = await lane().run({ ...input(), clock: () => Date.now() + 3_600_000 });
    expect(failing).toMatchObject({ status: 'FAILED', monitorFailing: true, reason: 'portfolio marks: MARKS_CLOCK_UNVERIFIED' });
    await expect(lane().run(input({ ...fence, holder: 'someone-else' }))).rejects.toThrow('Engine lease lost');
  });
});
