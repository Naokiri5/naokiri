import { config } from '../config.js';
import { all, isDbOpen, readOnlySnapshot } from '../db/db.js';
import { openPositionIncidentForAccount } from '../exec/incidents.js';
import { missingPaperStops } from '../exec/recovery.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { laneCheckpoint } from './laneCheckpoint.js';
import { sameGeneration } from './laneCheckpointContract.js';
import { ownsFenceAt, type Lease } from './leaseContract.js';
import { currentProtectionCheckpoint, protectionMaxAgeMs } from './protectionHealth.js';
import type { EngineView } from './readiness.js';
import { RUNTIME_INTEGRITY_MAX_AGE_MS } from './runtimeIntegrity.js';
import type { BrainosSessionState, DurableBrainosSession } from './sessionContract.js';
import { paperSpotPreflightEvidence } from './sessionPreflight.js';
import { paperSessionOperations } from './paperSessionOperations.js';
import { completeMandate, sessionMandate, type TradingMandate } from './tradingMandateContract.js';

const LIFECYCLE_LIMIT = 12;
const STATES = new Set<BrainosSessionState>(['CLOSED', 'RECOVERING_ON_BOOT', 'RUNNING',
  'ENTRY_SUSPENDED_RISK_HALT', 'CLOSING_DRAINING_ENTRIES', 'EMERGENCY_KILL_SWITCH']);
const OPEN = 'OWNER_OPEN_SPOT_PAPER_SESSION';
const LIFECYCLE_DESTINATIONS: Readonly<Record<string, BrainosSessionState>> = {
  [OPEN]: 'RUNNING', OWNER_CLOSE_REQUESTED: 'CLOSING_DRAINING_ENTRIES', DRAIN_COMPLETE: 'CLOSED',
  MANDATE_EXPIRED: 'CLOSING_DRAINING_ENTRIES', DRAIN_RECOVERY_FENCED: 'CLOSING_DRAINING_ENTRIES',
  BOOT_RECOVERY_STARTED: 'RECOVERING_ON_BOOT', BOOT_RECOVERY_LOCKED: 'ENTRY_SUSPENDED_RISK_HALT',
  RISK_HALT: 'ENTRY_SUSPENDED_RISK_HALT', EMERGENCY_STOP_TRIGGERED: 'EMERGENCY_KILL_SWITCH',
};
const MANDATE_KEYS = ['market_scope', 'capital_ceiling', 'risk_policy_version', 'authorized_by', 'authorized_at',
  'expires_at', 'strategy_config_version'] as const satisfies readonly (keyof TradingMandate)[];

type LifecycleRow = {
  version: number; from_state: BrainosSessionState; to_state: BrainosSessionState;
  kind: string; fence_epoch: number; ts: number; mandate_json: string | null;
};
type LifecycleEvent = { id: string; version: number; at: number; kind: string; fromState: BrainosSessionState; toState: BrainosSessionState };
type ProtectionView = { status: 'CURRENT' | 'BLOCKED' | 'UNVERIFIED' | 'UNAVAILABLE'; lastCompletedAt: number | null;
  expiresAt: number | null; reason: string };
type EntryView = { status: 'SESSION_GATE_CLEAR' | 'BLOCKED' | 'UNAVAILABLE'; reason: string };
const isObservedTime = (value: number | null, at: number): value is number =>
  value !== null && Number.isSafeInteger(value) && value > 0 && value <= at;

export function isObservedPaperSpotSession(stored: DurableBrainosSession | null, at: number): stored is DurableBrainosSession {
  return stored?.environment === 'PAPER' && stored.mind === 'SPOT_PAPER' && STATES.has(stored.state) &&
    (stored.market_scope === null || stored.market_scope === 'BINANCE_SPOT') &&
    Number.isSafeInteger(stored.version) && stored.version > 0 && Number.isSafeInteger(stored.fence_epoch) && stored.fence_epoch >= 0 &&
    isObservedTime(stored.updated_at, at);
}

function matchesMandate(row: LifecycleRow, current: TradingMandate): boolean {
  try {
    const recorded = row.mandate_json === null ? null : completeMandate(JSON.parse(row.mandate_json));
    return !!recorded && MANDATE_KEYS.every(key => recorded[key] === current[key]);
  } catch { return false; }
}

