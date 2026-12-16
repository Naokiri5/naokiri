import { auditRecord } from '../core/audit.js';
import { canonical } from '../core/signing.js';
import { decisionEvidenceHash } from '../decision/commitment.js';
import type { DecisionReport } from '../decision/engine.js';
import { validateEvent } from '../fabric/contracts.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresInteger } from '../ops/postgresRehearsalSession.js';
import { BRAINOS_SESSION_ID } from '../ops/sessionContract.js';
import { completeMandate, LANE_SCOPE } from '../ops/tradingMandateContract.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { toUnits } from '../portfolio/money.js';
import { PAPER_FILL_TOPIC, paperFillSnapshotId } from './fillEvents.js';
import { VENUE } from './paperOrders.js';

type Row = Record<string, unknown>;
type EntryReceipt = { ok: true; orderId: string; positionId: string; costUnits: number };

function sameStoredDecision(raw: unknown, report: DecisionReport): boolean {
  if (typeof raw !== 'string') return false;
  try {
    const stored = JSON.parse(raw) as DecisionReport | null;
    return !!stored && canonical(stored) === canonical(report) &&
      (stored.evidenceHash === undefined || stored.evidenceHash === decisionEvidenceHash(stored));
  } catch { return false; }
}

function timestamp(value: unknown): number | null {
  try {
    const at = postgresInteger(String(value));
    return at > 0 ? at : null;
  } catch { return null; }
}

function exactDebit(row: Row | undefined, amount: number, at: number): number | null {
  if (!row || row.account !== PAPER_ACCOUNT || row.amount !== -amount || timestamp(row.ts) !== at) return null;
  try {
    const stored = postgresInteger(row.amount_units);
    return stored === toUnits(-amount) ? -stored : null;
  } catch { return null; }
}

function chainHash(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value));
}

function matchesOwnerApproval(row: Row, orderId: string, fillAuditAt: number): boolean {
  const at = timestamp(row.predecessor_at), previousHash = row.predecessor_previous_hash;
  if (at === null || at > fillAuditAt || row.predecessor_actor !== 'owner' || row.predecessor_action !== 'order.approve' ||
      !chainHash(previousHash) || previousHash !== row.prior_hash) return false;
  const expected = auditRecord(previousHash, at, 'owner', 'order.approve', { orderId });
  return row.predecessor_hash === expected.hash && row.predecessor_detail === expected.detail;
}

async function matchesSessionEvidence(
  query: PgQuery, evidence: unknown, report: DecisionReport, policyVersion: number, orderAt: number, fillAt: number,
): Promise<boolean> {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false;
  const { sessionId, sessionVersion, fencingEpoch } = evidence as Row;
  if (sessionId !== BRAINOS_SESSION_ID || typeof sessionVersion !== 'number' || !Number.isSafeInteger(sessionVersion) ||
      sessionVersion <= 0 || typeof fencingEpoch !== 'number' || !Number.isSafeInteger(fencingEpoch) || fencingEpoch <= 0) return false;

  const [opened] = await query(`SELECT kind, from_state, to_state, ts::text, fence_epoch::text, mandate_json
    FROM brainos_session_events WHERE session_id=$1 AND version=$2`, [sessionId, sessionVersion]);
  if (!opened || opened.kind !== 'OWNER_OPEN_SPOT_PAPER_SESSION' || opened.from_state !== 'CLOSED' ||
      opened.to_state !== 'RUNNING' || timestamp(opened.fence_epoch) !== fencingEpoch ||
      typeof opened.mandate_json !== 'string') return false;
  const openedAt = timestamp(opened.ts), decisionAt = Date.parse(report.createdAt);
  if (openedAt === null || !Number.isSafeInteger(decisionAt) || decisionAt < openedAt || decisionAt > fillAt || orderAt < openedAt) return false;
  try {
    const mandate = completeMandate(JSON.parse(opened.mandate_json));
    return !!mandate && mandate.market_scope === LANE_SCOPE.SPOT_PAPER && mandate.authorized_at === openedAt &&
      fillAt < mandate.expires_at && mandate.risk_policy_version === policyVersion &&
      typeof mandate.authorized_by === 'string' && mandate.authorized_by.trim().length > 0 &&
      typeof mandate.strategy_config_version === 'string' &&
      mandate.strategy_config_version.split(',').includes(`${report.strategy.id}@${report.strategy.version}`);
  } catch { return false; }
}

