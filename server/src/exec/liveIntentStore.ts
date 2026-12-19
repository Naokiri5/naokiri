import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { all, get, run, tx, J } from '../db/db.js';
import type { ExecutionIntent } from './demoLiveParity.js';

type LiveIntentStatus =
  | 'RESERVED'
  | 'SUBMITTING'
  | 'UNKNOWN'
  | 'ACKNOWLEDGED'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'REJECTED'
  | 'CANCELED'
  | 'EXPIRED'
  | 'EXPIRED_IN_MATCH';

type LiveVenueState = Extract<
  LiveIntentStatus,
  'ACKNOWLEDGED' | 'PARTIALLY_FILLED' | 'FILLED' | 'REJECTED' | 'CANCELED' | 'EXPIRED' | 'EXPIRED_IN_MATCH'
>;

interface LiveIntentRow {
  id: string;
  environment: 'LIVE';
  venue: 'binance';
  account_id: string;
  idempotency_key: string;
  client_order_id: string;
  instrument: string;
  intent_json: string;
  status: LiveIntentStatus;
  venue_order_id: string | null;
  reason_code: string | null;
  created_at: number;
  updated_at: number;
}

export interface LiveIntentReservation {
  id: string;
  environment: 'LIVE';
  venue: 'binance';
  accountId: string;
  idempotencyKey: string;
  clientOrderId: string;
  instrument: string;
  intent: ExecutionIntent;
  status: LiveIntentStatus;
  venueOrderId: string | null;
  reasonCode: string | null;
  createdAt: number;
  updatedAt: number;
}

function assertText(value: string, name: string, maxLength: number) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new Error(`INVALID_LIVE_INTENT_${name.toUpperCase()}`);
  }
}

function safeIntent(intent: ExecutionIntent): ExecutionIntent {
  if (intent.environment !== 'LIVE' || intent.decision !== 'APPROVED_FOR_BOUNDED_EXECUTION' || intent.side !== 'BUY') {
    throw new Error('INVALID_LIVE_INTENT_SCOPE');
  }
  const identity = [
    ['account_id', intent.accountId], ['decision_id', intent.decisionId],
    ['candidate_id', intent.candidateId], ['trace_id', intent.traceId],
    ['instrument_id', intent.instrumentId], ['strategy_id', intent.strategyId],
    ['strategy_version', intent.strategyVersion], ['snapshot_id', intent.snapshotId],
  ] as const;
  for (const [name, value] of identity) assertText(value, name, 200);
  if (!Number.isFinite(intent.entryReference) || intent.entryReference <= 0 ||
      !Number.isFinite(intent.stopPrice) || intent.stopPrice <= 0 ||
      !Number.isFinite(intent.consensusExpiresAt) || !Number.isFinite(intent.snapshotTakenAt) ||
      !Number.isFinite(intent.maxSnapshotAgeMs) || intent.maxSnapshotAgeMs <= 0) {
    throw new Error('INVALID_LIVE_INTENT_NUMERIC_FIELDS');
  }
  return {
    environment: 'LIVE',
    accountId: intent.accountId,
    decisionId: intent.decisionId,
    candidateId: intent.candidateId,
    traceId: intent.traceId,
    instrumentId: intent.instrumentId,
    strategyId: intent.strategyId,
    strategyVersion: intent.strategyVersion,
    decision: 'APPROVED_FOR_BOUNDED_EXECUTION',
    side: 'BUY',
    entryReference: intent.entryReference,
    stopPrice: intent.stopPrice,
    consensusExpiresAt: intent.consensusExpiresAt,
    snapshotId: intent.snapshotId,
    snapshotTakenAt: intent.snapshotTakenAt,
    maxSnapshotAgeMs: intent.maxSnapshotAgeMs,
  };
}

