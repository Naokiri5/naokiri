/**
 * PostgreSQL rehearsal reader for the account state the risk gate sizes from (BrainOS G2): exact cash and funding
 * units, open positions, the stored performance checkpoint, funding history, the recent loss streak and today's
 * realized result, projected by the same pure arithmetic as the incumbent SQLite ledger (projectAccountState).
 * `postgresAccountState` runs on the caller's query, so a later locked entry unit can reuse it; the session reader
 * wraps it in one bounded read-only snapshot. Stricter than SQLite: a ledger row whose amount and exact units diverge
 * throws. SQLite stays the authoritative store; nothing here is wired into the runtime.
 */
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresInteger, type PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { readRiskSnapshot } from '../risk/postgresRiskRead.js';
import { checkedUnits, fromUnits } from './money.js';
import { projectAccountState, type AccountState } from './ledger.js';
import { FUNDING_ORDER, marksKey, openQuantities, parseStoredMarks, RECENT_CLOSED_ORDER, type ExecutableMark, type StressTerms,
  type ValuedPosition } from './marksContract.js';
import { postgresExactUnits } from './postgresMarks.js';

export interface PostgresAccountStateArgs {
  account: string;
  nowTs: number;
  /** Pure market read: the full-size sell walked on a fresh book, or null when the instrument cannot be marked. */
  markFor: (instrument: string, qty: number, nowTs: number) => ExecutableMark | null;
  stress?: StressTerms;
}

const finite = (value: unknown, code: string) => {
  const n = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(n)) throw new Error(code);
  return n;
};

export async function postgresAccountState(query: PgQuery, args: PostgresAccountStateArgs): Promise<AccountState> {
  const { account, nowTs } = args;
  const cash = fromUnits(await postgresExactUnits(query, '', account));
  const deposits = fromUnits(await postgresExactUnits(query, " AND kind IN ('DEPOSIT','WITHDRAW')", account));
  // Same projection as the incumbent valuation; non-finite fields are carried through and fail closed there.
  const positions: ValuedPosition[] = (await query(`SELECT instrument, direction, qty, entry_price, stop_price FROM positions
    WHERE account=$1 AND status='OPEN' ORDER BY opened_at, id`, [account])).map(p => ({
    instrument: String(p.instrument), direction: String(p.direction), qty: Number(p.qty), entry_price: Number(p.entry_price), stop_price: Number(p.stop_price),
  }));
  const executable = new Map<string, ExecutableMark>();
  for (const [instrument, qty] of openQuantities(positions)) {
    const mark = args.markFor(instrument, qty, nowTs);
    if (mark) executable.set(instrument, mark);
  }
  const stored = (await query('SELECT value FROM settings WHERE key=$1', [marksKey(account)]))[0];
  const funding = await query(`SELECT amount_units::text AS amount_units FROM ledger_entries WHERE account=$1 AND kind IN ('DEPOSIT','WITHDRAW')
    ORDER BY ${FUNDING_ORDER}`, [account]);
  const closed = await query(`SELECT realized_pnl FROM positions WHERE account=$1 AND status='CLOSED' ORDER BY ${RECENT_CLOSED_ORDER} LIMIT 20`, [account]);
  const { state, dayStart } = projectAccountState(account, nowTs, {
    cash, deposits, positions, executable,
    storedMarks: stored ? parseStoredMarks(stored.value) : null,
    fundingHistory: () => {
      let units = 0;
      return funding.map(row => { units = checkedUnits(units + checkedUnits(postgresInteger(row.amount_units))); return fromUnits(units); });
    },
    recentClosedPnl: closed.map(row => finite(row.realized_pnl, 'REALIZED_PNL_INVALID')),
  }, args.stress);
  const today = (await query(`SELECT COALESCE(SUM(realized_pnl),0)::float8 AS s FROM positions
    WHERE account=$1 AND status='CLOSED' AND closed_at>=$2`, [account, dayStart]))[0];
  return { ...state, realizedToday: finite(today?.s, 'REALIZED_PNL_INVALID') };
}

export function readAccountStatePostgres(session: PostgresRehearsalSession, args: PostgresAccountStateArgs): Promise<AccountState> {
  return readRiskSnapshot(session, query => postgresAccountState(query, args));
}
