import { z } from 'zod';
import { config } from '../config.js';
import { auditRecord } from '../core/auditRecord.js';
import { all, get } from '../db/db.js';
import { decisionEvidenceHash } from '../decision/commitment.js';
import type { DecisionReport } from '../decision/engine.js';
import { PAPER_FILL_TOPIC } from '../exec/fillEvents.js';
import { VENUE } from '../exec/paperOrders.js';
import { validateEvent, type FabricEvent } from '../fabric/contracts.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { checkedUnits, toUnits } from '../portfolio/money.js';
import { provider, providerCircuitState } from '../providers/http.js';
import { laneCheckpoint } from './laneCheckpoint.js';
import { sameGeneration } from './laneCheckpointContract.js';
import type { Lease } from './leaseContract.js';
import { staleAfter } from './readiness.js';
import type { DurableBrainosSession } from './sessionContract.js';

const MAX_AUDIT_ROWS = 256;
const MAX_RECEIPTS = 12;
const MAX_EVENT_BYTES = 16_384;
const MAX_DECISION_BYTES = 262_144;
const ID = z.string().min(1).max(128).regex(/^[A-Za-z0-9:_.-]+$/);
const time = (value: unknown, at: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= at;

export interface PaperSessionReceipt {
  id: string; at: number; side: 'BUY' | 'SELL'; orderId: string; positionId: string;
  decisionId: string | null; instrumentId: string; qty: number; price: number; fee: number; closed: boolean;
}
export interface PaperSessionOperations {
  schemaVersion: 'mia.paper-session.operations.v1'; observedAt: number;
  source: {
    scope: 'THIS_PROCESS_HTTP'; providerId: 'binance';
    status: 'OBSERVED' | 'STALE' | 'FAILED' | 'UNAVAILABLE' | 'DISABLED';
    lastResponseAt: number | null; expiresAt: number | null; reason: string;
  };
  scanner: {
    scope: 'CURRENT_ENGINE_GENERATION';
    status: 'COMPLETED' | 'RUNNING' | 'FAILED' | 'STALE' | 'UNVERIFIED' | 'UNAVAILABLE';
    attempt: number | null; startedAt: number | null; completedAt: number | null;
    expiresAt: number | null; reason: string;
  };
  latestDecision: {
    scope: 'RECENT_RECORDED_DECISION'; status: 'RECORDED' | 'UNAVAILABLE' | 'UNVERIFIED'; reason: string;
    record: null | { id: string; instrumentId: string; at: number; decision: string; reason: string;
      origin: 'AUTOMATIC' | 'MANUAL' | 'UNSPECIFIED' };
  };
  execution: {
    scope: 'CURRENT_AUTHORIZATION'; status: 'RECORDED' | 'NO_MATCHING_RECORD' | 'UNAVAILABLE' | 'UNVERIFIED';
    reason: string;
    window: { afterAuditId: number; throughAuditId: number; maxRows: number; inspectedRows: number;
      recordLimit: number; truncated: boolean };
    records: PaperSessionReceipt[];
  };
}

function sourceObservation(at: number): PaperSessionOperations['source'] {
  const p = provider('binance');
  const base = { scope: 'THIS_PROCESS_HTTP', providerId: 'binance', lastResponseAt: null, expiresAt: null } as const;
  if (config.offline || p?.status === 'DISABLED')
    return { ...base, status: 'DISABLED', reason: 'HTTP market polling is disabled on this process.' };
  if (!p || p.status === 'PENDING_CREDENTIALS' || !time(p.lastOkAt, at))
    return { ...base, status: 'UNAVAILABLE', reason: 'This process has no valid recorded Binance transport response.' };
  // The provider clock includes a reachable resource-level 404. It must not be called a successful data request.
  const lastResponseAt = p.lastOkAt;
  const expiresAt = lastResponseAt + staleAfter().tickerMs + 1;
  const observed = { ...base, lastResponseAt, expiresAt };
  if (p.lastErrorAt !== null && !time(p.lastErrorAt, at))
    return { ...base, status: 'UNAVAILABLE', reason: 'The provider observation has an invalid clock.' };
  if (providerCircuitState('binance') !== 'CLOSED' || p.status === 'DOWN' || p.status === 'DEGRADED' ||
      (p.lastErrorAt !== null && p.lastErrorAt > lastResponseAt))
    return { ...observed, status: 'FAILED', reason: 'Binance HTTP transport reports a failure or recovery probe.' };
  if (at >= expiresAt)
    return { ...observed, status: 'STALE', reason: 'The latest recorded Binance transport response is older than the ticker observation window.' };
  if (p.status !== 'LIVE' || !Number.isSafeInteger(p.okCount) || p.okCount < 1)
    return { ...base, status: 'UNAVAILABLE', reason: 'The Binance provider has no current transport observation.' };
  return { ...observed, status: 'OBSERVED', reason: 'A transport response was recorded on this process; it may include a resource-level miss. Market quality and executable depth are checked separately.' };
}

function scanObservation(lease: Lease | null, at: number): PaperSessionOperations['scanner'] {
  const base = { scope: 'CURRENT_ENGINE_GENERATION', attempt: null, startedAt: null,
    completedAt: null, expiresAt: null } as const;
  if (!lease || config.offline)
    return { ...base, status: 'UNAVAILABLE', reason: 'A current online engine generation is unavailable.' };
  const checkpoint = laneCheckpoint('scan');
  if (!checkpoint || !sameGeneration(checkpoint, lease) || !Number.isSafeInteger(checkpoint.attempt) || checkpoint.attempt < 1 ||
      !['RUNNING', 'COMPLETED', 'FAILED'].includes(checkpoint.state) ||
      !time(checkpoint.started_at, at) || checkpoint.started_at < lease.acquired_at ||
      (checkpoint.state !== 'RUNNING' && (!time(checkpoint.finished_at, at) || checkpoint.finished_at < checkpoint.started_at)) ||
      (checkpoint.state === 'RUNNING' && checkpoint.finished_at !== null))
    return { ...base, status: 'UNVERIFIED', reason: 'No valid scanner attempt is recorded for the current engine generation.' };
  const expiresAt = Math.min(lease.expires_at + 1, checkpoint.started_at + staleAfter().scanMs + 1);
  const observed = { ...base, attempt: checkpoint.attempt, startedAt: checkpoint.started_at, expiresAt,
    completedAt: checkpoint.state === 'COMPLETED' ? checkpoint.finished_at : null };
  if (checkpoint.state === 'FAILED')
    return { ...observed, status: 'FAILED', reason: 'The current engine recorded a failed scanner attempt.' };
  if (at >= expiresAt)
    return { ...observed, status: 'STALE', reason: 'The scanner attempt is older than its current operating window.' };
  if (checkpoint.state === 'RUNNING')
    return { ...observed, status: 'RUNNING', reason: 'The current engine has started a scanner attempt; completion is not yet recorded.' };
  if (checkpoint.state !== 'COMPLETED')
    return { ...base, status: 'UNVERIFIED', reason: 'The recorded scanner state is unknown.' };
  return { ...observed, status: 'COMPLETED', reason: 'The current engine completed a scan. Completion does not imply that a trade qualified.' };
}

const DecisionProjection = z.object({
  id: ID, candidateId: ID, instrumentId: ID, createdAt: z.string().max(40), reason: z.string().max(16_384),
  decision: z.enum(['APPROVED_FOR_MONITORING', 'WAIT_FOR_CONFIRMATION', 'PAPER_TRADE', 'APPROVED_FOR_USER_CONFIRMATION',
    'APPROVED_FOR_BOUNDED_EXECUTION', 'REJECTED', 'INSUFFICIENT_DATA']),
  strategy: z.object({ id: ID, version: z.string().min(1).max(40) }),
  consensus: z.object({ id: ID }), evidenceHash: z.string().regex(/^[0-9a-f]{64}$/),
  source: z.literal('MANUAL').optional(),
  scanCheckpoint: z.object({ version: z.literal(1), key: z.string().min(1).max(512),
    settlementCursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), waitEligible: z.boolean() }).optional(),
});

