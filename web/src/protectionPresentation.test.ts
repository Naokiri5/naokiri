import { describe, expect, it } from 'vitest';
import { presentProtection } from './protectionPresentation';
import type { PaperSessionSnapshot } from './paperSessionSnapshot';

const observedAt = 1_800_000_000_000;
const expiresAt = observedAt + 10_000;
const lastCompletedAt = observedAt - 1_000;
const snapshot: PaperSessionSnapshot = {
  environment: 'PAPER', marketScope: 'BINANCE_SPOT', observedAt, expiresAt, readinessExpiresAt: null,
  session: null, runtimeGeneration: { epoch: 7, acquiredAt: observedAt - 4_000, expiresAt },
  entry: { status: 'BLOCKED', reason: 'There is no active mandate.' },
  protection: { status: 'CURRENT', lastCompletedAt, expiresAt, reason: 'The current runtime completed protection.' },
  reconciliation: { status: 'UNAVAILABLE', reason: 'No reconciliation observation.' }, lifecycle: [],
};
const current = { snapshot, protectionCurrent: true, status: 'current' as const };

describe('shared PAPER protection presentation', () => {
  it('shows current protection and its clocks without granting entry authority', () => {
    expect(presentProtection(current, true)).toMatchObject({ kind: 'current', observedAt, expiresAt,
      historicalCompletionAt: lastCompletedAt, executionAuthority: false });
    expect(current.snapshot.entry.status).toBe('BLOCKED');
  });

  it('keeps the recorded completion separate when only protection expires', () => {
    expect(presentProtection({ ...current, protectionCurrent: false }, true)).toMatchObject({
      kind: 'stale', expiresAt, historicalCompletionAt: lastCompletedAt,
    });
  });

  it('prioritizes a fresh BLOCKED verdict over an earlier recorded pass', () => {
    const blocked: PaperSessionSnapshot = { ...snapshot, protection: {
      status: 'BLOCKED', lastCompletedAt, expiresAt: null, reason: 'A position needs attention.',
    } };
    expect(presentProtection({ ...current, snapshot: blocked }, true)).toMatchObject({
      kind: 'blocked', expiresAt: null, historicalCompletionAt: lastCompletedAt, executionAuthority: false,
    });
  });

  it.each(['waiting', 'unavailable', 'legacy', 'stale'] as const)('discards current indicators with %s evidence', (status) => {
    expect(presentProtection({ snapshot: null, protectionCurrent: false, status }, true)).toMatchObject({
      kind: status === 'stale' ? 'stale' : 'unobserved', historicalCompletionAt: null, executionAuthority: false,
    });
  });

  it('hides even previously valid evidence after runtime access is revoked', () => {
    expect(presentProtection(current, false)).toMatchObject({
      kind: 'unobserved', observedAt: null, historicalCompletionAt: null, executionAuthority: false,
    });
  });
});