/** A checkpoint version changes on recovery and close. The matching opening event identifies the authorization. */
function currentLifecycle(session: DurableBrainosSession, at: number): LifecycleEvent[] {
  const mandate = sessionMandate(session);
  if (!mandate || mandate.market_scope !== 'BINANCE_SPOT' || !isObservedTime(session.started_at, at) ||
      session.started_at !== mandate.authorized_at || session.fence_epoch <= 0) return [];
  const rows = all<LifecycleRow>(`SELECT version,from_state,to_state,kind,fence_epoch,ts,
      CASE WHEN length(mandate_json)<=8192 THEN mandate_json END AS mandate_json
    FROM brainos_session_events WHERE session_id=? AND version<=? ORDER BY version DESC LIMIT ?`,
    session.session_id, session.version, LIFECYCLE_LIMIT);
  const opening = rows.findIndex(row => row.kind === OPEN);
  if (opening < 0 || rows[opening].from_state !== 'CLOSED' || rows[opening].to_state !== 'RUNNING' ||
      rows[opening].ts !== mandate.authorized_at || rows[0].ts !== session.updated_at || rows[0].to_state !== session.state) return [];
  const events = rows.slice(0, opening + 1);
  if (events.some((row, index) => row.version !== session.version - index || row.version < 1 ||
      row.fence_epoch !== session.fence_epoch || !isObservedTime(row.ts, at) || row.ts < mandate.authorized_at ||
      !STATES.has(row.from_state) || LIFECYCLE_DESTINATIONS[row.kind] !== row.to_state || !matchesMandate(row, mandate) ||
      (row.kind === 'MANDATE_EXPIRED' && row.ts < mandate.expires_at) ||
      (index > 0 && (rows[index - 1].from_state !== row.to_state || rows[index - 1].ts < row.ts)))) return [];
  return events.map(row => ({ id: `${session.session_id}:${row.version}`, version: row.version,
    at: row.ts, kind: row.kind, fromState: row.from_state, toState: row.to_state }));
}

function observeProtection(lease: Lease | null, at: number, readiness: { status: string; detail: string },
  positionEvidenceExpiresAt: number | null): ProtectionView {
  const checkpoint = lease ? laneCheckpoint('protection') : undefined;
  const lastCompletedAt = lease && checkpoint?.state === 'COMPLETED' && sameGeneration(checkpoint, lease) &&
    isObservedTime(checkpoint.started_at, at) && checkpoint.started_at >= lease.acquired_at &&
    isObservedTime(checkpoint.finished_at, at) && checkpoint.finished_at >= checkpoint.started_at &&
    Number.isSafeInteger(checkpoint.attempt) && checkpoint.attempt > 0 ? checkpoint.finished_at : null;
  const base = { lastCompletedAt, expiresAt: null };
  if (missingPaperStops() || openPositionIncidentForAccount(PAPER_ACCOUNT)) {
    return { ...base, status: 'BLOCKED', reason: 'An open PAPER position has unresolved protection.' };
  }
  if (!lease || config.offline) return { ...base, status: 'UNAVAILABLE', reason: 'Current engine protection is unavailable.' };
  if (readiness.status === 'BLOCKED') return { ...base, status: 'BLOCKED', reason: readiness.detail };
  if (readiness.status !== 'PASS' || !checkpoint || !currentProtectionCheckpoint(checkpoint, lease, at)) {
    return { ...base, status: 'UNVERIFIED', reason: readiness.detail };
  }
  // Both the lease and age checks are inclusive in the canonical runtime. Present the first invalid millisecond.
  const expiresAt = Math.min(lease.expires_at + 1, checkpoint.started_at + protectionMaxAgeMs() + 1, positionEvidenceExpiresAt ?? Infinity);
  return { ...base, status: 'CURRENT', expiresAt, reason: 'The current engine generation completed a fresh protection pass.' };
}

