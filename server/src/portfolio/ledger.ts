import { all, get, readSnapshot, run, tx } from '../db/db.js';
import { uid } from '../core/util.js';
import { market } from '../market/store.js';
import { bookFreshForExecution, walkBook } from '../market/quality.js';
import { assertWriteFence, type LeaseFence } from '../ops/lease.js';
import { toUnits, fromUnits, checkedUnits } from './money.js';
import { setSetting } from '../core/settings.js';

import { PAPER_ACCOUNT } from './accountIdentity.js';
export { PAPER_ACCOUNT } from './accountIdentity.js';
export type LedgerKind = 'DEPOSIT' | 'WITHDRAW' | 'BUY' | 'SELL' | 'FEE';
/** Single money write path. Dual-writes the REAL amount as passed and exact integer units; a bad amount throws (rolls back the caller's tx). */
export function ledger(account: string, kind: LedgerKind, amount: number, ref?: string, note?: string, ts = Date.now()) {
  return appendLedgerEntry(uid('led'), account, kind, amount, ref, note, ts);
}
/** Same canonical write path for an idempotent owner allocation. */
export function appendLedgerEntry(id: string, account: string, kind: LedgerKind, amount: number, ref?: string, note?: string, ts = Date.now()) {
  const units = toUnits(amount);
  run('INSERT INTO ledger_entries(id,account,ts,kind,amount,amount_units,ref,note) VALUES (?,?,?,?,?,?,?,?)', id, account, ts, kind, amount, units, ref ?? null, note ?? null);
}
/** Exact SUM of units; fails closed on a row without units or an unsafe total. */
function sumUnits(where: string, account: string): number {
  const r = get<{ s: unknown; missing: unknown }>(`SELECT COALESCE(SUM(amount_units),0) s, COUNT(*)-COUNT(amount_units) missing FROM ledger_entries WHERE account=?${where}`, account)!;
  if (checkedUnits(r.missing) !== 0) throw new Error('LEDGER_UNITS_MISSING: ledger rows without amount_units');
  return checkedUnits(r.s);
}
export const cashBalanceUnits = (account = PAPER_ACCOUNT) => sumUnits('', account);
export const cashBalance = (account = PAPER_ACCOUNT) => fromUnits(cashBalanceUnits(account));
export const totalDeposits = (account = PAPER_ACCOUNT) => fromUnits(sumUnits(" AND kind IN ('DEPOSIT','WITHDRAW')", account));

export interface PositionRow { id: string; account: string; instrument: string; market: string; direction: string; strategy: string; qty: number; entry_price: number; stop_price: number; initial_stop: number; targets: string; status: string; opened_at: number; closed_at: number | null; exit_price: number | null; realized_pnl: number; fees: number; max_hold_ms: number | null; decision_id: string | null; exit_reason: string | null; planned_risk: number; mfe: number; mae: number }
export const openPositions = (account = PAPER_ACCOUNT) => all<PositionRow>("SELECT * FROM positions WHERE account=? AND status='OPEN' ORDER BY opened_at", account);

export interface AccountState {
  account: string; cash: number; positionsValue: number; equity: number; unrealizedPnl: number; deposits: number;
  startOfDayEquity: number; startOfWeekEquity: number; highWaterMark: number; dailyPnlPct: number; weeklyPnlPct: number; drawdownPct: number;
  consecutiveLosses: number; openStressLossUsd?: number; openRiskUsd: number; openRiskPct: number; openCount: number; marksMissing: string[]; stopsCrossed: string[]; realizedToday: number;
}
const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
const weekKey = (t: number) => { const d = new Date(t); const day = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - day); return d.toISOString().slice(0, 10); };

type StressTerms = { stopFillBufferPct: number; feeRate: number };

