import type { LeaseFence } from '../ops/leaseContract.js';
import { lockPostgresFence } from '../ops/postgresLease.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { lockFinancialTables, requestClockDenial } from '../exec/postgresSettlement.js';
import { PAPER_ACCOUNT } from './accountIdentity.js';
import { checkedUnits, fromUnits, LEDGER_BALANCE_PROJECTION } from './money.js';
import { FUNDING_ORDER, marksKey, openQuantities, projectedMarks, valueOpenPositions, type ExecutableMark, type PerformanceMarks,
  type ValuedPosition } from './marksContract.js';

export interface PostgresMarksRequest {
  fence: LeaseFence;
  /** Valuation timestamp; must be within the executable quote-age bound of the database clock. */
  at: number;
  /**
   * Pure, synchronous market read called after every lock is held: the full-size sell walked on a fresh book for the
   * total open quantity of `instrument` at `nowTs` (`walkBook(...).filledFully`), or null when it cannot be marked.
   */
  markFor: (instrument: string, qty: number, nowTs: number) => ExecutableMark | null;
}
export type PostgresMarksResult = { ok: true; written: boolean; marks: PerformanceMarks | null } | { ok: false; reason: string };

/** Exact unit sum and its integrity counters; any missing or diverged row fails closed. */
async function exactUnits(query: PgQuery, kinds: string) {
  const row = (await query(`SELECT s::text, missing::text, diverged::text FROM (SELECT ${LEDGER_BALANCE_PROJECTION}
    FROM ledger_entries WHERE account=$1${kinds}) balance`, [PAPER_ACCOUNT]))[0];
  if (!row || postgresInteger(row.missing) !== 0 || postgresInteger(row.diverged) !== 0) throw new Error('LEDGER_UNITS_MISSING: ledger rows without exact units');
  return checkedUnits(postgresInteger(row.s));
}

/**
 * Isolated PostgreSQL rehearsal port of the SQLite portfolio-marks checkpoint (portfolio/ledger.ts
 * checkpointPortfolioMarks), F1 increment 4. Not wired to the runtime: SQLite stays the only authoritative writer.
 * Lock order engine fence -> ledger -> audit (the settlement order), so the valuation never sees half of an entry or
 * exit, then the shared pure valuation and projection (portfolio/marksContract.ts) and a second fence check before
 * COMMIT. An incomplete valuation (any open position without a finite, positive executable mark) writes nothing, as
 * in SQLite. Stricter than SQLite: a ledger row whose amount and exact units diverge fails the checkpoint.
 */
export class PostgresPortfolioMarks {
  constructor(private readonly session: PostgresRehearsalSession) {}

  async checkpoint(request: PostgresMarksRequest): Promise<PostgresMarksResult> {
    if (request.fence.name !== 'engine') throw new Error('PORTFOLIO_CHECKPOINT_REQUIRES_ENGINE_LEASE');
    return this.session.transaction(async query => {
      await lockPostgresFence(query, request.fence);
      await lockFinancialTables(query);
      const dbNow = await postgresClock(query), at = request.at;
      if (requestClockDenial(at, dbNow)) return { ok: false, reason: 'MARKS_CLOCK_UNVERIFIED' };
      const cash = fromUnits(await exactUnits(query, ''));
      const deposits = fromUnits(await exactUnits(query, " AND kind IN ('DEPOSIT','WITHDRAW')"));
      const positions: ValuedPosition[] = (await query(`SELECT instrument, direction, qty, entry_price, stop_price FROM positions
        WHERE account=$1 AND status='OPEN' ORDER BY opened_at, id`, [PAPER_ACCOUNT])).map(p => ({
        instrument: String(p.instrument), direction: String(p.direction), qty: Number(p.qty), entry_price: Number(p.entry_price), stop_price: Number(p.stop_price),
      }));
      const executable = new Map<string, ExecutableMark>();
      for (const [instrument, qty] of openQuantities(positions)) {
        const mark = request.markFor(instrument, qty, at);
        if (mark) executable.set(instrument, mark);
      }
      const valuation = valueOpenPositions(cash, deposits, positions, executable);
      if (valuation.marksMissing.length) return { ok: true, written: false, marks: null };

      const stored = (await query('SELECT value FROM settings WHERE key=$1 FOR UPDATE', [marksKey(PAPER_ACCOUNT)]))[0];
      let previous: PerformanceMarks | null = null;
      if (stored) {
        const parsed: unknown = JSON.parse(String(stored.value));
        if (!parsed || typeof parsed !== 'object') throw new Error('INVALID_PORTFOLIO_CHECKPOINT');
        previous = parsed as PerformanceMarks;
      }
      const funding = await query(`SELECT amount_units::text AS amount_units FROM ledger_entries WHERE account=$1 AND kind IN ('DEPOSIT','WITHDRAW')
        ORDER BY ${FUNDING_ORDER}`, [PAPER_ACCOUNT]);
      const marks = projectedMarks(previous, valuation.equity - valuation.deposits, valuation.deposits, at, () => {
        let units = 0;
        return funding.map(row => { units = checkedUnits(units + checkedUnits(postgresInteger(row.amount_units))); return fromUnits(units); });
      });
      if (marks === previous) return { ok: true, written: false, marks };
      await query(`INSERT INTO settings(key,value,updated_at) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        [marksKey(PAPER_ACCOUNT), JSON.stringify(marks), at]);
      await lockPostgresFence(query, request.fence);
      return { ok: true, written: true, marks };
    });
  }
}
