import { get } from '../db/db.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { PAPER_STOP_TYPE, VENUE } from './paperOrders.js';

// Shared structural rule for the active stop. The OMS monitor and recovery must agree;
// an apparently matching quantity/price cannot substitute for the canonical order.
const CANONICAL_STOP = `
  o.purpose='PROTECTIVE_STOP' AND o.side='SELL' AND o.status='ACTIVE'
  AND o.filled_qty=0 AND o.venue=? AND o.type=?
  AND o.client_order_id='stop-'||o.position_id
  AND NOT EXISTS (SELECT 1 FROM fills f WHERE f.order_id=o.id)
  AND NOT EXISTS (SELECT 1 FROM orders duplicate
    WHERE duplicate.position_id=o.position_id AND duplicate.purpose='PROTECTIVE_STOP'
      AND duplicate.status='ACTIVE' AND duplicate.id<>o.id)
  AND EXISTS (SELECT 1 FROM positions p WHERE p.id=o.position_id AND p.account=o.account
    AND p.instrument=o.instrument AND p.status='OPEN' AND p.direction='LONG'
    AND p.qty>0 AND o.qty>0 AND ABS(o.qty-p.qty)<0.000000001
    AND p.stop_price>0 AND p.stop_price<=1.7976931348623157e308 AND o.stop_price=p.stop_price)
`;

export function canonicalActiveStop(positionId: string): boolean {
  return !!get(`SELECT 1 FROM orders o WHERE o.account=? AND o.position_id=? AND (${CANONICAL_STOP})`,
    PAPER_ACCOUNT, positionId, VENUE, PAPER_STOP_TYPE);
}

/**
 * PAPER fills settle atomically. Any surviving transitional or unknown state is
 * quarantined, including PENDING_RESERVE, SUBMITTED and PARTIALLY_FILLED.
 * Do not resolve or refund on missing venue evidence. The only nonterminal
 * exceptions are an unfilled approval request and a genuine active protective stop.
 * Read-only: used by the risk gate, OMS, readiness and release reporting.
 */
export function unreconciledPaperOrders(): number {
  const count = get<{ count: number }>(`
    SELECT COUNT(*) AS count FROM orders o
    WHERE o.account=? AND (
      o.status NOT IN ('FILLED','CANCELLED','CANCELED','REJECTED','EXPIRED','PENDING_APPROVAL','ACTIVE')
      OR (o.status='PENDING_APPROVAL' AND (
        o.purpose<>'ENTRY' OR o.side<>'BUY' OR o.filled_qty<>0 OR o.position_id IS NOT NULL
        -- A recorded fill is execution evidence even when filled_qty was never updated.
        OR EXISTS (SELECT 1 FROM fills f WHERE f.order_id=o.id)
      ))
      OR (o.status='ACTIVE' AND NOT COALESCE((${CANONICAL_STOP}),0))
    )`, PAPER_ACCOUNT, VENUE, PAPER_STOP_TYPE)?.count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
    throw new Error('PAPER_ORDER_RECOVERY_UNAVAILABLE');
  return count;
}
