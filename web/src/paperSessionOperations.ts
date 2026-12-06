import type { PaperSessionSnapshot } from './paperSessionSnapshot';

/** Optional evidence for display. These observations never grant command or execution authority. */
export interface PaperSessionOperations {
  schemaVersion: 'mia.paper-session.operations.v1';
  observedAt: number;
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
    record: null | {
      id: string; instrumentId: string; at: number; decision: string; reason: string;
      origin: 'AUTOMATIC' | 'MANUAL' | 'UNSPECIFIED';
    };
  };
  execution: {
    scope: 'CURRENT_AUTHORIZATION';
    status: 'RECORDED' | 'NO_MATCHING_RECORD' | 'UNAVAILABLE' | 'UNVERIFIED'; reason: string;
    window: { afterAuditId: number; throughAuditId: number; maxRows: number; inspectedRows: number;
      recordLimit: number; truncated: boolean };
    records: {
      id: string; at: number; side: 'BUY' | 'SELL'; orderId: string; positionId: string;
      decisionId: string | null; instrumentId: string; qty: number; price: number; fee: number; closed: boolean;
    }[];
  };
}

const integer = (value: unknown, min = 0): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const timestamp = (value: unknown): value is number => integer(value, 1) && value <= 8.64e15;
const text = (value: unknown, max = 1_024): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const oneOf = (value: unknown, values: readonly string[]) => typeof value === 'string' && values.includes(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Reject malformed optional evidence without invalidating a valid session or its Close observation. */
export function readPaperSessionOperations(raw: unknown, snapshot: Pick<PaperSessionSnapshot,
  'observedAt' | 'session' | 'runtimeGeneration' | 'lifecycle'>): PaperSessionOperations | null {
  const { observedAt, session, runtimeGeneration, lifecycle } = snapshot;
  if (!record(raw) || raw.schemaVersion !== 'mia.paper-session.operations.v1' || raw.observedAt !== observedAt) return null;
  const { source, scanner, latestDecision, execution } = raw;
  const past = (value: unknown) => value === null || (timestamp(value) && value <= observedAt);
  const deadline = (value: unknown) => value === null || timestamp(value);
  if (!record(source) || source.scope !== 'THIS_PROCESS_HTTP' || source.providerId !== 'binance' ||
      !oneOf(source.status, ['OBSERVED', 'STALE', 'FAILED', 'UNAVAILABLE', 'DISABLED']) ||
      !text(source.reason) || !past(source.lastResponseAt) || !deadline(source.expiresAt)) return null;
  if (source.status === 'OBSERVED' && (!timestamp(source.lastResponseAt) || !timestamp(source.expiresAt) ||
      source.expiresAt <= observedAt || source.expiresAt <= source.lastResponseAt)) return null;
  if (!record(scanner) || scanner.scope !== 'CURRENT_ENGINE_GENERATION' ||
      !oneOf(scanner.status, ['COMPLETED', 'RUNNING', 'FAILED', 'STALE', 'UNVERIFIED', 'UNAVAILABLE']) ||
      !text(scanner.reason) || (scanner.attempt !== null && !integer(scanner.attempt, 1)) ||
      !past(scanner.startedAt) || !past(scanner.completedAt) || !deadline(scanner.expiresAt)) return null;
  if (scanner.completedAt !== null && (!timestamp(scanner.startedAt) ||
      (scanner.completedAt as number) < scanner.startedAt)) return null;
  if (scanner.status === 'COMPLETED' || scanner.status === 'RUNNING') {
    if (!runtimeGeneration || !timestamp(scanner.startedAt) || scanner.startedAt < runtimeGeneration.acquiredAt ||
        !integer(scanner.attempt, 1) || !timestamp(scanner.expiresAt) || scanner.expiresAt <= observedAt ||
        scanner.expiresAt > runtimeGeneration.expiresAt) return null;
    if (scanner.status === 'COMPLETED' && !timestamp(scanner.completedAt)) return null;
  }
  if (!record(latestDecision) || latestDecision.scope !== 'RECENT_RECORDED_DECISION' ||
      !oneOf(latestDecision.status, ['RECORDED', 'UNAVAILABLE', 'UNVERIFIED']) || !text(latestDecision.reason)) return null;
  if (latestDecision.status === 'RECORDED') {
    const decision = latestDecision.record;
    if (!record(decision) || !text(decision.id, 128) || !text(decision.instrumentId, 128) ||
        !timestamp(decision.at) || decision.at > observedAt || !text(decision.decision, 80) || !text(decision.reason) ||
        !oneOf(decision.origin, ['AUTOMATIC', 'MANUAL', 'UNSPECIFIED'])) return null;
  } else if (latestDecision.record !== null) return null;
  if (!record(execution) || execution.scope !== 'CURRENT_AUTHORIZATION' ||
      !oneOf(execution.status, ['RECORDED', 'NO_MATCHING_RECORD', 'UNAVAILABLE', 'UNVERIFIED']) ||
      !text(execution.reason) || !record(execution.window) || !Array.isArray(execution.records)) return null;
  const window = execution.window;
  if (!integer(window.afterAuditId) || !integer(window.throughAuditId) || window.throughAuditId < window.afterAuditId ||
      !integer(window.maxRows, 1) || window.maxRows > 256 || !integer(window.inspectedRows) ||
      window.inspectedRows > window.maxRows || !integer(window.recordLimit, 1) || window.recordLimit > 12 ||
      typeof window.truncated !== 'boolean' || execution.records.length > window.recordLimit) return null;
  if (execution.status === 'RECORDED' || execution.status === 'NO_MATCHING_RECORD') {
    if (!session || session.openedVersion === null || session.startedAt === null || !lifecycle.length) return null;
    if ((execution.status === 'RECORDED') !== (execution.records.length > 0)) return null;
  } else if (execution.records.length) return null;
  const ids = new Set<string>();
  for (const fill of execution.records) {
    if (!record(fill) || !text(fill.id, 128) || ids.has(fill.id) || !text(fill.orderId, 128) ||
        !text(fill.positionId, 128) || !text(fill.instrumentId, 128) ||
        (fill.decisionId !== null && !text(fill.decisionId, 128)) || !oneOf(fill.side, ['BUY', 'SELL']) ||
        !timestamp(fill.at) || fill.at > observedAt || !session?.startedAt || fill.at < session.startedAt ||
        !positive(fill.qty) || !positive(fill.price) || typeof fill.fee !== 'number' || !Number.isFinite(fill.fee) ||
        fill.fee < 0 || typeof fill.closed !== 'boolean' || (fill.side === 'BUY' && fill.closed)) return null;
    ids.add(fill.id);
  }
  return raw as unknown as PaperSessionOperations;
}
