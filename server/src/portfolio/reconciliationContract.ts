import { checkedUnits, fromUnits, MONEY_TOLERANCE, LEDGER_BALANCE_PROJECTION } from './money.js';

/** Explicit dialect choices for this known financial query set. Not a general SQL translator. */
export function reconciliationQueries(dialect: 'sqlite' | 'postgres') {
  const p = dialect === 'sqlite' ? '?' : '$1';
  const max = dialect === 'sqlite' ? 'MAX' : 'GREATEST';
  const q = dialect === 'sqlite' ? '?' : '$2';
  return {
    closed: `SELECT COALESCE(SUM(realized_pnl),0) s, COUNT(*) n FROM positions WHERE account=${p} AND status='CLOSED'`,
    flows: `SELECT COALESCE(SUM(l.amount),0) s FROM ledger_entries l JOIN orders o ON o.id=l.ref JOIN positions p ON p.id=o.position_id
      WHERE l.account=${p} AND p.status='CLOSED' AND l.kind IN ('BUY','SELL','FEE')`,
    cash: `SELECT ${LEDGER_BALANCE_PROJECTION} FROM ledger_entries WHERE account=${p}`,
    mismatched: `SELECT COUNT(*) n FROM (
      SELECT p.id FROM positions p
      LEFT JOIN orders o ON o.position_id=p.id AND o.account=p.account
      LEFT JOIN ledger_entries l ON l.ref=o.id AND l.account=p.account AND l.kind IN ('BUY','SELL','FEE')
      WHERE p.account=${p} AND p.status='CLOSED'
      GROUP BY p.id,p.realized_pnl
      HAVING ABS(p.realized_pnl-COALESCE(SUM(l.amount),0)) >= ${MONEY_TOLERANCE}
        OR COUNT(CASE WHEN l.kind='BUY' THEN 1 END)=0
        OR COUNT(CASE WHEN l.kind='SELL' THEN 1 END)=0
      ) mismatches`,
    orphanPrincipal: `SELECT COUNT(*) n FROM ledger_entries l
      LEFT JOIN orders o ON o.id=l.ref AND o.account=l.account
      LEFT JOIN positions p ON p.id=o.position_id AND p.account=l.account
      WHERE l.account=${p} AND l.kind IN ('BUY','SELL','FEE') AND (o.id IS NULL OR p.id IS NULL)`,
    fillEvidence: `SELECT COUNT(*) n FROM orders o
      LEFT JOIN (SELECT order_id, SUM(qty) q, SUM(fee) f, COUNT(*) c FROM fills GROUP BY order_id) fl ON fl.order_id=o.id
      LEFT JOIN (SELECT ref, SUM(amount) a FROM ledger_entries WHERE account=${p} AND kind='FEE' GROUP BY ref) le ON le.ref=o.id
      WHERE o.account=${q} AND (
        (o.status='FILLED' AND (
          fl.c IS NULL
          OR ABS(fl.q - o.filled_qty) > 0.000000001 * ${max}(1, o.filled_qty)
          OR ABS(fl.f - COALESCE(o.fees, 0)) > ${MONEY_TOLERANCE}
          OR ABS(COALESCE(le.a, 0) + fl.f) > ${MONEY_TOLERANCE}))
        OR (o.status<>'FILLED' AND (fl.c IS NOT NULL OR o.filled_qty<>0 OR le.a IS NOT NULL)))`,
  };
}

export function reconciliationVerdict(input: {
  positionsRealized: number; ledgerFlows: number; closedPositions: number;
  cashUnits: unknown; unitsMissing: unknown; unitsDivergence: unknown;
  mismatchedClosedPositions: number; orphanPrincipalEntries: number;
}) {
  const { positionsRealized, ledgerFlows, closedPositions, mismatchedClosedPositions, orphanPrincipalEntries } = input;
  const difference = Math.abs(positionsRealized - ledgerFlows);
  const unitsMissing = checkedUnits(input.unitsMissing), unitsDivergence = checkedUnits(input.unitsDivergence);
  const cash = fromUnits(checkedUnits(input.cashUnits));
  const ok = Number.isFinite(cash) && cash >= 0 && Number.isFinite(difference) && difference < MONEY_TOLERANCE &&
    mismatchedClosedPositions === 0 && orphanPrincipalEntries === 0 && unitsMissing === 0 && unitsDivergence === 0;
  return { ok, positionsRealized, ledgerFlows, difference, closedPositions, cash,
    mismatchedClosedPositions, orphanPrincipalEntries, unitsMissing, unitsDivergence,
    detail: `${closedPositions} closed positions: realized ${positionsRealized.toFixed(6)} vs ledger ${ledgerFlows.toFixed(6)} (diff ${difference.toExponential(2)}); ${mismatchedClosedPositions} mismatched positions, ${orphanPrincipalEntries} unlinked principal or fee entries; ${unitsMissing} ledger rows without units, ${unitsDivergence} rows where REAL amount and integer units diverge` };
}
