/**
 * Pure PAPER valuation and performance-mark projection shared by the incumbent SQLite ledger and the isolated
 * PostgreSQL rehearsal (F1). No I/O, clock or market access: each store supplies its open positions, exact cash and
 * funding totals, the executable (fresh, fully filled) sell marks it walked, and its own funding history. The
 * arithmetic is the incumbent's exactly; changing it here changes both stores.
 */

export const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
export const weekKey = (t: number) => { const d = new Date(t); const day = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - day); return d.toISOString().slice(0, 10); };

export type StressTerms = { stopFillBufferPct: number; feeRate: number };
/** The fields of an open position the valuation reads. */
export interface ValuedPosition { instrument: string; direction: string; qty: number; entry_price: number; stop_price: number }
/** A full-size sell walked on a fresh book (`walkBook(...).filledFully`): average fill and best bid. */
export interface ExecutableMark { avgPrice: number; best: number }

/** Total open quantity per instrument: the size each executable mark must fill completely. */
export function openQuantities(positions: readonly ValuedPosition[]) {
  const quantities = new Map<string, number>();
  for (const p of positions) quantities.set(p.instrument, (quantities.get(p.instrument) ?? 0) + p.qty);
  return quantities;
}

/** Mark open positions to their executable exits. An unmarkable position is carried at cost and reported missing. */
export function valueOpenPositions(cash: number, deposits: number, positions: readonly ValuedPosition[],
  executable: ReadonlyMap<string, ExecutableMark>, stress?: StressTerms) {
  let value = 0, unreal = 0, openRisk = 0, openStressLoss = 0;
  const missing = new Set<string>(), crossed = new Set<string>();
  for (const p of positions) {
    const found = executable.get(p.instrument);
    // A mark must be a real executable price; anything else values the position at cost as missing (fail closed).
    const mark = found && Number.isFinite(found.avgPrice) && found.avgPrice > 0 && Number.isFinite(found.best) && found.best > 0 ? found : undefined;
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
  return { cash, deposits, equity: cash + value, value, unreal, openRisk, openStressLoss, openCount: positions.length,
    marksMissing: [...missing], stopsCrossed: [...crossed] };
}

export interface PerformanceMarks {
  day: string; sodPerf: number; week: string; sowPerf: number; hwmPerf: number;
  // Fixed positive capital references, independent of subsequent deposits and withdrawals.
  sodEquity?: number; sowEquity?: number; hwmEquity?: number;
}
export const marksKey = (account: string) => `marks2:${account}`;
/** A stored checkpoint must be an object; anything else is corrupt and fails closed. Shared by both stores. */
export function parseStoredMarks(value: unknown): PerformanceMarks {
  const marks: unknown = JSON.parse(String(value));
  if (!marks || typeof marks !== 'object') throw new Error('INVALID_PORTFOLIO_CHECKPOINT');
  return marks as PerformanceMarks;
}
/** Newest closed results first, for the loss streak; id breaks closed_at ties identically in both stores. */
export const RECENT_CLOSED_ORDER = 'closed_at DESC, id DESC';
/** Funding-history order shared by both stores: time, then withdrawals before deposits at the same timestamp. */
export const FUNDING_ORDER = 'ts, amount_units';

export function canonicalDateKey(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(at) && dayKey(at) === value;
}

/**
 * Next day/week/high-water marks. `fundingHistory` returns the running funded total after each DEPOSIT/WITHDRAW in
 * ledger order; it is read only for a legacy checkpoint that has no recorded capital reference. Returns `previous`
 * itself when nothing changes, so callers can skip the write.
 */
export function projectedMarks(previous: PerformanceMarks | null, perf: number, deposits: number, nowTs: number,
  fundingHistory: () => number[]): PerformanceMarks {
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
  let history: number[] | undefined;
  const reference = (stored: number | undefined, baseline: number) => {
    if (stored !== undefined && stored > 0) return stored;
    const current = deposits + baseline;
    history ??= fundingHistory();
    const minimum = history.reduce((floor, funding) => {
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
