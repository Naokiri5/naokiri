import { describe, expect, it } from 'vitest';
import { paperObservationRemainingMs, readPaperSessionSnapshot, type PaperSessionSnapshot } from './paperSessionSnapshot';

const observedAt = 1_800_000_000_000;
const snapshot: PaperSessionSnapshot = {
  environment: 'PAPER', marketScope: 'BINANCE_SPOT', observedAt,
  expiresAt: observedAt + 30_000, readinessExpiresAt: observedAt + 5_000,
  session: { id: 'paper-spot', state: 'RUNNING', startedAt: observedAt - 10_000, fenceEpoch: 4, openedVersion: 2, version: 2 },
  runtimeGeneration: { epoch: 4, acquiredAt: observedAt - 15_000, expiresAt: observedAt + 20_000 },
  entry: { status: 'SESSION_GATE_CLEAR', reason: 'Candidates can be evaluated.' },
  protection: { status: 'CURRENT', lastCompletedAt: observedAt - 2_000, expiresAt: observedAt + 8_000, reason: 'A protection pass completed.' },
  reconciliation: { status: 'RECONCILED', reason: 'PAPER account balances reconcile.' },
  lifecycle: [{ id: 'paper-spot:2', version: 2, at: observedAt - 10_000, kind: 'OWNER_OPEN_SPOT_PAPER_SESSION', fromState: 'CLOSED', toState: 'RUNNING' }],
};

describe('PAPER snapshot display', () => {
  it('accepts current evidence and does not infer a closed session from an unavailable scope', () => {
    expect(readPaperSessionSnapshot(snapshot, 'RUNNING')).toBe(snapshot);
    const unavailable = { ...snapshot, session: null, entry: { status: 'UNAVAILABLE', reason: 'The scope could not be verified.' }, lifecycle: [] };
    expect(readPaperSessionSnapshot(unavailable, 'UNAVAILABLE')).toBe(unavailable);
    expect(readPaperSessionSnapshot(snapshot, 'CLOSED')).toBeNull();
    expect(readPaperSessionSnapshot({ ...snapshot, environment: 'TESTNET' }, 'RUNNING')).toBeNull();
  });

  it('rejects prior authorization activity and inconsistent current-generation protection', () => {
    const previous = { ...snapshot.lifecycle[0], id: 'paper-spot:1', version: 1 };
    expect(readPaperSessionSnapshot({ ...snapshot, lifecycle: [previous] }, 'RUNNING')).toBeNull();
    const foreign = { ...snapshot.lifecycle[0], id: 'foreign-session:2' };
    expect(readPaperSessionSnapshot({ ...snapshot, lifecycle: [foreign] }, 'RUNNING')).toBeNull();
    const missingTransition = { ...snapshot.session, state: 'CLOSING_DRAINING_ENTRIES', version: 3 };
    expect(readPaperSessionSnapshot({ ...snapshot, session: missingTransition }, missingTransition.state)).toBeNull();
    expect(readPaperSessionSnapshot({ ...snapshot, protection: { ...snapshot.protection, lastCompletedAt: observedAt - 18_000 } }, 'RUNNING')).toBeNull();
    expect(readPaperSessionSnapshot({ ...snapshot, readinessExpiresAt: Infinity }, 'RUNNING')).toBeNull();
  });

  it('expires each observation at its exclusive deadline measured from request start', () => {
    const requestStarted = 1500;
    expect(paperObservationRemainingMs(observedAt, snapshot.readinessExpiresAt!, requestStarted, 6499)).toBe(1);
    expect(paperObservationRemainingMs(observedAt, snapshot.readinessExpiresAt!, requestStarted, 6500)).toBe(0);
    expect(paperObservationRemainingMs(observedAt, snapshot.protection.expiresAt!, requestStarted, 6500)).toBe(3000);
    expect(paperObservationRemainingMs(observedAt, snapshot.expiresAt, requestStarted, 9500)).toBe(22_000);
    expect(paperObservationRemainingMs(observedAt, snapshot.expiresAt, null, 9500)).toBe(0);
    expect(paperObservationRemainingMs(observedAt, snapshot.expiresAt, requestStarted, 1400)).toBe(0);
  });
});