function valuePortfolio(account: string, nowTs: number, stress?: StressTerms) {
  const cash = cashBalance(account), deposits = totalDeposits(account), pos = openPositions(account);
  const quantities = new Map<string, number>();
  for (const p of pos) {
    quantities.set(p.instrument, (quantities.get(p.instrument) ?? 0) + p.qty);
  }
  const executable = new Map<string, NonNullable<ReturnType<typeof walkBook>>>();
  for (const [instrument, quantity] of quantities) {
    const deep = market.deep.get(instrument);
    if (deep?.instrument.id !== instrument || !bookFreshForExecution(deep.book, nowTs)) continue;
    const mark = walkBook(deep.book, 'sell', quantity);
    if (mark?.filledFully) executable.set(instrument, mark);
  }
  let value = 0, unreal = 0, openRisk = 0, openStressLoss = 0;
  const missing = new Set<string>(), crossed = new Set<string>();
  for (const p of pos) {
    const mark = executable.get(p.instrument);
    if (p.direction !== 'LONG' || ![p.qty, p.entry_price, p.stop_price].every(n => Number.isFinite(n) && n > 0) ||
        !mark || !Number.isFinite(p.qty * p.entry_price)) {
      missing.add(p.instrument);
      const costBasis = p.qty * p.entry_price;
      if (Number.isFinite(costBasis) && costBasis > 0) value += costBasis;
      continue;
    }
    value += p.qty * mark.avgPrice;
    unreal += p.qty * (mark.avgPrice - p.entry_price);
    // A fall toward or below the stop cannot reduce the capital at risk while the position stays open.
    openRisk += Math.max(0, p.qty * (p.entry_price - Math.min(mark.avgPrice, p.stop_price)));
    // The marked loss is already in equity. Reserve only additional downside from that mark to
    // the buffered stop (including the future exit fee), even for a profitable open position.
    if (stress) {
      const stopFill = Math.min(mark.avgPrice, p.stop_price * (1 - stress.stopFillBufferPct / 100));
      openStressLoss += Math.max(0, p.qty * (mark.avgPrice - stopFill * (1 - stress.feeRate)));
    }
    if (mark.best <= p.stop_price) crossed.add(p.instrument);
  }
  return { cash, deposits, equity: cash + value, value, unreal, openRisk, openStressLoss, openCount: pos.length,
    marksMissing: [...missing], stopsCrossed: [...crossed] };
}

interface PerformanceMarks {
  day: string; sodPerf: number; week: string; sowPerf: number; hwmPerf: number;
  // Fixed positive capital references, independent of subsequent deposits and withdrawals.
  sodEquity?: number; sowEquity?: number; hwmEquity?: number;
}
const marksKey = (account: string) => `marks2:${account}`;

function canonicalDateKey(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(at) && dayKey(at) === value;
}

function readMarks(account: string): PerformanceMarks | null {
  const stored = get<{ value: string }>('SELECT value FROM settings WHERE key=?', marksKey(account));
  if (!stored) return null;
  const marks: unknown = JSON.parse(stored.value);
  if (!marks || typeof marks !== 'object') throw new Error('INVALID_PORTFOLIO_CHECKPOINT');
  return marks as PerformanceMarks;
}

function projectedMarks(account: string, previous: PerformanceMarks | null, perf: number, deposits: number, nowTs: number): PerformanceMarks {
  const day = dayKey(nowTs), week = weekKey(nowTs);
  const equity = perf + deposits;
  if (!Number.isFinite(perf) || !Number.isFinite(equity) || (previous && (
    !canonicalDateKey(previous.day) || !canonicalDateKey(previous.week) ||
    ![previous.sodPerf, previous.sowPerf, previous.hwmPerf].every(Number.isFinite) ||
    [previous.sodEquity, previous.sowEquity, previous.hwmEquity].some(n => n !== undefined && (!Number.isFinite(n) || n < 0)) ||
    previous.day > day || previous.week > week
  ))) throw new Error('INVALID_PORTFOLIO_CHECKPOINT');
  // A legacy checkpoint has no recorded funding reference. Do not guess a larger budget
  // after a top-up. Use the smallest positive historical funded baseline as a conservative
  // migration (also handles the first funding after an unfunded checkpoint).
  let fundingHistory: number[] | undefined;
  const reference = (stored: number | undefined, baseline: number) => {
    if (stored !== undefined && stored > 0) return stored;
    const current = deposits + baseline;
    if (!fundingHistory) {
      let units = 0;
      fundingHistory = all<{ amount_units: unknown }>("SELECT amount_units FROM ledger_entries WHERE account=? AND kind IN ('DEPOSIT','WITHDRAW') ORDER BY ts,rowid", account)
        .map(row => { units = checkedUnits(units + checkedUnits(row.amount_units)); return fromUnits(units); });
    }
    const minimum = fundingHistory.reduce((floor, funding) => {
      const candidate = funding + baseline;
      return candidate > 0 ? Math.min(floor, candidate) : floor;
    }, current > 0 ? current : Infinity);
    return Number.isFinite(minimum) ? minimum : 0;
  };
  const sameDay = previous?.day === day;
  const sameWeek = previous?.week === week;
  const samePeak = !!previous && previous.hwmPerf >= perf;
  const marks: PerformanceMarks = {
    day, week,
    sodPerf: sameDay ? previous.sodPerf : perf,
    sowPerf: sameWeek ? previous.sowPerf : perf,
    hwmPerf: samePeak ? previous.hwmPerf : perf,
    sodEquity: sameDay ? reference(previous.sodEquity, previous.sodPerf) : Math.max(0, equity),
    sowEquity: sameWeek ? reference(previous.sowEquity, previous.sowPerf) : Math.max(0, equity),
    hwmEquity: samePeak ? reference(previous.hwmEquity, previous.hwmPerf) : Math.max(0, equity),
  };
  if (previous && Object.keys(marks).every(key => marks[key as keyof PerformanceMarks] === previous[key as keyof PerformanceMarks])) return previous;
  return marks;
}

