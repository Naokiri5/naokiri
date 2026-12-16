import type { LeaseFence } from './leaseContract.js';
import type { SessionMind } from './sessionPreflight.js';
import { sessionMandate, type MandateColumns } from './tradingMandateContract.js';

/** Canonical persisted state and deterministic, risk-reducing transitions. No database authority here. */
export type BrainosSessionState = 'CLOSED' | 'RECOVERING_ON_BOOT' | 'RUNNING'
  | 'ENTRY_SUSPENDED_RISK_HALT' | 'CLOSING_DRAINING_ENTRIES' | 'EMERGENCY_KILL_SWITCH';
export type BrainosSuspendReason = 'NONE' | 'OWNER_CLOSE_REQUESTED' | 'RISK_HALT'
  | 'LEASE_FENCING_LOST' | 'RECONCILIATION_MISMATCH' | 'EMERGENCY_HALT' | 'MANDATE_EXPIRED';
export interface DurableBrainosSession extends MandateColumns {
  session_id: string;
  version: number;
  state: BrainosSessionState;
  environment: 'PAPER' | 'LIVE';
  mind: SessionMind | 'SPOT_PAPER';
  lease_holder: string | null;
  lease_acquired_at: number | null;
  lease_epoch: number | null;
  fence_epoch: number;
  suspend_reason: BrainosSuspendReason;
  started_at: number | null;
  closed_at: number | null;
  updated_at: number;
}

export const BRAINOS_SESSION_ID = 'brainos-autopilot';

/** Compare a checkpoint's recorded engine generation. Callers verify that the lease is current separately. */
export function sessionBoundToLease(session: DurableBrainosSession, fence: LeaseFence): boolean {
  return fence.name === 'engine' && session.lease_holder === fence.holder &&
    session.lease_acquired_at === fence.acquired_at && session.lease_epoch === fence.epoch;
}

export interface SessionTransition {
  state: BrainosSessionState;
  kind: string;
  patch: Partial<DurableBrainosSession>;
}

export function advanceSession(old: DurableBrainosSession, transition: SessionTransition, at: number): DurableBrainosSession {
  if (!Number.isSafeInteger(at) || at <= 0 || at < old.updated_at)
    throw new Error('SESSION_CLOCK_REGRESSION');
  if (!Number.isSafeInteger(old.version) || old.version < 0 || !Number.isSafeInteger(old.version + 1))
    throw new Error('SESSION_CHECKPOINT_CONFLICT');
  return { ...old, ...transition.patch, version: old.version + 1, state: transition.state, updated_at: at };
}

/** Preserve the existing session event JSON serialization, including legacy full-session snapshots. */
export const mandateSnapshot = (session: MandateColumns) => {
  const mandate = sessionMandate(session);
  return mandate ? JSON.stringify(mandate) : null;
};

export function expiryTransition(old: DurableBrainosSession | null, at: number): SessionTransition | null {
  if (!old || old.state !== 'RUNNING' || old.expires_at === null || at < old.expires_at) return null;
  return { state: 'CLOSING_DRAINING_ENTRIES', kind: 'MANDATE_EXPIRED', patch: { suspend_reason: 'MANDATE_EXPIRED' } };
}

export function takeoverTransitions(old: DurableBrainosSession | null, fence: LeaseFence): SessionTransition[] {
  if (!old || !['RUNNING', 'CLOSING_DRAINING_ENTRIES', 'RECOVERING_ON_BOOT'].includes(old.state)) return [];
  if (old.state !== 'RECOVERING_ON_BOOT' && sessionBoundToLease(old, fence)) return [];
  if (old.state === 'CLOSING_DRAINING_ENTRIES') return [{
    state: old.state, kind: 'DRAIN_RECOVERY_FENCED',
    patch: { lease_holder: fence.holder, lease_acquired_at: fence.acquired_at, lease_epoch: fence.epoch },
  }];
  const locked: SessionTransition = {
    state: 'ENTRY_SUSPENDED_RISK_HALT', kind: 'BOOT_RECOVERY_LOCKED', patch: { suspend_reason: 'RECONCILIATION_MISMATCH' },
  };
  // A recovered session is always suspended; no automatic authority is restored.
  if (old.state === 'RECOVERING_ON_BOOT') return [locked];
  return [{
    state: 'RECOVERING_ON_BOOT', kind: 'BOOT_RECOVERY_STARTED',
    patch: { suspend_reason: 'LEASE_FENCING_LOST', lease_holder: null, lease_acquired_at: null, lease_epoch: null },
  }, locked];
}
