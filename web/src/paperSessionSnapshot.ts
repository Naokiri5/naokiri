import { readPaperSessionOperations, type PaperSessionOperations } from './paperSessionOperations';

const lifecycleStates = ['CLOSED', 'RECOVERING_ON_BOOT', 'RUNNING', 'ENTRY_SUSPENDED_RISK_HALT',
  'CLOSING_DRAINING_ENTRIES', 'EMERGENCY_KILL_SWITCH'] as const;
export type PaperLifecycleState = typeof lifecycleStates[number];

export interface PaperSessionSnapshot {
  environment: 'PAPER';
  marketScope: 'BINANCE_SPOT';
  observedAt: number;
  expiresAt: number;
  readinessExpiresAt: number | null;
  session: { id: string; version: number; fenceEpoch: number; openedVersion: number | null;
    startedAt: number | null; state: PaperLifecycleState } | null;
  runtimeGeneration: { epoch: number; acquiredAt: number; expiresAt: number } | null;
  entry: { status: 'SESSION_GATE_CLEAR' | 'BLOCKED' | 'UNAVAILABLE'; reason: string };
  protection: { status: 'CURRENT' | 'BLOCKED' | 'UNVERIFIED' | 'UNAVAILABLE'; lastCompletedAt: number | null;
    expiresAt: number | null; reason: string };
  reconciliation: { status: 'RECONCILED' | 'MISMATCH' | 'UNAVAILABLE'; reason: string };
  lifecycle: { id: string; version: number; at: number; kind: string; fromState: PaperLifecycleState; toState: PaperLifecycleState }[];
  operations?: PaperSessionOperations | null;
}

const integerAtLeast = (value: unknown, min: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const timestamp = (value: unknown): value is number => integerAtLeast(value, 1) && value <= 8.64e15;
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** Check the display contract before showing the canonical owner observation. */
export function readPaperSessionSnapshot(raw: unknown, state: string): PaperSessionSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const view = raw as Partial<PaperSessionSnapshot>;
  const { observedAt, expiresAt, readinessExpiresAt, session, runtimeGeneration, entry, protection, reconciliation, lifecycle } = view;
  if (view.environment !== 'PAPER' || view.marketScope !== 'BINANCE_SPOT' || !timestamp(observedAt) ||
      !timestamp(expiresAt) || expiresAt <= observedAt || !Array.isArray(lifecycle) ||
      !entry || !['SESSION_GATE_CLEAR', 'BLOCKED', 'UNAVAILABLE'].includes(entry.status) || !nonempty(entry.reason) ||
      !protection || !['CURRENT', 'BLOCKED', 'UNVERIFIED', 'UNAVAILABLE'].includes(protection.status) || !nonempty(protection.reason) ||
      !reconciliation || !['RECONCILED', 'MISMATCH', 'UNAVAILABLE'].includes(reconciliation.status) || !nonempty(reconciliation.reason)) return null;
  if (readinessExpiresAt !== null && (!timestamp(readinessExpiresAt) || readinessExpiresAt > expiresAt)) return null;
  if (session === null ? state !== 'CLOSED' && (state !== 'UNAVAILABLE' || entry.status !== 'UNAVAILABLE') :
    !session || session.state !== state || !nonempty(session.id) ||
      !lifecycleStates.includes(session.state) || !integerAtLeast(session.version, 0) || !integerAtLeast(session.fenceEpoch, 0) ||
      (session.openedVersion !== null && (!integerAtLeast(session.openedVersion, 1) || session.openedVersion > session.version)) ||
      (session.startedAt !== null && (!timestamp(session.startedAt) || session.startedAt > observedAt))) return null;
  if (runtimeGeneration !== null && (!runtimeGeneration || !integerAtLeast(runtimeGeneration.epoch, 1) ||
      !timestamp(runtimeGeneration.acquiredAt) || runtimeGeneration.acquiredAt > observedAt ||
      !timestamp(runtimeGeneration.expiresAt) || runtimeGeneration.expiresAt <= observedAt)) return null;
  if (protection.lastCompletedAt !== null && (!timestamp(protection.lastCompletedAt) || protection.lastCompletedAt > observedAt)) return null;
  if (protection.status === 'CURRENT' ? !runtimeGeneration || protection.lastCompletedAt === null ||
      protection.lastCompletedAt < runtimeGeneration.acquiredAt || !timestamp(protection.expiresAt) ||
      protection.expiresAt <= observedAt || protection.expiresAt > runtimeGeneration.expiresAt
    : protection.expiresAt !== null) return null;
  if (lifecycle.length) {
    if (!session || session.openedVersion === null || session.startedAt === null) return null;
    const { id, openedVersion, version, startedAt } = session;
    const opening = lifecycle.at(-1);
    if (lifecycle[0]?.toState !== session.state || opening?.version !== openedVersion || opening.at !== startedAt ||
        opening.kind !== 'OWNER_OPEN_SPOT_PAPER_SESSION' || opening.fromState !== 'CLOSED' || opening.toState !== 'RUNNING') return null;
    if (lifecycle.some((row, index) => {
      const later = lifecycle[index - 1];
      return !row || row.version !== version - index || row.id !== `${id}:${row.version}` || !nonempty(row.kind) ||
        !timestamp(row.at) || row.at < startedAt || row.at > observedAt ||
        !lifecycleStates.includes(row.fromState) || !lifecycleStates.includes(row.toState) ||
        (later && (later.fromState !== row.toState || later.at < row.at));
    })) return null;
  }
  const snapshot = view as PaperSessionSnapshot;
  return Object.hasOwn(view, 'operations')
    ? { ...snapshot, operations: readPaperSessionOperations(view.operations, snapshot) }
    : snapshot;
}

/** Count time since the request began, so slow responses only shorten displayed validity. */
export function paperObservationRemainingMs(observedAt: number, expiresAt: number, requestedAt: number | null, now: number): number {
  if (!timestamp(observedAt) || !timestamp(expiresAt) || requestedAt === null ||
      !Number.isFinite(requestedAt) || !Number.isFinite(now) || now < requestedAt) return 0;
  return Math.max(0, expiresAt - observedAt - (now - requestedAt));
}
