import { beforeEach, describe, expect, it } from 'vitest';
import { get, run } from '../src/db/db.js';
import { market } from '../src/market/store.js';
import { accountState, checkpointPortfolioMarks, ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acquireOrRenewLease, releaseLease } from '../src/ops/lease.js';
import { freshDb, seedInstrument } from './helpers.js';

const marksKey = `marks2:${PAPER_ACCOUNT}`;
const storedMarks = () => get<{ value: string; updated_at: number }>('SELECT value,updated_at FROM settings WHERE key=?', marksKey);

describe('PAPER portfolio capital integrity', () => {
  beforeEach(() => {
    freshDb();
    market.reset();
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
  });

  it('does not create or update risk checkpoints when reading the portfolio', () => {
    const now = Date.UTC(2026, 10, 29, 8);
    expect(accountState(PAPER_ACCOUNT, now).equity).toBe(10_000);
    expect(storedMarks()).toBeUndefined();
    run('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)', marksKey,
      JSON.stringify({ day: '2026-11-28', sowPerf: 0, week: '2026-11-23', sodPerf: -10, hwmPerf: -10 }), now - 1);
    const previous = storedMarks();
    for (let i = 0; i < 2; i++) expect(accountState(PAPER_ACCOUNT, now).equity).toBe(10_000);
    expect(storedMarks()).toEqual(previous);
  });

  it('uses combined executable bids and preserves the checkpoint when depth is thin', () => {
    const now = Date.now();
    const lease = acquireOrRenewLease('engine', 'fixture', 60_000, now)!;
    checkpointPortfolioMarks(lease, () => now);
    const previous = storedMarks();
    expect(previous).toBeDefined();
    const { inst } = seedInstrument('BTCUSDT', { nowTs: now });
    const book = market.deep.get(inst.id)!;
    for (const id of ['first', 'second']) {
      run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,realized_pnl,fees,planned_risk)
        VALUES (?,?,?,'crypto','LONG','trend_pullback',1,90,80,80,'{}','OPEN',?,0,0,10)`, id, PAPER_ACCOUNT, inst.id, now - 1);
      ledger(PAPER_ACCOUNT, 'BUY', -90);
    }
    book.book = { bids: [[110, 1.5]], asks: [[111, 100]], ts: now };
    expect(accountState(PAPER_ACCOUNT, now).marksMissing).toEqual([inst.id]);
    checkpointPortfolioMarks(lease, () => now);
    expect(storedMarks()).toEqual(previous);

    book.book.bids.push([100, 1]);
    expect(accountState(PAPER_ACCOUNT, now)).toMatchObject({ marksMissing: [], positionsValue: 215, equity: 10_035 });
    checkpointPortfolioMarks(lease, () => now);
    expect(JSON.parse(storedMarks()!.value).hwmPerf).toBe(35);

    book.book.bids = [[85, 2]];
    expect(accountState(PAPER_ACCOUNT, now).openRiskUsd).toBe(20);
    book.book.bids = [[75, 2]];
    expect(accountState(PAPER_ACCOUNT, now)).toMatchObject({ openRiskUsd: 30, stopsCrossed: [inst.id] });
  });

  it('keeps expired generations and corrupted checkpoints from resetting the baseline', () => {
    const now = Date.now();
    const old = acquireOrRenewLease('engine', 'fixture', 60_000, now)!;
    expect(releaseLease(old.name, old.holder, old.acquired_at, old.epoch)).toBe(true);
    const next = acquireOrRenewLease('engine', 'fixture', 60_000, now)!;
    expect(() => checkpointPortfolioMarks(old, () => now)).toThrow('engine lease lost');
    expect(storedMarks()).toBeUndefined();

    run('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)', marksKey, 'null', now);
    expect(() => accountState(PAPER_ACCOUNT, now)).toThrow('INVALID_PORTFOLIO_CHECKPOINT');
    expect(() => checkpointPortfolioMarks(next, () => now)).toThrow('INVALID_PORTFOLIO_CHECKPOINT');
    expect(storedMarks()?.value).toBe('null');
    const malformed = JSON.stringify({ day: '!', week: '!', sodPerf: 400, sowPerf: 500, hwmPerf: 500 });
    run('UPDATE settings SET value=? WHERE key=?', malformed, marksKey);
    expect(() => checkpointPortfolioMarks(next, () => now)).toThrow('INVALID_PORTFOLIO_CHECKPOINT');
    expect(storedMarks()?.value).toBe(malformed);
  });
});