function decisionObservation(at: number): PaperSessionOperations['latestDecision'] {
  const base = { scope: 'RECENT_RECORDED_DECISION', record: null } as const;
  // The created_at index bounds the lookup. Never fall back to an older valid decision when the latest is corrupt.
  const row = get<{ id: string; candidate_id: string; instrument: string; strategy: string; decision: string;
    consensus_id: string | null; created_at: number; report: string | null }>(`SELECT id,candidate_id,instrument,strategy,
      decision,consensus_id,created_at,CASE WHEN length(CAST(report AS BLOB))<=? THEN report END AS report
    FROM decisions ORDER BY created_at DESC LIMIT 1`, MAX_DECISION_BYTES);
  if (!row) return { ...base, status: 'UNAVAILABLE', reason: 'No committed decision is recorded.' };
  const unverified = { ...base, status: 'UNVERIFIED', reason: 'The latest decision cannot be matched to its original recorded content.' } as const;
  if (!row.report || !time(row.created_at, at)) return unverified;
  try {
    const raw: unknown = JSON.parse(row.report);
    const parsed = DecisionProjection.safeParse(raw);
    if (!parsed.success) return unverified;
    const r = parsed.data;
    const recordedAt = Date.parse(r.createdAt);
    if (!time(recordedAt, row.created_at) || r.id !== row.id || r.candidateId !== row.candidate_id ||
        r.instrumentId !== row.instrument || r.strategy.id !== row.strategy || r.decision !== row.decision ||
        r.consensus.id !== row.consensus_id || r.evidenceHash !== decisionEvidenceHash(raw as DecisionReport)) return unverified;
    return { scope: base.scope, status: 'RECORDED', reason: 'Latest stored decision across the owner pipeline; it is not attributed to this session.',
      record: { id: row.id, instrumentId: row.instrument, at: row.created_at, decision: r.decision,
        reason: r.reason.trim().slice(0, 500) || 'No explanation was recorded with this decision.',
        origin: r.source === 'MANUAL' ? 'MANUAL' : r.scanCheckpoint ? 'AUTOMATIC' : 'UNSPECIFIED' } };
  } catch { return unverified; }
}

