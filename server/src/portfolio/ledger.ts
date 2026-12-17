import { all, get, readSnapshot, run, tx } from '../db/db.js';
import { uid } from '../core/util.js';
import { assertWriteFence, type LeaseFence } from '../ops/lease.js';
import { toUnits, fromUnits, checkedUnits } from './money.js';
import { setSetting } from '../core/settings.js';

import { PAPER_ACCOUNT } from './accountIdentity.js';
import { executablePortfolioMarks } from './executableMarks.js';
import { FUNDING_ORDER, marksKey, parseStoredMarks, projectedMarks, RECENT_CLOSED_ORDER, valueOpenPositions, type ExecutableMark, type PerformanceMarks,
  type StressTerms, type ValuedPosition } from './marksContract.js';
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
export const openPositions = (account = PAPER_ACCOUNT) => all<PositionRow>("SELECT * FROM positions WHERE account=? AND status='OPEN' ORDER BY opened_at, id", account);

export interface AccountState {
  account: string; cash: number; positionsValue: number; equity: number; unrealizedPnl: number; deposits: number;
  startOfDayEquity: number; startOfWeekEquity: number; highWaterMark: number; dailyPnlPct: number; weeklyPnlPct: number; drawdownPct: number;
  consecutiveLosses: number; openStressLossUsd?: number; openRiskUsd: number; openRiskPct: number; openCount: number; marksMissing: string[]; stopsCrossed: string[]; realizedToday: number;
}


function valuePortfolio(account: string, nowTs: number, stress?: StressTerms) {
  const cash = cashBalance(account), deposits = totalDeposits(account), pos = openPositions(account);
  return valueOpenPositions(cash, deposits, pos, executablePortfolioMarks(pos, nowTs), stress);
}

/**
 * Running funded total after each DEPOSIT/WITHDRAW in time order (legacy checkpoint migration only). Rows sharing a
 * timestamp apply withdrawals first: deterministic in both stores (PostgreSQL has no rowid) and the conservative
 * (lowest) intermediate funding.
 */
function fundingHistory(account: string) {
  let units = 0;
  return all<{ amount_units: unknown }>(`SELECT amount_units FROM ledger_entries WHERE account=? AND kind IN ('DEPOSIT','WITHDRAW') ORDER BY ${FUNDING_ORDER}`, account)
    .map(row => { units = checkedUnits(units + checkedUnits(row.amount_units)); return fromUnits(units); });
}


function readMarks(account: string): PerformanceMarks | null {
  const stored = get<{ value: string }>('SELECT value FROM settings WHERE key=?', marksKey(account));
  return stored ? parseStoredMarks(stored.value) : null;
}

/** Record complete PAPER valuations through the protective lane under the active engine lease. */
export function checkpointPortfolioMarks(fence: LeaseFence, clock = Date.now) {
  if (fence.name !== 'engine') throw new Error('PORTFOLIO_CHECKPOINT_REQUIRES_ENGINE_LEASE');
  const candidate = () => {
    const nowTs = clock();
    const valuation = valuePortfolio(PAPER_ACCOUNT, nowTs);
    if (valuation.marksMissing.length) return null;
    const previous = readMarks(PAPER_ACCOUNT);
    const marks = projectedMarks(previous, valuation.equity - valuation.deposits, valuation.deposits, nowTs, () => fundingHistory(PAPER_ACCOUNT));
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

/** What the account projection reads from a store, besides the clock. Shared with the PostgreSQL rehearsal reader. */
export interface AccountStateInputs {
  cash: number; deposits: number; positions: readonly ValuedPosition[];
  /** Executable (fresh, fully filled) sell marks per instrument. */
  executable: ReadonlyMap<string, ExecutableMark>;
  storedMarks: PerformanceMarks | null;
  /** Running funded total after each DEPOSIT/WITHDRAW; read only for a legacy checkpoint. */
  fundingHistory: () => number[];
  /** realized_pnl of the most recent closed positions, newest first (RECENT_CLOSED_ORDER, at most 20). */
  recentClosedPnl: readonly number[];
}

/**
 * Pure account projection without realizedToday, which each store sums from `dayStart`. One arithmetic for the
 * incumbent SQLite gate and the PostgreSQL rehearsal (BrainOS G2).
 */
export function projectAccountState(account: string, nowTs: number, inputs: AccountStateInputs, stress?: StressTerms) {
  const { cash, deposits, equity, value, unreal, openRisk, openStressLoss, openCount, marksMissing, stopsCrossed } =
    valueOpenPositions(inputs.cash, inputs.deposits, inputs.positions, inputs.executable, stress);
  const perf = equity - deposits;
  const marks = projectedMarks(inputs.storedMarks, perf, deposits, nowTs, inputs.fundingHistory);
  const sod = marks.sodEquity!, sow = marks.sowEquity!, hwm = marks.hwmEquity!;
  let streak = 0; for (const pnl of inputs.recentClosedPnl) { if (pnl < 0) streak++; else break; }
  const state: Omit<AccountState, 'realizedToday'> = {
    account, cash, positionsValue: value, equity, unrealizedPnl: unreal, deposits,
    startOfDayEquity: sod, startOfWeekEquity: sow, highWaterMark: hwm,
    dailyPnlPct: sod > 0 ? ((perf - marks.sodPerf) / sod) * 100 : 0, weeklyPnlPct: sow > 0 ? ((perf - marks.sowPerf) / sow) * 100 : 0,
    drawdownPct: hwm > 0 ? ((marks.hwmPerf - perf) / hwm) * 100 : 0, consecutiveLosses: streak,
    openStressLossUsd: stress ? openStressLoss : undefined, openRiskUsd: openRisk, openRiskPct: equity ? (openRisk / equity) * 100 : 0, openCount, marksMissing, stopsCrossed,
  };
  return { state, dayStart: Date.parse(`${marks.day}T00:00:00Z`) };
}

/** Pure account projection, shared by status, analysis and the canonical entry gate. */
export function accountState(account = PAPER_ACCOUNT, nowTs = Date.now(), stress?: StressTerms): AccountState {
  return readSnapshot(() => {
    const positions = openPositions(account);
    const { state, dayStart } = projectAccountState(account, nowTs, {
      cash: cashBalance(account), deposits: totalDeposits(account), positions,
      executable: executablePortfolioMarks(positions, nowTs), storedMarks: readMarks(account),
      fundingHistory: () => fundingHistory(account),
      recentClosedPnl: all<{ realized_pnl: number }>(`SELECT realized_pnl FROM positions WHERE account=? AND status='CLOSED' ORDER BY ${RECENT_CLOSED_ORDER} LIMIT 20`, account).map(c => c.realized_pnl),
    }, stress);
    const realizedToday = get<{ s: number }>("SELECT COALESCE(SUM(realized_pnl),0) s FROM positions WHERE account=? AND status='CLOSED' AND closed_at>=?", account, dayStart)!.s;
    return { ...state, realizedToday };
  });
}
