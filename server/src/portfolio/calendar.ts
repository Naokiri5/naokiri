import { all, get, readSnapshot } from '../db/db.js';
import { PAPER_ACCOUNT } from './ledger.js';
import { reconciliationQueries, reconciliationVerdict } from './reconciliationContract.js';
import { getSetting } from '../core/settings.js';

/** Part 27 profit calendar — a projection over closed positions; NOT a second PnL source of truth. */
export function tzOffsetMin() { return getSetting<number>('calendarTzOffsetMin', 0); }
const dayOf = (t: number, off: number) => new Date(t + off * 60_000).toISOString().slice(0, 10);

export function calendar(month: string /* YYYY-MM */, account = PAPER_ACCOUNT) {
  const off = tzOffsetMin();
  const start = Date.parse(`${month}-01T00:00:00Z`) - off * 60_000;
  const [y, m] = month.split('-').map(Number); const end = Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - off * 60_000;
  const rows = all<any>("SELECT id, instrument, strategy, realized_pnl, fees, closed_at, exit_reason, planned_risk FROM positions WHERE account=? AND status='CLOSED' AND closed_at>=? AND closed_at<? ORDER BY closed_at", account, start, end);
  const days = new Map<string, { date: string; net: number; fees: number; trades: number; wins: number; losses: number; items: any[] }>();
  for (const r of rows) {
    const d = dayOf(r.closed_at, off); const x = days.get(d) ?? { date: d, net: 0, fees: 0, trades: 0, wins: 0, losses: 0, items: [] };
    x.net += r.realized_pnl; x.fees += r.fees; x.trades++; r.realized_pnl > 0 ? x.wins++ : x.losses++; x.items.push(r); days.set(d, x);
  }
  const list = [...days.values()];
  const nets = list.map((d) => d.net);
  let best = null as null | typeof list[0], worst = null as null | typeof list[0];
  for (const d of list) { if (!best || d.net > best.net) best = d; if (!worst || d.net < worst.net) worst = d; }
  return {
    month, tzOffsetMin: off, definition: 'Net realized PnL = exit proceeds − entry cost − all fees, attributed to the day the position closed (configured timezone). Unrealized PnL excluded.',
    days: list, summary: { net: nets.reduce((a, b) => a + b, 0), fees: list.reduce((a, d) => a + d.fees, 0), trades: rows.length, greenDays: list.filter((d) => d.net > 0).length, redDays: list.filter((d) => d.net < 0).length, bestDay: best ? { date: best.date, net: best.net } : null, worstDay: worst ? { date: worst.date, net: worst.net } : null },
  };
}

/** Independent reconciliation: positions' realized PnL vs ledger cash flows for the same orders. */
/** One verdict from one database snapshot: every aggregate below reads the same committed state. */
export function reconcile(account = PAPER_ACCOUNT) { return readSnapshot(() => reconcileSnapshot(account)); }
const reconcileSql = reconciliationQueries('sqlite');
function reconcileSnapshot(account: string) {
  const closed = get<{ s: number; n: number }>(reconcileSql.closed, account)!;
  const flows = get<{ s: number }>(reconcileSql.flows, account)!;
  const cash = get<{ s: unknown; missing: unknown; diverged: unknown }>(reconcileSql.cash, account)!;
  const mismatched = get<{ n: number }>(reconcileSql.mismatched, account)!.n;
  const orphanPrincipal = get<{ n: number }>(reconcileSql.orphanPrincipal, account)!.n;
  return reconciliationVerdict({ positionsRealized: closed.s, ledgerFlows: flows.s, closedPositions: closed.n,
    cashUnits: cash.s, unitsMissing: cash.missing, unitsDivergence: cash.diverged,
    mismatchedClosedPositions: mismatched, orphanPrincipalEntries: orphanPrincipal });
}

/** G05: filled orders must match their linked positions, quantities, prices, fees and principal ledger movements.
 * Non-filled orders must have no execution evidence. */
export function fillEvidenceMismatches(account = PAPER_ACCOUNT): number {
  return readSnapshot(() => get<{ n: number }>(reconcileSql.fillEvidence, account, account)!.n +
    get<{ n: number }>(reconcileSql.positionEvidence, account, account)!.n);
}
