import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freshDb } from './helpers.js';
import {
  listBinanceLiveIntentsForRecovery,
  markBinanceLiveIntentSubmitting,
  markBinanceLiveIntentUnknown,
  recordBinanceLiveVenueState,
  reserveBinanceLiveIntent,
} from '../src/exec/liveIntentStore.js';
import type { ExecutionIntent } from '../src/exec/demoLiveParity.js';
import { closeDb } from '../src/db/db.js';
import { migrate, SCHEMA_VERSION } from '../src/db/migrations.js';

const NOW = 1_800_000_000_000;

function intent(accountId: string): ExecutionIntent {
  return {
    environment: 'LIVE',
    accountId,
    decisionId: 'decision-1',
    candidateId: 'candidate-1',
    traceId: 'trace-1',
    instrumentId: 'crypto:binance:BTCUSDT',
    strategyId: 'trend_pullback',
    strategyVersion: '1.0',
    decision: 'APPROVED_FOR_BOUNDED_EXECUTION',
    side: 'BUY',
    entryReference: 100,
    stopPrice: 97,
    consensusExpiresAt: NOW + 30_000,
    snapshotId: 'snapshot-1',
    snapshotTakenAt: NOW - 500,
    maxSnapshotAgeMs: 10_000,
  };
}

describe('durable Binance LIVE intent reservations', () => {
  beforeEach(() => freshDb());
  afterEach(() => closeDb());

  it('reserves one stable client ID per account and intent, while isolating accounts', () => {
    const first = reserveBinanceLiveIntent({
      accountId: 'account-a', idempotencyKey: 'entry-1', intent: intent('account-a'), now: NOW,
    });
    const duplicate = reserveBinanceLiveIntent({
      accountId: 'account-a', idempotencyKey: 'entry-1', intent: intent('account-a'), now: NOW + 1,
    });
    const otherAccount = reserveBinanceLiveIntent({
      accountId: 'account-b', idempotencyKey: 'entry-1', intent: intent('account-b'), now: NOW,
    });

    expect(first.created).toBe(true);
    expect(duplicate.created).toBe(false);
    expect(duplicate.reservation.clientOrderId).toBe(first.reservation.clientOrderId);
    expect(otherAccount.created).toBe(true);
    expect(otherAccount.reservation.clientOrderId).not.toBe(first.reservation.clientOrderId);
    expect(first.reservation.clientOrderId).toMatch(/^mia_[0-9a-f]{32}$/);
  });

  it('rejects reusing an account-scoped idempotency key for a different canonical intent', () => {
    reserveBinanceLiveIntent({
      accountId: 'account-a', idempotencyKey: 'entry-1', intent: intent('account-a'), now: NOW,
    });
    expect(() => reserveBinanceLiveIntent({
      accountId: 'account-a',
      idempotencyKey: 'entry-1',
      intent: { ...intent('account-a'), entryReference: 101 },
      now: NOW + 1,
    })).toThrow('LIVE_INTENT_IDEMPOTENCY_CONFLICT');
    expect(listBinanceLiveIntentsForRecovery('account-a')).toHaveLength(1);
  });

  it('persists uncertain submission for recovery and never resets it to submit-ready', () => {
    const { reservation } = reserveBinanceLiveIntent({
      accountId: 'account-a', idempotencyKey: 'entry-uncertain', intent: intent('account-a'), now: NOW,
    });
    markBinanceLiveIntentSubmitting(reservation.id, 'account-a', NOW + 1);
    markBinanceLiveIntentUnknown(reservation.id, 'account-a', 'SUBMISSION_TIMEOUT', NOW + 2);

    expect(listBinanceLiveIntentsForRecovery('account-a')).toMatchObject([
      { id: reservation.id, status: 'UNKNOWN', clientOrderId: reservation.clientOrderId },
    ]);
    expect(markBinanceLiveIntentSubmitting.bind(null, reservation.id, 'account-a', NOW + 3))
      .toThrow('LIVE_INTENT_NOT_SUBMITTABLE');
    expect(reserveBinanceLiveIntent({
      accountId: 'account-a', idempotencyKey: 'entry-uncertain', intent: intent('account-a'), now: NOW + 3,
    })).toMatchObject({ created: false, reservation: { status: 'UNKNOWN' } });

    recordBinanceLiveVenueState(reservation.id, 'account-a', 'FILLED', 'venue-order-1', NOW + 4);
    expect(listBinanceLiveIntentsForRecovery('account-a')).toEqual([]);
    expect(() => recordBinanceLiveVenueState(
      reservation.id, 'account-a', 'REJECTED', 'venue-order-1', NOW + 5,
    )).toThrow('LIVE_INTENT_INVALID_RECONCILIATION_TRANSITION');
    expect(listBinanceLiveIntentsForRecovery('account-b')).toEqual([]);
  });

  it.each([
    ['UNKNOWN', 'CANCELED'],
    ['SUBMITTING', 'EXPIRED'],
    ['UNKNOWN', 'EXPIRED_IN_MATCH'],
  ] as const)('reconciles %s intents to Binance terminal state %s', (priorState, terminalState) => {
    const { reservation } = reserveBinanceLiveIntent({
      accountId: 'account-a', idempotencyKey: `entry-${terminalState}`, intent: intent('account-a'), now: NOW,
    });
    if (priorState === 'SUBMITTING') markBinanceLiveIntentSubmitting(reservation.id, 'account-a', NOW + 1);
    if (priorState === 'UNKNOWN') {
      markBinanceLiveIntentSubmitting(reservation.id, 'account-a', NOW + 1);
      markBinanceLiveIntentUnknown(reservation.id, 'account-a', 'RESPONSE_LOST', NOW + 2);
    }

    recordBinanceLiveVenueState(reservation.id, 'account-a', terminalState, 'venue-order-1', NOW + 3);
    expect(listBinanceLiveIntentsForRecovery('account-a')).toEqual([]);
    expect(() => recordBinanceLiveVenueState(
      reservation.id, 'account-a', terminalState, 'venue-order-1', NOW + 4,
    )).not.toThrow();
    expect(() => recordBinanceLiveVenueState(
      reservation.id, 'account-a', terminalState, 'different-venue-id', NOW + 5,
    )).toThrow('LIVE_VENUE_ORDER_ID_MISMATCH');
    expect(() => recordBinanceLiveVenueState(
      reservation.id, 'account-a', terminalState === 'CANCELED' ? 'EXPIRED' : 'CANCELED',
      'venue-order-1', NOW + 6,
    )).toThrow('LIVE_INTENT_INVALID_RECONCILIATION_TRANSITION');
  });

  it('preserves paper order data when the additive reservation migration is applied', () => {
    const db = new DatabaseSync(':memory:');
    try {
      migrate(db, SCHEMA_VERSION - 1);
      db.prepare(`INSERT INTO orders
        (id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at)
        VALUES ('paper-1','paper-client-1','paper-bot','binance-paper','BTCUSDT','BUY','MARKET',1,'FILLED','ENTRY',1,1)`).run();
      migrate(db);
      expect((db.prepare('SELECT account,venue FROM orders WHERE id=?').get('paper-1') as {
        account: string; venue: string;
      })).toEqual({ account: 'paper-bot', venue: 'binance-paper' });
      expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get())
        .toEqual({ version: SCHEMA_VERSION });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='live_order_intents'").get()).toBeTruthy();
    } finally {
      db.close();
    }
  });
});
