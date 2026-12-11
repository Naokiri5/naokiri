import { checkedUnits, fromUnits, MONEY_TOLERANCE, LEDGER_BALANCE_PROJECTION } from './money.js';
import { VENUE } from '../exec/paperOrders.js';

/** Explicit dialect choices for this known financial query set. Not a general SQL translator. */
export function reconciliationQueries(dialect: 'sqlite' | 'postgres', scope: 'all' | 'protection' = 'all') {
  const p = dialect === 'sqlite' ? '?' : '$1';
  const max = dialect === 'sqlite' ? 'MAX' : 'GREATEST';
  const q = dialect === 'sqlite' ? '?' : '$2';
  const invalidFillShape = `fl.c IS NULL OR le.ref IS NULL OR pos.id IS NULL
    OR fl.invalid<>0 OR le.invalid<>0
    OR o.filled_qty<=0 OR o.avg_price IS NULL OR o.avg_price<=0
    OR ABS(fl.q-o.filled_qty)>0.000000001*${max}(1,o.filled_qty)
    OR ABS(fl.f-COALESCE(o.fees,0))>${MONEY_TOLERANCE} OR ABS(le.fees+fl.f)>${MONEY_TOLERANCE}
    OR (o.side='BUY' AND (le.buy_count=0 OR le.sell_count<>0))
    OR (o.side='SELL' AND (le.sell_count=0 OR le.buy_count<>0))
    OR o.side NOT IN ('BUY','SELL')`;
  const principalMismatch = (principal: string) =>
    `(o.side='BUY' AND ABS(le.buys+(${principal}))>${MONEY_TOLERANCE})
    OR (o.side='SELL' AND ABS(le.sells-(${principal}))>${MONEY_TOLERANCE})`;
  // The only discrepancy that can be isolated to settled history is the recorded fill price.
  // The order and ledger still agree and the position-wide quantity and cost checks below remain mandatory.
  const protectionFilter = scope === 'protection' ? `AND NOT COALESCE((
    o.status='FILLED' AND o.venue='${VENUE}' AND pos.status='CLOSED' AND pos.qty=0
    AND pos.closed_at>=pos.opened_at AND pos.exit_price>0
    AND o.type='MARKET' AND o.qty=o.filled_qty
    AND ((o.side='BUY' AND o.purpose='ENTRY' AND o.decision_id=pos.decision_id)
      OR (o.side='SELL' AND SUBSTR(o.purpose,1,5)='EXIT_' AND LENGTH(o.purpose)>5))
    AND NOT EXISTS (SELECT 1 FROM orders s WHERE s.position_id=pos.id AND s.purpose='PROTECTIVE_STOP' AND s.status='ACTIVE')
    AND NOT (${invalidFillShape})
    AND NOT (${principalMismatch('o.avg_price*o.filled_qty')})
  ), FALSE)` : '';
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
    orphanFill: `SELECT COUNT(*) n FROM fills fl LEFT JOIN orders o ON o.id=fl.order_id WHERE o.id IS NULL`,
    fillEvidence: `SELECT COUNT(*) n FROM orders o
      LEFT JOIN positions pos ON pos.id=o.position_id AND pos.account=o.account AND pos.instrument=o.instrument
      LEFT JOIN (SELECT order_id, SUM(qty) q, SUM(fee) f, SUM(qty*price) principal, COUNT(*) c,
        COUNT(CASE WHEN qty<=0 OR price<=0 OR fee<0 THEN 1 END) invalid FROM fills GROUP BY order_id) fl ON fl.order_id=o.id
      LEFT JOIN (SELECT ref, SUM(CASE WHEN kind='FEE' THEN amount ELSE 0 END) fees,
        SUM(CASE WHEN kind='BUY' THEN amount ELSE 0 END) buys,
        SUM(CASE WHEN kind='SELL' THEN amount ELSE 0 END) sells,
        COUNT(CASE WHEN kind='BUY' THEN 1 END) buy_count,
        COUNT(CASE WHEN kind='SELL' THEN 1 END) sell_count,
        COUNT(CASE WHEN (kind IN ('BUY','FEE') AND amount>0) OR (kind='SELL' AND amount<=0) THEN 1 END) invalid
        FROM ledger_entries WHERE account=${p} AND kind IN ('BUY','SELL','FEE') GROUP BY ref) le ON le.ref=o.id
      WHERE o.account=${q} ${protectionFilter} AND (
        (o.status='FILLED' AND (
          ${invalidFillShape}
          OR ABS(fl.principal - o.avg_price*o.filled_qty) > ${MONEY_TOLERANCE}
          OR ${principalMismatch('fl.principal')}))
        OR (o.status<>'FILLED' AND (fl.c IS NOT NULL OR o.filled_qty<>0 OR le.ref IS NOT NULL)))`,
    // Position sums use the per-order quantities, prices and fees already checked
    // against fills above. This independently detects coordinated position/stop
    // tampering and open realized PnL corruption without a second financial writer.
    positionEvidence: `SELECT COUNT(*) n FROM positions pos
      LEFT JOIN (SELECT position_id, account, instrument,
        COUNT(CASE WHEN side='BUY' THEN 1 END) buy_count,
        SUM(CASE WHEN side='BUY' THEN filled_qty ELSE 0 END) bought,
        SUM(CASE WHEN side='SELL' THEN filled_qty ELSE 0 END) sold,
        SUM(CASE WHEN side='BUY' THEN filled_qty*avg_price ELSE 0 END) cost,
        SUM(CASE WHEN side='SELL' THEN filled_qty*avg_price ELSE 0 END) proceeds,
        SUM(fees) fees FROM orders WHERE account=${p} AND status='FILLED'
        GROUP BY position_id,account,instrument) o
        ON o.position_id=pos.id AND o.account=pos.account AND o.instrument=pos.instrument
      WHERE pos.account=${q} AND (
        o.buy_count IS NULL OR o.buy_count<>1 OR pos.direction<>'LONG'
        OR pos.status NOT IN ('OPEN','CLOSED') OR pos.entry_price<=0 OR pos.fees<0
        OR (pos.status='OPEN' AND pos.qty<=0) OR (pos.status='CLOSED' AND pos.qty<>0)
        OR o.bought<=0 OR o.sold<0 OR o.sold>o.bought+0.000000001*${max}(1,o.bought)
        OR ABS(o.bought-o.sold-pos.qty)>0.000000001*${max}(1,o.bought)
        OR ABS(o.cost-o.bought*pos.entry_price)>${MONEY_TOLERANCE}
        OR ABS(o.fees-pos.fees)>${MONEY_TOLERANCE}
        OR ABS(o.proceeds-o.sold*pos.entry_price-o.fees-pos.realized_pnl)>${MONEY_TOLERANCE})`,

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
