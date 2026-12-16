import { useEffect, useState } from 'react';
import { useApi } from './api';
import { paperObservationRemainingMs, readPaperSessionSnapshot } from './paperSessionSnapshot';

export const sessionTopics = ['mode', 'risk', 'health', 'bot', 'position', 'order'];

export type SessionCheck = {
  id: string;
  label: string;
  status: 'PASS' | 'BLOCKED' | 'UNVERIFIED' | 'INFO';
  detail: string;
  observedAt?: number;
};

export type PaperMandate = {
  market_scope: 'BINANCE_SPOT' | 'SOLANA_MEMECOIN' | 'FUTURES';
  capital_ceiling: number;
  risk_policy_version: number;
  authorized_at: number;
  expires_at: number;
  openExposure: number | null;
  realizedLoss: number | null;
  capitalInUse: number | null;
  verified?: boolean;
  expired: boolean;
};

export type PaperSpotPreflight = {
  state: string;
  canRun: boolean;
  canClose: boolean;
  checks: SessionCheck[];
  mandate?: PaperMandate | null;
  authorization?: { maxCapital: number; minDurationHours: number; maxDurationHours: number };
  snapshot?: unknown;
};

export function isSessionCheckList(raw: unknown): raw is SessionCheck[] {
  return Array.isArray(raw) && raw.every((check: unknown) => {
    if (!check || typeof check !== 'object') return false;
    const { id, label, status, detail, observedAt } = check as Partial<SessionCheck>;
    return typeof id === 'string' && typeof label === 'string' && typeof detail === 'string' &&
      (status === 'PASS' || status === 'BLOCKED' || status === 'UNVERIFIED' || status === 'INFO') &&
      (observedAt === undefined || (Number.isSafeInteger(observedAt) && observedAt > 0));
  });
}

/** Both workspaces use the same owner-authorized observation and conservative request-time expiry. */
export function usePaperSessionObservation(enabled: boolean) {
  const paper = useApi<PaperSpotPreflight>(enabled ? '/api/session/paper-spot' : null,
    { topics: sessionTopics, every: 15_000, isolatePath: true, nonOverlapping: true });
  const [deadlineVersion, expire] = useState(0);
  const currentData = enabled && !paper.error && paper.data && typeof paper.data.state === 'string' &&
    typeof paper.data.canRun === 'boolean' && typeof paper.data.canClose === 'boolean' && isSessionCheckList(paper.data.checks)
    ? paper.data : null;
  const hasSnapshot = !!currentData && Object.hasOwn(currentData, 'snapshot');
  const original = hasSnapshot ? readPaperSessionSnapshot(currentData.snapshot, currentData.state) : null;
  const isLegacy = !!currentData && !hasSnapshot;
  const now = performance.now();
  const fresh = (expiry: number | null | undefined) => !!original && expiry != null &&
    paperObservationRemainingMs(original.observedAt, expiry, paper.requestedAt, now) > 0;
  const available = !!currentData && !!original && fresh(original.expiresAt);
  const runtimeCurrent = available && fresh(original.runtimeGeneration?.expiresAt);
  const protectionCurrent = runtimeCurrent && fresh(original.protection.expiresAt);
  const readinessCurrent = protectionCurrent && fresh(original.readinessExpiresAt);
  const readinessReason = protectionCurrent ? 'A new readiness observation is required.' : 'A new protection observation is required.';
  const deadline = available && paper.requestedAt !== null ? Math.min(...[
    original.expiresAt, original.readinessExpiresAt, original.protection.expiresAt, original.runtimeGeneration?.expiresAt,
  ].filter((expiry): expiry is number => fresh(expiry))) - original.observedAt + paper.requestedAt : null;

  useEffect(() => {
    if (deadline === null) return;
    const delay = Math.max(0, Math.min(deadline - performance.now(), 2_147_483_647));
    const timer = window.setTimeout(() => expire((version) => version + 1), Math.ceil(delay));
    return () => window.clearTimeout(timer);
  }, [deadline, deadlineVersion]);

  return {
    data: isLegacy ? currentData : available ? {
      ...currentData,
      canRun: currentData.canRun && readinessCurrent,
      checks: currentData.checks.map(check => check.status === 'PASS' &&
        ((check.id === 'position-protection' && !protectionCurrent) || (check.id === 'execution-lane' && !readinessCurrent))
        ? { ...check, status: 'UNVERIFIED' as const, detail: readinessReason } : check),
    } : null,
    snapshot: available ? {
      ...original,
      runtimeGeneration: runtimeCurrent ? original.runtimeGeneration : null,
      entry: original.entry.status === 'SESSION_GATE_CLEAR' && !readinessCurrent
        ? { status: 'UNAVAILABLE' as const, reason: readinessReason } : original.entry,
    } : null,
    originalSnapshot: available ? original : null,
    protectionCurrent,
    status: available ? 'current' as const : isLegacy ? 'legacy' as const :
      original ? 'stale' as const : paper.error || paper.data ? 'unavailable' as const : 'waiting' as const,
    requestedAt: paper.requestedAt,
    reload: paper.reload,
  };
}
