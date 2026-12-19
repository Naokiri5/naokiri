/**
 * Shared identity of paper OMS orders. The OMS writes these values and recovery, session control and release gates
 * read them, so they live in one place: if they drifted, every open position's stop would look unreconciled, or an
 * approval with execution evidence could be closed by one path and not another.
 */
import type { DecisionReport } from '../decision/engine.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { floorPositiveCashUnits } from '../portfolio/money.js';
import { issueEntryAuthorization } from './authorization.js';

export const VENUE = 'binance-paper';
/** Order type of the protective stop the paper OMS creates and monitors itself. */
export const PAPER_STOP_TYPE = 'STOP_MARKET (OMS-monitored, paper)';
/**
 * The only approval rows that may be closed (rejected, cancelled, expired) without reconciliation: never filled, never
 * linked to a position, no fill recorded. An approval carrying execution evidence stays in the unresolved set that
 * recovery reports (exec/recovery.ts) instead of being hidden by a terminal status. Use in an UPDATE on `orders`.
 */
export const UNFILLED_APPROVAL = "status='PENDING_APPROVAL' AND filled_qty=0 AND position_id IS NULL AND NOT EXISTS (SELECT 1 FROM fills f WHERE f.order_id=orders.id)";
/** The owner's cancel-pending-entries scope (emergency pause/stop), shared by both stores: every unfilled entry approval. */
export const PENDING_ENTRY_APPROVALS = `purpose='ENTRY' AND ${UNFILLED_APPROVAL}`;

/** A pending entry approval as both stores read it (created_at is the moment the owner was asked). */
export interface ApprovalOrder {
  id: string;
  status: string;
  client_order_id: string;
  account: string;
  venue: string;
  side: string;
  purpose: string;
  decision_id: string | null;
  instrument: string;
  qty: number;
  limit_price: number | null;
  stop_price: number | null;
  created_at: number;
}

/** The pending order is exactly the approval of this decision: same account, venue, decision, instrument and client id. */
export function matchesApproval(order: ApprovalOrder, report: DecisionReport) {
  return order.status === 'PENDING_APPROVAL' && order.account === PAPER_ACCOUNT && order.venue === VENUE &&
    order.purpose === 'ENTRY' && order.side === 'BUY' && report.decision === 'APPROVED_FOR_USER_CONFIRMATION' &&
    order.decision_id === report.id && order.instrument === report.instrumentId &&
    order.client_order_id === `entry-${report.candidateId}`;
}

/** The stored decision behind a pending approval, or null when it is missing, unreadable or not this approval's. */
export function readApproval(order: ApprovalOrder, json: string | null): DecisionReport | null {
  try {
    const report = json ? JSON.parse(json) as DecisionReport | null : null;
    if (report && matchesApproval(order, report) && typeof report.strategy?.id === 'string' &&
        typeof report.strategy.version === 'string' && typeof report.consensus?.expiresAt === 'string' &&
        Number.isFinite(report.entryRef) && Number.isFinite(report.stopLoss) && Array.isArray(report.takeProfit)) return report;
  } catch { /* Unreadable evidence invalidates this approval. */ }
  return null;
}

/** Recover the pending approval's execution ceilings from its verified decision report. */
export function approvalBounds(report: DecisionReport, at: number) {
  if (!report.risk) return null;
  const issued = issueEntryAuthorization(report.risk, { account: PAPER_ACCOUNT, instrumentId: report.instrumentId,
    decisionId: report.id, actor: 'owner', mode: 'APPROVAL', issuedAt: at, expiresAt: Date.parse(report.consensus.expiresAt) });
  if ('reason' in issued || issued.authorization.policyVersion <= 0) return null;
  const { qty, maxCost, limitPrice, policyVersion } = issued.authorization;
  try {
    const maxCostUnits = floorPositiveCashUnits(maxCost);
    return maxCostUnits > 0 ? { qty, maxCostUnits, limitPrice, policyVersion } : null;
  } catch { return null; }
}
