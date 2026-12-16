// Shared structural rule for the active stop. The OMS monitor and recovery must agree;
// an apparently matching quantity/price cannot substitute for the canonical order.
const canonicalStop = (venue: string, type: string) => `
  o.purpose='PROTECTIVE_STOP' AND o.side='SELL' AND o.status='ACTIVE'
  AND o.filled_qty=0 AND o.venue=${venue} AND o.type=${type}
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

/** One canonical recovery predicate, with explicit parameter dialects. */
export function paperRecoveryQueries(dialect: 'sqlite' | 'postgres') {
  const account = dialect === 'sqlite' ? '?' : '$1';
  const venue = dialect === 'sqlite' ? '?' : '$2';
  const type = dialect === 'sqlite' ? '?' : '$3';
  const stop = canonicalStop(venue, type);
  const falseValue = dialect === 'sqlite' ? '0' : 'FALSE';
  return {
    activeStop: `SELECT 1 FROM orders o WHERE o.account=${account} AND o.position_id=${dialect === 'sqlite' ? '?' : '$2'} AND (${canonicalStop(dialect === 'sqlite' ? '?' : '$3', dialect === 'sqlite' ? '?' : '$4')})`,
    unresolved: `SELECT COUNT(*) AS count FROM orders o
    WHERE o.account=${account} AND (
      o.status NOT IN ('FILLED','CANCELLED','CANCELED','REJECTED','EXPIRED','PENDING_APPROVAL','ACTIVE')
      OR (o.status='PENDING_APPROVAL' AND (
        o.purpose<>'ENTRY' OR o.side<>'BUY' OR o.filled_qty<>0 OR o.position_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM fills f WHERE f.order_id=o.id)
      ))
      OR (o.status='ACTIVE' AND NOT COALESCE((${stop}),${falseValue}))
    )`,
    /** Open positions without the canonical stop, in openPositions() order; same predicate as missingStops. */
    unprotectedPositions: `SELECT pos.id FROM positions pos
      WHERE pos.account=${account} AND pos.status='OPEN' AND NOT EXISTS (
        SELECT 1 FROM orders o WHERE o.account=pos.account AND o.position_id=pos.id AND (${stop})
      ) ORDER BY pos.opened_at, pos.id`,
    missingStops: `SELECT COUNT(*) AS count FROM positions pos
      WHERE pos.account=${account} AND pos.status='OPEN' AND NOT EXISTS (
        SELECT 1 FROM orders o WHERE o.account=pos.account AND o.position_id=pos.id AND (${stop})
      )`,
  };
}