const FillPayload = z.object({ orderId: ID, positionId: ID, decisionId: ID.nullable(), side: z.enum(['BUY', 'SELL']),
  qty: z.number().finite().positive(), price: z.number().finite().positive(), fee: z.number().finite().nonnegative(),
  closed: z.boolean(), sessionEvidence: z.object({ sessionId: ID, sessionVersion: z.number().int().positive(),
    fencingEpoch: z.number().int().positive() }).strict().optional() });
type AuditRow = { id: number; ts: number; actor: string; action: string; detail: string | null; prev_hash: string | null; hash: string };
type ValidReceipt = { event: FabricEvent; record: PaperSessionReceipt; session: z.infer<typeof FillPayload>['sessionEvidence'] };

function decodedReceipt(row: AuditRow, at: number): { event: FabricEvent; payload: z.infer<typeof FillPayload> } | null {
  if (!row.detail || row.actor !== 'oms' || !time(row.ts, at)) return null;
  try {
    const raw: unknown = JSON.parse(row.detail);
    const reconstructed = auditRecord(row.prev_hash, row.ts, row.actor, row.action, raw);
    if (reconstructed.hash !== row.hash || reconstructed.detail !== row.detail) return null;
    const parsed = validateEvent(raw);
    if (!parsed.ok) return null;
    const e = parsed.event;
    const payload = FillPayload.safeParse(e.payload);
    if (!payload.success || e.eventType !== PAPER_FILL_TOPIC || e.accountId !== PAPER_ACCOUNT || e.environment !== 'PAPER' ||
        e.dataStatus !== 'VERIFIED' || !e.occurredAt || !time(Date.parse(e.occurredAt), at) ||
        !time(Date.parse(e.receivedAt), at) || !time(Date.parse(e.recordedAt), row.ts) ||
        Date.parse(e.occurredAt) > Date.parse(e.receivedAt) || e.correlationId !== payload.data.positionId ||
        e.causationId !== payload.data.orderId || !e.instrumentId) return null;
    return { event: e, payload: payload.data };
  } catch { return null; }
}

