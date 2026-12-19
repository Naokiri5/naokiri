import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as liveIntentStore from '../src/exec/liveIntentStore.js';
import { freshDb } from './helpers.js';
import { newCaseDir, removeCaseDirs, withDb } from './crash/harness.js';
import {
  listBinanceLiveIntentsForRecovery,
  markBinanceLiveIntentSubmitting,
  markBinanceLiveIntentUnknown,
  recordBinanceLiveVenueState,
  reserveBinanceLiveIntent,
} from '../src/exec/liveIntentStore.js';
import type { ExecutionIntent } from '../src/exec/demoLiveParity.js';
import { closeDb, getDb } from '../src/db/db.js';
import { inspectBinanceRecovery } from '../src/exec/oms.js';
import { migrate, SCHEMA_VERSION } from '../src/db/migrations.js';

const NOW = 1_800_000_000_000;
const RECOVERY_FLAGS = { canSubmit: false, financialReconciliationVerified: false } as const;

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

  it.each([
    ['RESERVED', 'reserved'], ['SUBMITTING', 'uncertain'], ['UNKNOWN', 'uncertain'],
    ['ACKNOWLEDGED', 'open'], ['PARTIALLY_FILLED', 'open'],
    ['FILLED', 'terminalUnverified'], ['REJECTED', 'terminalUnverified'],
    ['CANCELED', 'terminalUnverified'], ['EXPIRED', 'terminalUnverified'],
    ['EXPIRED_IN_MATCH', 'terminalUnverified'],
  ] as const)('inspects %s twice without writes or cross-account leakage', (status, bucket) => {
    const db = getDb();
    const accountId = 'account-a';
    const { reservation } = reserveBinanceLiveIntent({
      accountId, idempotencyKey: 'entry-1', intent: intent(accountId), now: NOW,
    });
    if (status !== 'RESERVED') {
      markBinanceLiveIntentSubmitting(reservation.id, accountId, NOW + 1);
      if (status === 'UNKNOWN') markBinanceLiveIntentUnknown(reservation.id, accountId, 'TIMEOUT', NOW + 2);
      else if (status !== 'SUBMITTING') recordBinanceLiveVenueState(reservation.id, accountId, status, 'venue-1', NOW + 2);
    }
    const changes = db.prepare('SELECT total_changes() AS n');
    const before = changes.get();
    const counts = { reserved: 0, uncertain: 0, open: 0, terminalUnverified: 0 };
    expect(inspectBinanceRecovery({ db, accountId: 'account-b' })).toEqual({
      status: 'EMPTY', ...RECOVERY_FLAGS, ...counts,
    });
    const expected = { status: 'REVIEW_REQUIRED', ...RECOVERY_FLAGS, ...counts, [bucket]: 1 };
    expect(inspectBinanceRecovery({ db, accountId })).toEqual(expected);
    expect(inspectBinanceRecovery({ db, accountId })).toEqual(expected);
    expect(changes.get()).toEqual(before);
  });

  it('distinguishes missing scope and database failure from an empty account', () => {
    const unavailable = { status: 'UNAVAILABLE', ...RECOVERY_FLAGS };
    expect(inspectBinanceRecovery(null)).toEqual(unavailable);
    for (const accountId of ['paper-bot', '   ']) {
      expect(inspectBinanceRecovery({ db: getDb(), accountId })).toEqual(unavailable);
    }
    const db = new DatabaseSync(':memory:');
    db.close();
    expect(inspectBinanceRecovery({ db, accountId: 'account-a' })).toEqual(unavailable);
  });

  it('rejects an unknown journal status without exposing partial counts', () => {
    const spy = vi.spyOn(liveIntentStore, 'countBinanceIntentStates');
    try {
      spy.mockReturnValue([
        { status: 'RESERVED', n: 2 },
        { status: 'UNRECOGNIZED_STATE', n: 1 },
      ]);

      const result = inspectBinanceRecovery({
        db: getDb(),
        accountId: 'account-a',
      });

      expect(result).toEqual({
        status: 'UNAVAILABLE',
        ...RECOVERY_FLAGS,
      });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
    ['NaN', Number.NaN],
    ['numeric string', '1'],
    ['null', null],
    ['bigint', 1n],
  ] as const)('rejects a %s aggregate count without exposing partial counts', (_, n) => {
    const spy = vi.spyOn(liveIntentStore, 'countBinanceIntentStates');
    try {
      spy.mockReturnValue([
        { status: 'ACKNOWLEDGED', n: 2 },
        { status: 'RESERVED', n },
      ]);

      const result = inspectBinanceRecovery({
        db: getDb(),
        accountId: 'account-a',
      });

      expect(result).toEqual({
        status: 'UNAVAILABLE',
        ...RECOVERY_FLAGS,
      });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects aggregate overflow when individually valid counts share a bucket', () => {
    const spy = vi.spyOn(liveIntentStore, 'countBinanceIntentStates');
    try {
      spy.mockReturnValue([
        { status: 'SUBMITTING', n: Number.MAX_SAFE_INTEGER },
        { status: 'UNKNOWN', n: 1 },
      ]);

      const result = inspectBinanceRecovery({
        db: getDb(),
        accountId: 'account-a',
      });

      expect(result).toEqual({
        status: 'UNAVAILABLE',
        ...RECOVERY_FLAGS,
      });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
  it('keeps both uncertain submissions and their identities after reopening the database', () => {
    const { db: file } = newCaseDir();
    const accountId = 'account-a';
    try {
      const before = withDb(file, () => {
        for (const idempotencyKey of ['sending', 'lost']) {
          const { reservation } = reserveBinanceLiveIntent({
            accountId, idempotencyKey, intent: intent(accountId), now: NOW,
          });
          markBinanceLiveIntentSubmitting(reservation.id, accountId, NOW + 1);
          if (idempotencyKey === 'lost') markBinanceLiveIntentUnknown(reservation.id, accountId, 'TIMEOUT', NOW + 2);
        }
        return listBinanceLiveIntentsForRecovery(accountId);
      });
      withDb(file, () => {
        expect(inspectBinanceRecovery({ db: getDb(), accountId })).toEqual({
          status: 'REVIEW_REQUIRED', ...RECOVERY_FLAGS, reserved: 0, uncertain: 2, open: 0, terminalUnverified: 0,
        });
        expect(listBinanceLiveIntentsForRecovery(accountId)).toEqual(before);
      });
    } finally {
      removeCaseDirs();
    }
  });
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
