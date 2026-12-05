import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { BRAINOS_SESSION_ID } from '../ops/sessionContract.js';
import type { TradingMandate } from '../ops/tradingMandateContract.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { VENUE } from '../exec/paperOrders.js';
import { checkedUnits } from '../portfolio/money.js';
import { validateEvent, type FabricEvent } from '../fabric/contracts.js';
import { buildTradeOutcome, storedContentHash, type TradeOutcomePayload } from '../ditas/tradeOutcomes.js';
import type { PositionRow } from '../portfolio/ledger.js';
import { SOAK_CLOSED_TRADE_TARGET, type PaperSoakAuditRow } from './paperSoakEvidence.js';

export { SOAK_CLOSED_TRADE_TARGET } from './paperSoakEvidence.js';
type StoredOutcome = Parameters<typeof storedContentHash>[0] & { hash: string };
type Fill = { id: string; order_id: string; qty: number; price: number; fee: number; ts: number; side: string; purpose: string;
  instrument: string; account: string; venue: string; status: string; decision_id: string | null };

/** Reconstruct the session-scoped cohort from committed PAPER fills and the same
 * exact-unit DITAS settlement verifier. No estimates, new financial writes or claims
 * that the activity was organic, profitable, or produced by a deployed runtime. */
export function paperSoakClosedCohort(db: DatabaseSync, rows: readonly PaperSoakAuditRow[],
  scope: { version: number; fenceEpoch: number; firstAt: number; lastAt: number;
    mandate: Pick<TradingMandate, 'risk_policy_version' | 'strategy_config_version'> }) {
  const { version, fenceEpoch, firstAt, lastAt, mandate } = scope;
  const allowedStrategies = new Set(mandate.strategy_config_version.split(','));
  const reader = {
    all: <T>(sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params) as T[],
    get: <T>(sql: string, ...params: SQLInputValue[]) => db.prepare(sql).get(...params) as T | undefined,
  };
  const positions = reader.all<PositionRow>(`SELECT * FROM positions WHERE account=? AND status='CLOSED' AND
    opened_at>=? AND closed_at>=opened_at AND closed_at<=? ORDER BY closed_at,id`, PAPER_ACCOUNT, firstAt, lastAt);
  const byPosition = new Map<string, FabricEvent[]>();
  const eventIds = new Map<string, number>();
  const invalidPositions = new Set<string>();
  for (const row of rows) {
    if (row.actor !== 'oms' || row.action !== 'fill.recorded.v1' || !row.detail) continue;
    try {
      const raw = JSON.parse(row.detail);
      if (typeof raw?.eventId === 'string') eventIds.set(raw.eventId, (eventIds.get(raw.eventId) ?? 0) + 1);
      const parsed = validateEvent(raw);
      if (!parsed.ok) {
        if (typeof raw?.correlationId === 'string') invalidPositions.add(raw.correlationId);
        continue;
      }
      const e = parsed.event;
      if (e.eventType !== 'fill.recorded.v1' || e.accountId !== PAPER_ACCOUNT || e.environment !== 'PAPER' ||
          e.dataStatus !== 'VERIFIED' || !e.correlationId) continue;
      const group = byPosition.get(e.correlationId) ?? [];
      group.push(e); byPosition.set(e.correlationId, group);
    } catch { /* a malformed event cannot provide evidence */ }
  }
  let qualified = 0, linked = 0, total = 0n;
  for (const p of positions) {
    try {
      const events = byPosition.get(p.id) ?? [];
      const fills = reader.all<Fill>(`SELECT f.*,o.side,o.purpose,o.instrument,o.account,o.venue,o.status,o.decision_id FROM fills f
        JOIN orders o ON o.id=f.order_id WHERE o.position_id=? ORDER BY f.ts,f.id`, p.id);
      if (invalidPositions.has(p.id) || !p.decision_id || fills.length !== events.length || fills.length < 2 ||
          fills.some(f => f.account !== PAPER_ACCOUNT || f.venue !== VENUE || f.status !== 'FILLED' ||
            f.instrument !== p.instrument || f.ts < p.opened_at || f.ts > p.closed_at!)) continue;
      const buys = events.filter(e => e.payload.side === 'BUY');
      const sells = events.filter(e => e.payload.side === 'SELL');
      const [buy] = buys;
      const session = buy?.payload.sessionEvidence as Record<string, unknown> | undefined;
      // The opening mandate scoped the entry. Protective settlements retain their existing reconciliation checks.
      if (buys.length !== 1 || !sells.length || sells.filter(e => e.payload.closed === true).length !== 1 ||
          buy.payload.closed !== false || session?.sessionId !== BRAINOS_SESSION_ID ||
          session.sessionVersion !== version || session.fencingEpoch !== fenceEpoch ||
          buy.policyVersion !== mandate.risk_policy_version || buy.payload.strategy !== p.strategy ||
          buy.strategyVersion === undefined || !allowedStrategies.has(`${p.strategy}@${buy.strategyVersion}`)) continue;
      if (!fills.every(f => {
        const e = events.find(x => x.eventId === f.id);
        return e && eventIds.get(f.id) === 1 && e.causationId === f.order_id && e.instrumentId === p.instrument &&
          e.payload.positionId === p.id && e.payload.orderId === f.order_id && e.payload.decisionId === p.decision_id &&
          e.payload.side === f.side && e.payload.qty === f.qty && e.payload.price === f.price && e.payload.fee === f.fee &&
          e.occurredAt !== null && Date.parse(e.occurredAt) === f.ts &&
          (f.side === 'BUY' ? f.purpose === 'ENTRY' && f.ts === p.opened_at && f.decision_id === p.decision_id :
            f.side === 'SELL' && f.purpose.startsWith('EXIT_') &&
            typeof e.payload.closed === 'boolean' && (!e.payload.closed || f.ts === p.closed_at));
      })) continue;
      const final = sells.find(e => e.payload.closed === true)!;
      if (Date.parse(final.occurredAt!) !== p.closed_at) continue;
      linked++;
      const outcome = reader.get<StoredOutcome>('SELECT * FROM ditas_trade_outcomes WHERE position_id=?', p.id);
      if (!outcome || outcome.settlement !== 'VERIFIED' || outcome.hash !== storedContentHash(outcome) ||
          outcome.linked_at < p.closed_at! || outcome.decision_id !== p.decision_id || outcome.opened_at !== p.opened_at || outcome.closed_at !== p.closed_at ||
          outcome.instrument !== p.instrument || outcome.strategy !== p.strategy || outcome.strategy_version !== buy.strategyVersion) continue;
      const payload = JSON.parse(outcome.payload) as TradeOutcomePayload;
      const units = checkedUnits(payload.settlement.ledgerNetUnits);
      const rebuilt = buildTradeOutcome(p, outcome.linked_at, reader);
      if (rebuilt.settlement !== 'VERIFIED' || rebuilt.payload.settlement.ledgerNetUnits !== units ||
          rebuilt.netPnl !== outcome.net_pnl || payload.settlement.status !== 'VERIFIED' ||
          rebuilt.strategyVersion !== buy.strategyVersion) continue;
      total += BigInt(units);
      qualified++;
    } catch { /* missing, corrupt or legacy non-unit evidence is never counted */ }
  }
  // JSON-safe exact aggregate, even if the sum exceeds a JS safe integer.
  return { inWindowClosed: positions.length, sessionLinkedClosed: linked, verifiedClosed: qualified,
    excluded: positions.length - qualified, netPnlUnits: total.toString(), targetClosedTrades: SOAK_CLOSED_TRADE_TARGET,
    sampleThresholdMet: qualified >= SOAK_CLOSED_TRADE_TARGET, qualification: 'SAMPLED_PAPER_EVIDENCE_ONLY' as const };
}
