import type { usePaperSessionObservation } from './paperSessionObservation';

type SessionView = Pick<ReturnType<typeof usePaperSessionObservation>, 'snapshot' | 'protectionCurrent' | 'status'>;

export type ProtectionPresentation = Readonly<{
  kind: 'current' | 'stale' | 'blocked' | 'unobserved';
  title: string;
  detail: string;
  observedAt: number | null;
  expiresAt: number | null;
  historicalCompletionAt: number | null;
  executionAuthority: false;
}>;

export function presentProtection(view: SessionView, runtimeAccess: boolean): ProtectionPresentation {
  function describe(kind: ProtectionPresentation['kind'], title: string, detail: string,
    observation?: NonNullable<SessionView['snapshot']>): ProtectionPresentation {
    return { kind, title, detail, observedAt: observation?.observedAt ?? null,
      expiresAt: observation?.protection.expiresAt ?? null,
      historicalCompletionAt: observation?.protection.lastCompletedAt ?? null, executionAuthority: false };
  }

  if (!runtimeAccess) return describe('unobserved', 'Unavailable', 'Verified runtime workspace access is unavailable.');
  if (view.status === 'stale') return describe('stale', 'Observation expired', 'A fresh PAPER session observation is required.');
  const snapshot = view.snapshot;
  if (view.status !== 'current' || !snapshot) return describe('unobserved', 'Unverified', 'Current protection could not be verified.');

  const protection = snapshot.protection;
  if (protection.status === 'BLOCKED') return describe('blocked', 'Unprotected exposure', protection.reason, snapshot);
  if (protection.status === 'CURRENT') return view.protectionCurrent
    ? describe('current', 'Current', protection.reason, snapshot)
    : describe('stale', 'Observation expired', 'A new protection observation is required.', snapshot);
  return describe('unobserved', protection.status === 'UNVERIFIED' ? 'Unverified' : 'Unavailable', protection.reason, snapshot);
}