/** Local receipt consistency only. This neither certifies the full audit chain nor recomputes trade PnL. */
function canonicalReceipt(e: FabricEvent, p: z.infer<typeof FillPayload>, at: number): ValidReceipt | null {
  const fill = get<{ qty: number; price: number; fee: number; ts: number; order_id: string; orderAccount: string;
    venue: string; side: string; purpose: string; status: string; instrument: string; position_id: string;
    decision_id: string | null; filled_qty: number; avg_price: number; fees: number; positionAccount: string;
    positionInstrument: string; positionDecision: string | null; opened_at: number; closed_at: number | null; positionStatus: string }>(`
    SELECT f.qty,f.price,f.fee,f.ts,f.order_id,o.account AS orderAccount,o.venue,o.side,o.purpose,o.status,o.instrument,
      o.position_id,o.decision_id,o.filled_qty,o.avg_price,o.fees,p.account AS positionAccount,
      p.instrument AS positionInstrument,p.decision_id AS positionDecision,p.opened_at,p.closed_at,p.status AS positionStatus
    FROM fills f JOIN orders o ON o.id=f.order_id JOIN positions p ON p.id=o.position_id WHERE f.id=?`, e.eventId);
  if (!fill || fill.orderAccount !== PAPER_ACCOUNT || fill.positionAccount !== PAPER_ACCOUNT || fill.venue !== VENUE ||
      fill.status !== 'FILLED' || fill.order_id !== p.orderId || fill.position_id !== p.positionId ||
      fill.instrument !== e.instrumentId || fill.positionInstrument !== e.instrumentId || fill.side !== p.side ||
      // Exit orders deliberately omit decision_id; their canonical position retains the original entry decision.
      (p.side === 'BUY' ? fill.decision_id !== p.decisionId : fill.decision_id !== null && fill.decision_id !== p.decisionId) ||
      fill.positionDecision !== p.decisionId ||
      fill.qty !== p.qty || fill.price !== p.price || fill.fee !== p.fee || fill.filled_qty !== p.qty ||
      fill.avg_price !== p.price || fill.fees !== p.fee || !time(fill.ts, at) || fill.ts !== Date.parse(e.occurredAt!) ||
      !['OPEN', 'CLOSED'].includes(fill.positionStatus) ||
      (fill.positionStatus === 'CLOSED') !== (fill.closed_at !== null) ||
      !time(fill.opened_at, fill.ts) || (fill.closed_at !== null && (!time(fill.closed_at, at) || fill.closed_at < fill.ts)) ||
      (p.side === 'BUY' ? fill.purpose !== 'ENTRY' || fill.ts !== fill.opened_at || p.closed
        : !fill.purpose.startsWith('EXIT_') || p.sessionEvidence !== undefined ||
          (p.closed && (fill.positionStatus !== 'CLOSED' || fill.closed_at !== fill.ts)))) return null;
  if (p.decisionId !== null) {
    const decision = get<{ instrument: string; created_at: number }>('SELECT instrument,created_at FROM decisions WHERE id=?', p.decisionId);
    if (!decision || decision.instrument !== e.instrumentId || !time(decision.created_at, fill.opened_at)) return null;
  }
  // The existing ref/account index bounds this check. The selected fill above is read by primary key;
  // full-position reconciliation and historical duplicate-fill detection remain the canonical recovery view's job.
  const cash = all<{ kind: string; amount: number; amount_units: unknown; ts: number }>(
    'SELECT kind,amount,amount_units,ts FROM ledger_entries WHERE ref=? AND account=? LIMIT 3', p.orderId, PAPER_ACCOUNT);
  if (cash.length !== 2) return null;
  try {
    for (const [kind, amount] of [[p.side, p.qty * p.price * (p.side === 'BUY' ? -1 : 1)], ['FEE', -p.fee]] as const) {
      const rows = cash.filter(row => row.kind === kind);
      if (rows.length !== 1 || rows[0].ts !== fill.ts || checkedUnits(rows[0].amount_units) !== toUnits(amount) ||
          checkedUnits(rows[0].amount_units) !== toUnits(rows[0].amount)) return null;
    }
  } catch { return null; }
  return { event: e, session: p.sessionEvidence,
    record: { id: e.eventId, at: fill.ts, side: p.side, orderId: p.orderId, positionId: p.positionId,
      decisionId: p.decisionId, instrumentId: e.instrumentId!, qty: p.qty, price: p.price, fee: p.fee, closed: p.closed } };
}