/** The owner observes the incumbent runtime and account. This does not evaluate candidate-level admission. */
export function paperSpotSessionView(engine: EngineView, at = Date.now()) {
  if (!isDbOpen()) throw Object.assign(new Error('PAPER session observation unavailable'), { statusCode: 503 });
  return readOnlySnapshot(() => {
    const { preflight, session: stored, lease, mode, integrity, positionEvidenceExpiresAt } = paperSpotPreflightEvidence(engine, at, at);
    const session = isObservedPaperSpotSession(stored, at) ? stored : null;
    const lifecycle = session ? currentLifecycle(session, at) : [];
    const openedVersion = lifecycle.at(-1)?.version ?? null;
    const activeLease = !config.offline && lease && ownsFenceAt(lease, lease, at) &&
      lease.epoch > 0 && lease.acquired_at > 0 && lease.expires_at < 8.64e15 ? lease : null;
    const runtimeGeneration = activeLease ? { epoch: activeLease.epoch, acquiredAt: activeLease.acquired_at,
      expiresAt: activeLease.expires_at + 1 } : null;
    const check = (id: string) => preflight.checks.find(item => item.id === id)!;
    const protection = observeProtection(activeLease, at, check('position-protection'), positionEvidenceExpiresAt);
    const recovery = check('paper-recovery');
    const reconciliation = { status: recovery.status === 'PASS' ? 'RECONCILED' as const : recovery.status === 'BLOCKED' ? 'MISMATCH' as const : 'UNAVAILABLE' as const,
      reason: recovery.detail };
    const execution = check('execution-lane');
    let entry: EntryView;
    if (stored && !session) entry = { status: 'UNAVAILABLE', reason: 'No matching Binance spot PAPER session could be verified.' };
    else if (session?.state !== 'RUNNING') entry = { status: 'BLOCKED', reason: session ? check('session-lifecycle').detail : 'No Binance spot PAPER session is authorized.' };
    else if (execution.status !== 'PASS') entry = { status: 'BLOCKED', reason: execution.detail };
    else if (openedVersion === null) entry = { status: 'UNAVAILABLE', reason: 'The opening PAPER authorization could not be verified.' };
    else if (protection.status !== 'CURRENT') entry = { status: 'BLOCKED', reason: protection.reason };
    else entry = { status: 'SESSION_GATE_CLEAR', reason: mode === 'APPROVAL'
      ? 'The session can evaluate candidates. Entries also require owner approval.'
      : 'The session can evaluate candidates against the risk and execution gates.' };
    const mismatched = !!stored && !session;
    const currentReadiness = !mismatched && execution.status === 'PASS' && protection.status === 'CURRENT';
    const canRun = currentReadiness && preflight.canRun;
    const integrityExpiresAt = integrity?.ok && integrity.record ? integrity.record.checkedAt + RUNTIME_INTEGRITY_MAX_AGE_MS + 1 : Infinity;
    const expiresAt = at + protectionMaxAgeMs();
    const readinessExpiresAt = currentReadiness ? Math.min(expiresAt, runtimeGeneration?.expiresAt ?? Infinity,
      protection.expiresAt ?? Infinity, integrityExpiresAt,
      session?.state === 'RUNNING' ? preflight.mandate?.expires_at ?? Infinity : Infinity) : null;
    const checks = preflight.checks.map(item => {
      if (mismatched && (item.id === 'execution-lane' || item.id === 'session-lifecycle')) {
        return { ...item, status: 'BLOCKED' as const, detail: entry.reason };
      }
      if (item.id === 'position-protection' && protection.status !== 'CURRENT') {
        return { ...item, status: protection.status === 'BLOCKED' ? 'BLOCKED' as const : 'UNVERIFIED' as const, detail: protection.reason };
      }
      if (item.id === 'execution-lane' && item.status === 'PASS' && !currentReadiness) {
        return { ...item, status: 'BLOCKED' as const, detail: protection.reason };
      }
      return item;
    });
    return { ...preflight, checks, canRun, ...(mismatched ? { state: 'UNAVAILABLE' as const, canClose: false, mandate: null } : {}), snapshot: {
      environment: 'PAPER' as const, marketScope: 'BINANCE_SPOT' as const, observedAt: at, expiresAt, readinessExpiresAt,
      session: session ? { id: session.session_id, version: session.version, fenceEpoch: session.fence_epoch, openedVersion,
        startedAt: isObservedTime(session.started_at, at) ? session.started_at : null, state: session.state } : null,
      runtimeGeneration, entry, protection, reconciliation, lifecycle,
      operations: paperSessionOperations(activeLease, session, openedVersion, at),
    } };
  });
}