/** Record complete PAPER valuations through the protective lane under the active engine lease. */
export function checkpointPortfolioMarks(fence: LeaseFence, clock = Date.now) {
  if (fence.name !== 'engine') throw new Error('PORTFOLIO_CHECKPOINT_REQUIRES_ENGINE_LEASE');
  const candidate = () => {
    const nowTs = clock();
    const valuation = valuePortfolio(PAPER_ACCOUNT, nowTs);
    if (valuation.marksMissing.length) return null;
    const previous = readMarks(PAPER_ACCOUNT);
    const marks = projectedMarks(PAPER_ACCOUNT, previous, valuation.equity - valuation.deposits, valuation.deposits, nowTs);
    return marks === previous ? null : marks;
  };
  // Avoid taking the write lock on ordinary ticks that have nothing to persist. Recompute under the lock when needed.
  if (!readSnapshot(candidate)) return;
  tx(() => {
    assertWriteFence(fence);
    const marks = candidate();
    if (marks) setSetting(marksKey(PAPER_ACCOUNT), marks);
    assertWriteFence(fence);
  });
}

/** Pure account projection, shared by status, analysis and the canonical entry gate. */
export function accountState(account = PAPER_ACCOUNT, nowTs = Date.now(), stress?: StressTerms): AccountState {
  return readSnapshot(() => {
    const { cash, deposits, equity, value, unreal, openRisk, openStressLoss, openCount, marksMissing, stopsCrossed } = valuePortfolio(account, nowTs, stress);
    const perf = equity - deposits;
    const marks = projectedMarks(account, readMarks(account), perf, deposits, nowTs);
    const sod = marks.sodEquity!, sow = marks.sowEquity!, hwm = marks.hwmEquity!;
    const closed = all<{ realized_pnl: number }>("SELECT realized_pnl FROM positions WHERE account=? AND status='CLOSED' ORDER BY closed_at DESC LIMIT 20", account);
    let streak = 0; for (const c of closed) { if (c.realized_pnl < 0) streak++; else break; }
    const dayStart = Date.parse(`${marks.day}T00:00:00Z`);
    const realizedToday = get<{ s: number }>("SELECT COALESCE(SUM(realized_pnl),0) s FROM positions WHERE account=? AND status='CLOSED' AND closed_at>=?", account, dayStart)!.s;
    return {
      account, cash, positionsValue: value, equity, unrealizedPnl: unreal, deposits,
      startOfDayEquity: sod, startOfWeekEquity: sow, highWaterMark: hwm,
      dailyPnlPct: sod > 0 ? ((perf - marks.sodPerf) / sod) * 100 : 0, weeklyPnlPct: sow > 0 ? ((perf - marks.sowPerf) / sow) * 100 : 0,
      drawdownPct: hwm > 0 ? ((marks.hwmPerf - perf) / hwm) * 100 : 0, consecutiveLosses: streak,
      openStressLossUsd: stress ? openStressLoss : undefined, openRiskUsd: openRisk, openRiskPct: equity ? (openRisk / equity) * 100 : 0, openCount, marksMissing, stopsCrossed, realizedToday,
    };
  });
}