function executionObservation(session: DurableBrainosSession | null, openedVersion: number | null,
  at: number): PaperSessionOperations['execution'] {
  const base = { scope: 'CURRENT_AUTHORIZATION', records: [] as PaperSessionReceipt[], window: {
    afterAuditId: 0, throughAuditId: 0, maxRows: MAX_AUDIT_ROWS, inspectedRows: 0, recordLimit: MAX_RECEIPTS, truncated: false,
  } } as const;
  if (!session || openedVersion === null || !time(session.started_at, at))
    return { ...base, status: 'UNAVAILABLE', reason: 'The opening authorization is unavailable, so no fills can be attributed to this session.' };
  const through = get<{ id: number }>('SELECT id FROM audit_log ORDER BY id DESC LIMIT 1')?.id ?? 0;
  const after = Math.max(0, through - MAX_AUDIT_ROWS);
  // Primary-key range bounds work even when the audit tail contains no fills. Other event bodies are never loaded.
  const rows = all<AuditRow>(`SELECT id,ts,actor,action,prev_hash,hash,
      CASE WHEN action=? AND length(CAST(detail AS BLOB))<=? THEN detail END AS detail
    FROM audit_log WHERE id>? AND id<=? ORDER BY id DESC LIMIT ?`, PAPER_FILL_TOPIC, MAX_EVENT_BYTES, after, through, MAX_AUDIT_ROWS);
  const window = { ...base.window, afterAuditId: after, throughAuditId: through,
    inspectedRows: rows.length, truncated: after > 0 };
  const unavailable = (): PaperSessionOperations['execution'] => ({ ...base, window, status: 'UNVERIFIED',
    reason: 'Recent receipt evidence is inconsistent or incomplete. No session execution claim is made from this window.' });
  const byId = new Map<string, ValidReceipt>();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    // An internal predecessor mismatch invalidates the window. The oldest row's predecessor is outside this read.
    if (index + 1 < rows.length && row.prev_hash !== rows[index + 1].hash) return unavailable();
    if (row.action !== PAPER_FILL_TOPIC) continue;
    const parsed = decodedReceipt(row, at);
    if (!parsed || byId.has(parsed.event.eventId)) return unavailable();
    const receipt = canonicalReceipt(parsed.event, parsed.payload, at);
    if (!receipt) return unavailable();
    byId.set(receipt.record.id, receipt);
  }
  const bound = new Map<string, ValidReceipt>();
  for (const receipt of byId.values()) {
    if (receipt.record.side !== 'BUY') continue;
    const evidence = receipt.session;
    if (evidence?.sessionId !== session.session_id || evidence.sessionVersion !== openedVersion ||
        evidence.fencingEpoch !== session.fence_epoch) continue;
    if (receipt.record.at < session.started_at || (session.expires_at !== null && receipt.record.at >= session.expires_at) ||
        bound.has(receipt.record.positionId)) return unavailable();
    bound.set(receipt.record.positionId, receipt);
  }
  const matching: PaperSessionReceipt[] = [];
  for (const receipt of byId.values()) {
    const entry = bound.get(receipt.record.positionId);
    if (!entry) continue;
    if ((receipt.record.side === 'BUY' && receipt.record.id !== entry.record.id) ||
        receipt.record.at < entry.record.at || receipt.record.decisionId !== entry.record.decisionId ||
        receipt.record.instrumentId !== entry.record.instrumentId || receipt.event.traceId !== entry.event.traceId) return unavailable();
    matching.push(receipt.record);
  }
  matching.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  const records = matching.slice(0, MAX_RECEIPTS);
  return { scope: base.scope, records, window: { ...window, truncated: window.truncated || matching.length > MAX_RECEIPTS },
    status: records.length ? 'RECORDED' : 'NO_MATCHING_RECORD',
    reason: records.length
      ? 'Recent fills match this opening authorization and canonical fill, order and ledger records. Full trade outcome and whole-chain verification are separate.'
      : 'No matching fill receipt was found in the recent audit window. This is not a total trade count.' };
}

/** Called inside paperSpotSessionView's query-only snapshot. No provider request, mutation or execution authority. */
export function paperSessionOperations(lease: Lease | null, session: DurableBrainosSession | null,
  openedVersion: number | null, at: number): PaperSessionOperations | null {
  try {
    return { schemaVersion: 'mia.paper-session.operations.v1', observedAt: at, source: sourceObservation(at),
      scanner: scanObservation(lease, at), latestDecision: decisionObservation(at),
      execution: executionObservation(session, openedVersion, at) };
  } catch {
    // This optional panel must not hide a valid Close observation. Missing reads are never reported as an empty account.
    console.error('PAPER operating evidence could not be read; canonical session observation retained.');
    return null;
  }
}
