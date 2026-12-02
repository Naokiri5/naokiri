import { all, readSnapshot } from '../db/db.js';
import { PAPER_ACCOUNT } from './accountIdentity.js';
import { checkedUnits, quantityAtoms, roundedUnitRatio } from './money.js';

/** One read-only projection over the incumbent trade ledger, not a second accounting writer. */
export interface Booking {
  positionId: string; status: string; remaining: number; orderId: string | null; side: string;
  qty: number; filledAt: number; fills: number;
  principalUnits: unknown; feeUnits: unknown; principalRows: number; feeRows: number;
  ledgerAt: number; ledgerLastAt: number;
}

/**
 * Session-era net realized units plus exact unspent entry principal. Cost basis
 * is apportioned cumulatively, so rounding across partial exits cannot create
 * or lose cash units; a final close absorbs all remaining original debit.
 * Entry fees before the start are excluded, but carry-in exits during the
 * session count against the current mandate. Deposits never enter the result.
 */
/**
 * The same projection for both stores (SQLite `?`, PostgreSQL `$n`). Parameters, in order: account, since, since,
 * account, since, account, account, account (see SESSION_CAPITAL_PARAMS).
 */
export const sessionCapitalSql = (param: (n: number) => string) => `
      WITH relevant AS (
        SELECT id FROM positions WHERE account=${param(1)} AND
          (status='OPEN' OR opened_at>=${param(2)} OR closed_at>=${param(3)})
        UNION SELECT o.position_id FROM fills f JOIN orders o ON o.id=f.order_id
          WHERE o.account=${param(4)} AND f.ts>=${param(5)}
      ), executions AS (
        SELECT o.id,o.position_id,o.side,o.filled_qty,COUNT(f.id) fills,MIN(f.ts) filledAt
        FROM orders o LEFT JOIN fills f ON f.order_id=o.id
        WHERE o.account=${param(6)} AND o.status='FILLED' AND o.position_id IN (SELECT id FROM relevant)
        GROUP BY o.id,o.position_id,o.side,o.filled_qty
      ), cash AS (
        SELECT l.ref, SUM(CASE WHEN l.kind IN ('BUY','SELL') THEN l.amount_units END) principalUnits,
          SUM(CASE WHEN l.kind='FEE' THEN l.amount_units END) feeUnits,
          COUNT(CASE WHEN l.kind IN ('BUY','SELL') THEN 1 END) principalRows,
          COUNT(CASE WHEN l.kind='FEE' THEN 1 END) feeRows,
          MIN(l.ts) ledgerAt, MAX(l.ts) ledgerLastAt
        FROM ledger_entries l WHERE l.account=${param(7)} AND l.kind IN ('BUY','SELL','FEE') AND l.ref IN (SELECT id FROM executions)
        GROUP BY l.ref
      )
      SELECT p.id positionId,p.status,p.qty remaining,o.id orderId,o.side,o.filled_qty qty,o.fills,o.filledAt,
        c.principalUnits,c.feeUnits,c.principalRows,c.feeRows,c.ledgerAt,c.ledgerLastAt
      FROM relevant r JOIN positions p ON p.id=r.id AND p.account=${param(8)}
      LEFT JOIN executions o ON o.position_id=p.id LEFT JOIN cash c ON c.ref=o.id
      ORDER BY p.id, o.filledAt, CASE WHEN o.side='BUY' THEN 0 ELSE 1 END, o.id
`;
export const SESSION_CAPITAL_PARAMS = (account: string, since: number) => [account, since, since, account, since, account, account, account];

/** Pure fold shared by the SQLite runtime and the PostgreSQL rehearsal; throws on any unverifiable booking. */
export function foldSessionCapital(rows: readonly Booking[], since: number, at: number) {
  if (!Number.isSafeInteger(since) || since <= 0 || !Number.isSafeInteger(at) || since > at)
    throw new Error('INVALID_CAPITAL_WINDOW');
  let openUnits = 0n, realizedUnits = 0n;
  const grouped = new Map<string, Booking[]>();
  for (const row of rows) {
    const list = grouped.get(row.positionId) ?? [];
    list.push(row); grouped.set(row.positionId, list);
  }
  for (const bookings of grouped.values()) {
    const entry = bookings[0];
    if (entry.side !== 'BUY' || bookings.some((b, i) => !b.orderId || b.fills !== 1 ||
        (i > 0 && b.side !== 'SELL') || b.principalRows !== 1 || b.feeRows !== 1 ||
        !Number.isSafeInteger(b.filledAt) || b.filledAt <= 0 || b.filledAt > at ||
        b.ledgerAt !== b.filledAt || b.ledgerLastAt !== b.filledAt))
      throw new Error('CAPITAL_BOOKING_UNVERIFIED');
    const totalCost = -BigInt(checkedUnits(entry.principalUnits));
    const bought = quantityAtoms(entry.qty);
    if (totalCost <= 0n || bought <= 0n || !['OPEN','CLOSED'].includes(entry.status)) throw new Error('CAPITAL_ENTRY_UNVERIFIED');
    let sold = 0n, allocated = 0n;
    for (let i = 0; i < bookings.length; i++) {
      const b = bookings[i];
      const fee = BigInt(checkedUnits(b.feeUnits));
      if (fee > 0n) throw new Error('CAPITAL_FEE_UNVERIFIED');
      if (i === 0) {
        if (b.filledAt >= since) realizedUnits += fee;
        continue;
      }
      const qty = quantityAtoms(b.qty), proceeds = BigInt(checkedUnits(b.principalUnits));
      if (qty <= 0n || proceeds <= 0n) throw new Error('CAPITAL_EXIT_UNVERIFIED');
      sold += qty;
      const finalClose = entry.status === 'CLOSED' && i === bookings.length - 1;
      // Existing OMS uses a REAL quantity rounded to 12 places on partial exits;
      // allow only the same bounded conservation tolerance as reconciliation.
      if (sold > bought && !finalClose) throw new Error('CAPITAL_OVERSELL');
      const next = finalClose ? totalCost : roundedUnitRatio(totalCost * sold, bought);
      if (next < allocated || next > totalCost) throw new Error('CAPITAL_COST_BASIS_UNVERIFIED');
      if (b.filledAt >= since) realizedUnits += proceeds + fee - (next - allocated);
      allocated = next;
    }
    const remaining = quantityAtoms(entry.remaining);
    const quantityError = sold + remaining - bought;
    const tolerance = (bought > 10n ** 18n ? bought : 10n ** 18n) / 1_000_000_000n;
    if ((quantityError < 0n ? -quantityError : quantityError) > tolerance ||
        (entry.status === 'OPEN' && remaining <= 0n) ||
        (entry.status === 'CLOSED' && (remaining !== 0n || bookings.length < 2)))
      throw new Error('CAPITAL_QUANTITY_UNVERIFIED');
    if (entry.status === 'OPEN') openUnits += totalCost - allocated;
  }
  return { openUnits: checkedUnits(openUnits), realizedUnits: checkedUnits(realizedUnits) };
}

export function sessionCapitalUnits(since: number, at = Date.now()) {
  if (!Number.isSafeInteger(since) || since <= 0 || !Number.isSafeInteger(at) || since > at)
    throw new Error('INVALID_CAPITAL_WINDOW');
  return readSnapshot(() => foldSessionCapital(
    all<Booking>(sessionCapitalSql(() => '?'), ...SESSION_CAPITAL_PARAMS(PAPER_ACCOUNT, since)), since, at));
}