function fromRow(row: LiveIntentRow): LiveIntentReservation {
  return {
    id: row.id,
    environment: row.environment,
    venue: row.venue,
    accountId: row.account_id,
    idempotencyKey: row.idempotency_key,
    clientOrderId: row.client_order_id,
    instrument: row.instrument,
    intent: JSON.parse(row.intent_json) as ExecutionIntent,
    status: row.status,
    venueOrderId: row.venue_order_id,
    reasonCode: row.reason_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readIntent(id: string, accountId: string): LiveIntentRow {
  assertText(id, 'id', 200);
  assertText(accountId, 'account_id', 200);
  const row = get<LiveIntentRow>(
    'SELECT * FROM live_order_intents WHERE id=? AND environment=? AND venue=? AND account_id=?',
    id, 'LIVE', 'binance', accountId,
  );
  if (!row) throw new Error('LIVE_INTENT_NOT_FOUND');
  return row;
}

/** Atomically persist an account-scoped LIVE intent before any external order side effect. */
export function reserveBinanceLiveIntent(input: {
  accountId: string;
  idempotencyKey: string;
  intent: ExecutionIntent;
  now: number;
}): { created: boolean; reservation: LiveIntentReservation } {
  assertText(input.accountId, 'account_id', 200);
  assertText(input.idempotencyKey, 'idempotency_key', 2_000);
  if (!Number.isSafeInteger(input.now) || input.now < 0) throw new Error('INVALID_LIVE_INTENT_CLOCK');
  const intent = safeIntent(input.intent);
  if (intent.accountId !== input.accountId) throw new Error('LIVE_INTENT_ACCOUNT_MISMATCH');
  const intentJson = J(intent);

  return tx(() => {
    const id = randomUUID();
    const clientOrderId = `mia_${id.replaceAll('-', '')}`;
    const inserted = run(
      `INSERT OR IGNORE INTO live_order_intents
       (id,environment,venue,account_id,idempotency_key,client_order_id,instrument,intent_json,status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      id, 'LIVE', 'binance', input.accountId, input.idempotencyKey, clientOrderId,
      intent.instrumentId, intentJson, 'RESERVED', input.now, input.now,
    );
    const row = get<LiveIntentRow>(
      'SELECT * FROM live_order_intents WHERE environment=? AND venue=? AND account_id=? AND idempotency_key=?',
      'LIVE', 'binance', input.accountId, input.idempotencyKey,
    );
    if (!row) throw new Error('LIVE_INTENT_RESERVATION_FAILED');
    if (row.intent_json !== intentJson) throw new Error('LIVE_INTENT_IDEMPOTENCY_CONFLICT');
    return { created: Number(inserted.changes) === 1, reservation: fromRow(row) };
  });
}

/** Submission can begin once only; UNKNOWN reservations are never resubmitted by this store. */
export function markBinanceLiveIntentSubmitting(id: string, accountId: string, now: number) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('INVALID_LIVE_INTENT_CLOCK');
  return tx(() => {
    const row = readIntent(id, accountId);
    if (row.status !== 'RESERVED') throw new Error('LIVE_INTENT_NOT_SUBMITTABLE');
    const result = run(
      "UPDATE live_order_intents SET status='SUBMITTING',updated_at=? WHERE id=? AND account_id=? AND status='RESERVED'",
      now, id, accountId,
    );
    if (Number(result.changes) !== 1) throw new Error('LIVE_INTENT_STATE_CHANGED');
  });
}

export function markBinanceLiveIntentUnknown(id: string, accountId: string, reasonCode: string, now: number) {
  assertText(reasonCode, 'reason_code', 120);
  if (!/^[A-Z0-9_.:-]+$/.test(reasonCode)) throw new Error('INVALID_LIVE_INTENT_REASON_CODE');
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('INVALID_LIVE_INTENT_CLOCK');
  return tx(() => {
    const row = readIntent(id, accountId);
    if (row.status !== 'RESERVED' && row.status !== 'SUBMITTING') {
      throw new Error('LIVE_INTENT_CANNOT_BE_MARKED_UNKNOWN');
    }
    const result = run(
      `UPDATE live_order_intents SET status='UNKNOWN',reason_code=?,updated_at=?
       WHERE id=? AND account_id=? AND status IN ('RESERVED','SUBMITTING')`,
      reasonCode, now, id, accountId,
    );
    if (Number(result.changes) !== 1) throw new Error('LIVE_INTENT_STATE_CHANGED');
  });
}

/** Reconciliation may advance an uncertain intent, but terminal states cannot be rewritten. */
export function recordBinanceLiveVenueState(
  id: string,
  accountId: string,
  state: LiveVenueState,
  venueOrderId: string | null,
  now: number,
) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('INVALID_LIVE_INTENT_CLOCK');
  if (state !== 'REJECTED' && (!venueOrderId || !venueOrderId.trim() || venueOrderId.length > 200)) {
    throw new Error('LIVE_VENUE_ORDER_ID_REQUIRED');
  }
  return tx(() => {
    const row = readIntent(id, accountId);
    const terminal: readonly LiveVenueState[] = ['FILLED', 'REJECTED', 'CANCELED', 'EXPIRED', 'EXPIRED_IN_MATCH'];
    if (terminal.includes(state) && row.status === state) {
      if (row.venue_order_id !== venueOrderId) throw new Error('LIVE_VENUE_ORDER_ID_MISMATCH');
      return;
    }
    if (row.venue_order_id && venueOrderId && row.venue_order_id !== venueOrderId) {
      throw new Error('LIVE_VENUE_ORDER_ID_MISMATCH');
    }
    const allowedFrom: Record<LiveVenueState, readonly LiveIntentStatus[]> = {
      ACKNOWLEDGED: ['SUBMITTING', 'UNKNOWN'],
      PARTIALLY_FILLED: ['SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED'],
      FILLED: ['SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED'],
      REJECTED: ['SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED'],
      CANCELED: ['SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED'],
      EXPIRED: ['SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED'],
      EXPIRED_IN_MATCH: ['SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED'],
    };
    if (!allowedFrom[state].includes(row.status)) throw new Error('LIVE_INTENT_INVALID_RECONCILIATION_TRANSITION');
    const result = run(
      'UPDATE live_order_intents SET status=?,venue_order_id=COALESCE(?,venue_order_id),reason_code=NULL,updated_at=? WHERE id=? AND account_id=?',
      state, venueOrderId, now, id, accountId,
    );
    if (Number(result.changes) !== 1) throw new Error('LIVE_INTENT_STATE_CHANGED');
  });
}

/** One local snapshot for a trusted account. Never open a DB or decode intent payloads here. */
export function countBinanceIntentStates(db: DatabaseSync, accountId: string) {
  assertText(accountId, 'account_id', 200);
  return db.prepare(`SELECT status, COUNT(*) AS n FROM live_order_intents
    WHERE environment='LIVE' AND venue='binance' AND account_id=?
    GROUP BY status`).all(accountId);
}

/** Includes every nonterminal reservation so startup recovery can inspect it without resubmitting. */
export function listBinanceLiveIntentsForRecovery(accountId: string): LiveIntentReservation[] {
  assertText(accountId, 'account_id', 200);
  return getRows(accountId).map(fromRow);
}

function getRows(accountId: string): LiveIntentRow[] {
  return all<LiveIntentRow>(
    `SELECT * FROM live_order_intents
     WHERE environment='LIVE' AND venue='binance' AND account_id=?
      AND status NOT IN ('FILLED','REJECTED','CANCELED','EXPIRED','EXPIRED_IN_MATCH')
     ORDER BY created_at,id`,
    accountId,
  );
}