/**
 * Recover a booked entry in the caller's consistent read-only snapshot. The
 * original fill and debits establish the receipt even after the position has
 * been reduced or closed. Missing evidence does not authorize another entry.
 */
export async function readPostgresEntryReceipt(
  query: PgQuery, report: DecisionReport, order: Row, expectedPolicyVersion: number,
): Promise<EntryReceipt | null> {
  const orderId = order.id, positionId = order.position_id;
  const expiresAt = Date.parse(report.consensus?.expiresAt ?? '');
  if (!Number.isSafeInteger(expectedPolicyVersion) || expectedPolicyVersion <= 0 || !Number.isSafeInteger(expiresAt) ||
      typeof orderId !== 'string' || !orderId || typeof positionId !== 'string' || !positionId ||
      order.client_order_id !== `entry-${report.candidateId}` || order.decision_id !== report.id ||
      order.account !== PAPER_ACCOUNT || order.venue !== VENUE || order.instrument !== report.instrumentId ||
      order.status !== 'FILLED' || order.side !== 'BUY' || order.purpose !== 'ENTRY' || order.type !== 'MARKET' ||
      report.market !== 'crypto' || report.venue !== 'binance' ||
      report.source === 'MANUAL' || (report.decision !== 'PAPER_TRADE' && report.decision !== 'APPROVED_FOR_USER_CONFIRMATION')) return null;

  const fills = await query(`SELECT d.report, d.candidate_id, d.instrument, d.market, d.direction, d.strategy, d.decision, d.consensus_id,
      (SELECT snapshot_id FROM ditas_events WHERE dedupe_key=$4 AND kind='DECISION') AS snapshot_id,
      p.account AS position_account, p.instrument AS position_instrument, p.market AS position_market,
      p.direction AS position_direction, p.strategy AS position_strategy, p.status AS position_status,
      p.entry_price, p.initial_stop, p.opened_at::text, f.id AS fill_id, f.qty, f.price, f.fee, f.liquidity, f.ts::text AS filled_at
    FROM decisions d
    JOIN positions p ON p.decision_id=d.id
    JOIN fills f ON f.order_id=$3
    WHERE d.id=$1 AND p.id=$2 AND NOT EXISTS (
      SELECT 1 FROM orders other WHERE other.position_id=p.id AND other.side='BUY' AND other.id<>$3
    ) LIMIT 2`, [report.id, positionId, orderId, `decision:${report.id}`]);
  if (fills.length !== 1) return null;
  const entry = fills[0];
  const fillId = entry.fill_id, qty = entry.qty, price = entry.price, fee = entry.fee;
  const snapshotId = paperFillSnapshotId(typeof entry.snapshot_id === 'string' ? entry.snapshot_id : undefined);
  const at = timestamp(entry.filled_at), createdAt = timestamp(order.created_at);
  if (entry.candidate_id !== report.candidateId || entry.instrument !== report.instrumentId || entry.market !== report.market ||
      entry.direction !== 'LONG' || entry.strategy !== report.strategy?.id || entry.decision !== report.decision ||
      entry.consensus_id !== report.consensus?.id || !sameStoredDecision(entry.report, report) ||
      entry.position_account !== PAPER_ACCOUNT || entry.position_instrument !== report.instrumentId ||
      entry.position_market !== report.market || entry.position_direction !== 'LONG' || entry.position_strategy !== report.strategy.id ||
      (entry.position_status !== 'OPEN' && entry.position_status !== 'CLOSED') ||
      entry.entry_price !== price || entry.initial_stop !== report.stopLoss ||
      typeof fillId !== 'string' || !fillId || entry.liquidity !== 'TAKER' ||
      typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0 || order.qty !== qty || order.filled_qty !== qty ||
      typeof price !== 'number' || !Number.isFinite(price) || price <= 0 || order.avg_price !== price ||
      typeof fee !== 'number' || !Number.isFinite(fee) || fee < 0 || order.fees !== fee ||
      (entry.snapshot_id != null && !snapshotId) || at === null || expiresAt <= at || createdAt === null ||
      createdAt > at || timestamp(order.updated_at) !== at || timestamp(entry.opened_at) !== at) return null;

  const debits = await query('SELECT account, kind, amount, amount_units::text, ts::text FROM ledger_entries WHERE ref=$1 LIMIT 3', [orderId]);
  if (debits.length !== 2) return null;
  const principalUnits = exactDebit(debits.find(row => row.kind === 'BUY'), qty * price, at);
  const feeUnits = exactDebit(debits.find(row => row.kind === 'FEE'), fee, at);
  if (principalUnits === null || principalUnits <= 0 || feeUnits === null) return null;
  const costUnits = principalUnits + feeUnits;
  if (!Number.isSafeInteger(costUnits)) return null;

  // Locate candidates without casting untrusted audit text to SQL JSON. Malformed
  // data must fail the proof without aborting the surrounding transaction.
  const audit = await query(`SELECT a.ts::text, a.actor, a.detail, a.prev_hash, a.hash,
      prev.ts::text AS predecessor_at, prev.actor AS predecessor_actor, prev.action AS predecessor_action,
      prev.detail AS predecessor_detail, prev.prev_hash AS predecessor_previous_hash, prev.hash AS predecessor_hash,
      (SELECT prior.hash FROM audit_log prior WHERE prior.id<prev.id ORDER BY prior.id DESC LIMIT 1) AS prior_hash,
      (SELECT next.prev_hash FROM audit_log next WHERE next.id>a.id ORDER BY next.id LIMIT 1) AS successor_prev_hash,
      EXISTS(SELECT 1 FROM audit_log next WHERE next.id>a.id) AS has_successor
    FROM audit_log a
    LEFT JOIN LATERAL (SELECT id, ts, actor, action, detail, prev_hash, hash FROM audit_log
      WHERE id<a.id ORDER BY id DESC LIMIT 1) prev ON true
    WHERE a.action=$1 AND (strpos(a.detail,$2)>0 OR strpos(a.detail,$3)>0)
    ORDER BY a.id LIMIT 2`, [PAPER_FILL_TOPIC, JSON.stringify(fillId), JSON.stringify(orderId)]);
  if (audit.length !== 1) return null;
  const row = audit[0], auditAt = timestamp(row.ts), previousHash = row.prev_hash;
  if (auditAt === null || row.actor !== 'oms' || typeof row.detail !== 'string' || typeof row.has_successor !== 'boolean' ||
      !chainHash(previousHash) || previousHash !== row.predecessor_hash || (row.has_successor && row.successor_prev_hash !== row.hash) ||
      (report.decision === 'APPROVED_FOR_USER_CONFIRMATION' && !matchesOwnerApproval(row, orderId, auditAt))) return null;
  let sessionEvidence: unknown;
  try {
    const raw: unknown = JSON.parse(row.detail);
    const seal = auditRecord(previousHash, auditAt, 'oms', PAPER_FILL_TOPIC, raw);
    if (seal.hash !== row.hash || seal.detail !== row.detail) return null;
    const result = validateEvent(raw);
    if (!result.ok) return null;
    const { event } = result, payload = event.payload;
    if (event.eventType !== PAPER_FILL_TOPIC || event.eventId !== fillId || event.causationId !== orderId ||
        event.correlationId !== positionId || event.instrumentId !== report.instrumentId || event.strategyVersion !== report.strategy.version ||
        event.policyVersion !== expectedPolicyVersion || event.snapshotId !== snapshotId || event.expiresAt !== new Date(expiresAt).toISOString() ||
        event.accountId !== PAPER_ACCOUNT || event.environment !== 'PAPER' || event.dataStatus !== 'VERIFIED' ||
        event.occurredAt === null || Date.parse(event.occurredAt) !== at ||
        payload.orderId !== orderId || payload.positionId !== positionId || payload.decisionId !== report.id ||
        payload.strategy !== report.strategy.id || payload.side !== 'BUY' || payload.closed !== false ||
        payload.qty !== qty || payload.price !== price || payload.fee !== fee || payload.netPnlAfterFill !== -fee) return null;
    sessionEvidence = payload.sessionEvidence;
  } catch { return null; }
  if (!await matchesSessionEvidence(query, sessionEvidence, report, expectedPolicyVersion, createdAt, at)) return null;
  return { ok: true, orderId, positionId, costUnits };
}
