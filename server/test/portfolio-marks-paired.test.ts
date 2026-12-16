// F1 increment 4: the PostgreSQL rehearsal must record exactly the portfolio marks the incumbent SQLite ledger records
// from the same verified snapshot, market marks and clock, and write nothing when the valuation is incomplete.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument } from './helpers.js';
import { closeDb, get, run } from '../src/db/db.js';
import { setupOwner } from '../src/api/auth.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { market } from '../src/market/store.js';
import { bookFreshForExecution, walkBook } from '../src/market/quality.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { checkpointPortfolioMarks, ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { marksKey } from '../src/portfolio/marksContract.js';
import { PostgresPortfolioMarks } from '../src/portfolio/postgresMarks.js';

const key = Buffer.alloc(32, 61);
const evidence = Buffer.alloc(32, 63);
const schema = 'mia_rehearsal_marks';
const KEY = marksKey(PAPER_ACCOUNT);

/** The same executable mark the SQLite valuation walks: a full-size sell on a fresh book. */
const markFor = (instrument: string, qty: number, nowTs: number) => {
  const deep = market.deep.get(instrument);
  if (deep?.instrument.id !== instrument || !bookFreshForExecution(deep.book, nowTs)) return null;
  const mark = walkBook(deep.book, 'sell', qty);
  return mark?.filledFully ? mark : null;
};

describe('portfolio marks: SQLite ledger and PostgreSQL rehearsal agree', () => {
  let root: string, pg: PGlite, query: PgQuery, fence: LeaseFence, instrument: string, last: number;
  beforeEach(() => {
    freshDb(); market.reset();
    ({ inst: { id: instrument }, last } = seedInstrument('ETHUSDT', { seed: 3 }) as any);
    setupOwner('portfolio marks fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY);
    const lease = acquireOrRenewLease('engine', 'pg-marks-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    root = mkdtempSync(join(tmpdir(), 'mia-marks-'));
  });
  afterEach(async () => { await pg?.close(); closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    query = async (sql, params = []) => (await pg.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const marks = (q: PgQuery) => new PostgresPortfolioMarks(new PostgresRehearsalSession(q, schema));
  const sqliteMarks = () => { const row = get<{ value: string }>('SELECT value FROM settings WHERE key=?', KEY); return row ? JSON.parse(row.value) : null; };
  const pgMarks = async () => { const row = (await query('SELECT value FROM settings WHERE key=$1', [KEY]))[0]; return row ? JSON.parse(String(row.value)) : null; };
  function openPosition(qty: number, id = 'pos_marks') {
    run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,realized_pnl,fees,max_hold_ms,decision_id,planned_risk)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, PAPER_ACCOUNT, instrument, 'crypto', 'LONG', 'trend_pullback', qty, last * 0.98, last * 0.95, last * 0.95,
    '{}', 'OPEN', Date.now() - 1_000, 0, 0, 3_600_000, null, qty * last * 0.03);
  }

  it('records the same first checkpoint for cash only and skips an unchanged one', async () => {
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    await importSnapshot();
    const at = Date.now();
    checkpointPortfolioMarks(fence, () => at);
    expect(await marks(query).checkpoint({ fence, at, markFor })).toMatchObject({ ok: true, written: true });
    expect(sqliteMarks()).not.toBeNull();
    expect(await pgMarks()).toEqual(sqliteMarks());
    expect(await marks(query).checkpoint({ fence, at, markFor })).toMatchObject({ ok: true, written: false });
  });

  it('marks an open position to its executable exit exactly as SQLite does', async () => {
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    // Two positions on one instrument: both stores walk the book at the summed size.
    openPosition(1.5);
    openPosition(0.5, 'pos_marks_b');
    ledger(PAPER_ACCOUNT, 'BUY', -2 * last * 0.98);
    await importSnapshot();
    const at = Date.now();
    checkpointPortfolioMarks(fence, () => at);
    const result = await marks(query).checkpoint({ fence, at, markFor });
    expect(result).toMatchObject({ ok: true, written: true });
    expect(await pgMarks()).toEqual(sqliteMarks());
    expect(sqliteMarks().hwmPerf).not.toBe(0);
  });

  it('migrates a legacy checkpoint from the same funding history, with same-timestamp withdrawals applied first', async () => {
    const t = Date.now() - 5_000;
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000, undefined, undefined, t - 1_000);
    // A deposit and a withdrawal in the same millisecond: both stores must order them identically.
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 2_000, undefined, undefined, t);
    ledger(PAPER_ACCOUNT, 'WITHDRAW', -9_000, undefined, undefined, t);
    const at = Date.now();
    const day = new Date(at).toISOString().slice(0, 10);
    const d = new Date(at); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const legacy = { day, week: d.toISOString().slice(0, 10), sodPerf: 0, sowPerf: 0, hwmPerf: 50 };
    run('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)', KEY, JSON.stringify(legacy), at - 1);
    await importSnapshot();
    checkpointPortfolioMarks(fence, () => at);
    expect(await marks(query).checkpoint({ fence, at, markFor })).toMatchObject({ ok: true, written: true });
    expect(await pgMarks()).toEqual(sqliteMarks());
    // Withdrawal first at the shared timestamp: the conservative reference is 10000 - 9000 = 1000 (+ baseline).
    expect(sqliteMarks().sodEquity).toBe(1_000);
  });

  it('writes nothing for an incomplete valuation, a skewed clock or a lost lease', async () => {
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    openPosition(2);
    await importSnapshot();
    const at = Date.now();
    expect(await marks(query).checkpoint({ fence, at, markFor: () => null })).toEqual({ ok: true, written: false, marks: null });
    for (const bad of [{ avgPrice: 0, best: last }, { avgPrice: NaN, best: last }, { avgPrice: -last, best: last }, { avgPrice: last, best: 0 }])
      expect(await marks(query).checkpoint({ fence, at, markFor: () => bad })).toEqual({ ok: true, written: false, marks: null });
    expect(await pgMarks()).toBeNull();
    expect(await marks(query).checkpoint({ fence, at: at + 60_000, markFor })).toEqual({ ok: false, reason: 'MARKS_CLOCK_UNVERIFIED' });
    await expect(marks(query).checkpoint({ fence: { ...fence, epoch: fence.epoch + 1 }, at, markFor })).rejects.toThrow(/lease/i);
    await expect(marks(query).checkpoint({ fence: { ...fence, name: 'other' }, at, markFor })).rejects.toThrow('PORTFOLIO_CHECKPOINT_REQUIRES_ENGINE_LEASE');
    expect(await pgMarks()).toBeNull();
  });
});
