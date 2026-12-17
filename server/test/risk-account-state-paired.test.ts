// BrainOS G2: the account state the risk gate sizes from (cash, equity, open risk, stress, daily/weekly/drawdown marks,
// loss streak, today's realized result, missing marks and crossed stops) must be identical from the incumbent SQLite
// ledger and from the PostgreSQL rehearsal of the same snapshot, with the same market marks and clock.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument } from './helpers.js';
import { closeDb, run } from '../src/db/db.js';
import { setupOwner } from '../src/api/auth.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { market } from '../src/market/store.js';
import { bookFreshForExecution, walkBook } from '../src/market/quality.js';
import { accountState, ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { marksKey } from '../src/portfolio/marksContract.js';
import { readAccountStatePostgres } from '../src/portfolio/postgresAccountState.js';

const key = Buffer.alloc(32, 81);
const evidence = Buffer.alloc(32, 83);
const schema = 'mia_rehearsal_account_state';
const stress = { stopFillBufferPct: 0.5, feeRate: 0.001 };

/** The same executable mark the SQLite valuation walks: a full-size sell on a fresh book. */
const markFor = (instrument: string, qty: number, nowTs: number) => {
  const deep = market.deep.get(instrument);
  if (deep?.instrument.id !== instrument || !bookFreshForExecution(deep.book, nowTs)) return null;
  const mark = walkBook(deep.book, 'sell', qty);
  return mark?.filledFully ? mark : null;
};

describe('account state: SQLite ledger and PostgreSQL rehearsal agree', () => {
  let root: string, pg: PGlite, query: PgQuery, instrument: string, last: number;
  beforeEach(() => {
    freshDb(); market.reset();
    ({ inst: { id: instrument }, last } = seedInstrument('ETHUSDT', { seed: 5 }) as any);
    setupOwner('account state fixture passphrase');
    root = mkdtempSync(join(tmpdir(), 'mia-account-state-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined as unknown as PGlite; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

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
  function position(id: string, status: 'OPEN' | 'CLOSED', qty: number, opts: { stop?: number; pnl?: number; closedAt?: number; inst?: string } = {}) {
    run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,closed_at,realized_pnl,planned_risk)
      VALUES (?,?,?,'crypto','LONG','trend_pullback',?,?,?,?,'{}',?,?,?,?,?)`, id, PAPER_ACCOUNT, opts.inst ?? instrument, qty, last * 0.98,
      opts.stop ?? last * 0.95, opts.stop ?? last * 0.95, status, Date.now() - 60_000, opts.closedAt ?? null, opts.pnl ?? 0, qty * last * 0.03);
  }
  const both = async (nowTs: number, withStress = true) => ({
    sqlite: accountState(PAPER_ACCOUNT, nowTs, withStress ? stress : undefined),
    postgres: await readAccountStatePostgres(session(), { account: PAPER_ACCOUNT, nowTs, markFor, stress: withStress ? stress : undefined }),
  });

  it('projects the same state for a funded account with open positions, a loss streak and today\'s results', async () => {
    const now = Date.now();
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000, undefined, undefined, now - 86_400_000 * 3);
    position('open_a', 'OPEN', 1.5);
    position('open_b', 'OPEN', 0.5);
    ledger(PAPER_ACCOUNT, 'BUY', -2 * last * 0.98);
    // Newest first: two losses, then a win; equal closed_at timestamps break on id in both stores.
    position('closed_1', 'CLOSED', 1, { pnl: 25, closedAt: now - 30_000 });
    position('closed_2', 'CLOSED', 1, { pnl: -12.5, closedAt: now - 10_000 });
    position('closed_3', 'CLOSED', 1, { pnl: -7.25, closedAt: now - 10_000 });
    position('closed_old', 'CLOSED', 1, { pnl: -100, closedAt: now - 86_400_000 * 2 });
    await importSnapshot();
    const { sqlite, postgres } = await both(now);
    expect(postgres).toEqual(sqlite);
    expect(sqlite.consecutiveLosses).toBe(2);
    expect(sqlite.openCount).toBe(2);
    expect(sqlite.marksMissing).toEqual([]);
    expect(sqlite.openStressLossUsd).toBeGreaterThan(0);
    // Without stress terms both leave the stress field undefined.
    const plain = await both(now, false);
    expect(plain.postgres).toEqual(plain.sqlite);
    expect(plain.sqlite.openStressLossUsd).toBeUndefined();
  });

  it('reports the same missing marks and crossed stops', async () => {
    const now = Date.now();
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    position('crossed', 'OPEN', 1, { stop: last * 2 });         // stop above the market: crossed
    position('unmarked', 'OPEN', 1, { inst: 'binance:NOBOOKUSDT' }); // no book: carried at cost, missing
    await importSnapshot();
    const { sqlite, postgres } = await both(now);
    expect(postgres).toEqual(sqlite);
    expect(sqlite.stopsCrossed).toEqual([instrument]);
    expect(sqlite.marksMissing).toEqual(['binance:NOBOOKUSDT']);
  });

  it('reuses a stored checkpoint identically and fails closed on a corrupt one', async () => {
    const now = Date.now();
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const day = new Date(now).toISOString().slice(0, 10);
    const d = new Date(now); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const marks = { day, week: d.toISOString().slice(0, 10), sodPerf: -50, sowPerf: -80, hwmPerf: 40, sodEquity: 9_950, sowEquity: 9_920, hwmEquity: 10_040 };
    run('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)', marksKey(PAPER_ACCOUNT), JSON.stringify(marks), now - 1);
    await importSnapshot();
    const { sqlite, postgres } = await both(now);
    expect(postgres).toEqual(sqlite);
    expect(sqlite.drawdownPct).toBeGreaterThan(0);
    await query('UPDATE settings SET value=$1 WHERE key=$2', ['5', marksKey(PAPER_ACCOUNT)]);
    run('UPDATE settings SET value=? WHERE key=?', '5', marksKey(PAPER_ACCOUNT));
    expect(() => accountState(PAPER_ACCOUNT, now)).toThrow('INVALID_PORTFOLIO_CHECKPOINT');
    await expect(readAccountStatePostgres(session(), { account: PAPER_ACCOUNT, nowTs: now, markFor })).rejects.toThrow('INVALID_PORTFOLIO_CHECKPOINT');
  });

  it('fails closed on a ledger row without exact units', async () => {
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    run('UPDATE ledger_entries SET amount_units=NULL');
    expect(() => accountState(PAPER_ACCOUNT, Date.now())).toThrow('LEDGER_UNITS_MISSING');
    await importSnapshot();
    await expect(readAccountStatePostgres(session(), { account: PAPER_ACCOUNT, nowTs: Date.now(), markFor })).rejects.toThrow('LEDGER_UNITS_MISSING');
  });
});
