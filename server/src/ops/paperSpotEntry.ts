import { config } from '../config.js';
import { get } from '../db/db.js';
import { getControl } from '../core/mode.js';
import { unreconciledPaperOrders } from '../exec/recovery.js';
import { fillEvidenceMismatches, reconcile } from '../portfolio/calendar.js';
import { currentPolicy } from '../risk/policy.js';
import { runtimeIntegrityStatus } from './runtimeIntegrity.js';
import { hasCurrentProtection } from './protectionHealth.js';
import { ownsLease, type LeaseFence } from './lease.js';
import { mandateCapitalDenial, mandateEntryDenial, type EntryScope } from './tradingMandate.js';

import { BRAINOS_SESSION_ID, sessionBoundToLease, type DurableBrainosSession } from './sessionContract.js';
export { BRAINOS_SESSION_ID, sessionBoundToLease } from './sessionContract.js';
export type { BrainosSessionState, BrainosSuspendReason, DurableBrainosSession } from './sessionContract.js';

/** A read never creates an authorizing session or mutates the financial ledger. */
export function durableSessionStatus(): DurableBrainosSession | null {
  return get<DurableBrainosSession>('SELECT * FROM brainos_sessions WHERE session_id=?', BRAINOS_SESSION_ID) ?? null;
}

/** The market and strategy of a specific entry, checked against the session's trading mandate. */
export interface SessionEntry { scope: EntryScope; strategy: { id: string; version: string } | undefined }

/**
 * Call inside the OMS write transaction, in addition to its existing checks and Risk Gate. Omit `entry`
 * only for read-only status checks that do not concern a specific order.
 */
export function paperSpotEntryDenial(fence: LeaseFence | null, at: number, entryCreatedAt?: number, entry?: SessionEntry): string | null {
  return entryDenialFrom({
    session: durableSessionStatus,
    offline: () => config.offline,
    unreconciled: unreconciledPaperOrders,
    ledger: reconcile,
    fillGaps: fillEvidenceMismatches,
    mandateDenial: session => mandateEntryDenial(session, at, entry),
    leaseOwned: f => ownsLease(f, at),
    control: getControl,
    policyPresent: () => !!currentPolicy(),
    protectionCurrent: f => hasCurrentProtection(f, at),
    integrityOk: f => runtimeIntegrityStatus(at, f).ok,
  }, fence, at, entryCreatedAt);
}

/** The store reads paperSpotEntryDenial needs, called lazily in its order (a later read never runs after a denial). */
export interface EntryDenialReads {
  session: () => DurableBrainosSession | null;
  offline: () => boolean;
  unreconciled: () => number;
  ledger: () => { ok: boolean; cash: number };
  fillGaps: () => number;
  /** mandateEntryDenial for this store's policy and the deployed strategy set. */
  mandateDenial: (session: DurableBrainosSession) => string | null;
  leaseOwned: (fence: LeaseFence) => boolean;
  control: () => { mode: unknown; pausedNewOrders: unknown; emergency: unknown; updatedAt: unknown };
  policyPresent: () => boolean;
  protectionCurrent: (fence: LeaseFence) => boolean;
  integrityOk: (fence: LeaseFence) => boolean;
}

/** paperSpotEntryDenial over any store's reads: the same order and the same reasons. */
export function entryDenialFrom(r: EntryDenialReads, fence: LeaseFence | null, at: number, entryCreatedAt?: number): string | null {
  const session = r.session();
  // Offline PAPER can run without an online mandate, but it still settles through the same ledger.
  // Recheck fill evidence under the OMS write lock even if the integrity latch could not be persisted.
  if (!session) {
    if (!r.offline()) return 'PAPER_SPOT_SESSION_REQUIRED';
    // Same reconciliation gate as the session path below: any divergence blocks offline entries too.
    if (r.unreconciled()) return 'UNRECONCILED_PAPER_ORDERS';
    if (!r.ledger().ok || r.fillGaps()) return 'EXECUTION_NOT_RECONCILED';
    return null;
  }
  if (session.state !== 'RUNNING') return 'SESSION_NOT_RUNNING';
  if (session.environment !== 'PAPER' || session.mind !== 'SPOT_PAPER') return 'SESSION_NOT_SPOT_PAPER';
  const mandate = r.mandateDenial(session);
  if (mandate) return mandate;
  if (!fence || !sessionBoundToLease(session, fence) || !r.leaseOwned(fence)) return 'STALE_OR_LOST_ENGINE_FENCE';
  const started = session.started_at;
  if (started === null || !Number.isSafeInteger(started) || started <= 0 || started > at) return 'SESSION_INVALID_START_TIME';
  const control = r.control();
  if (control.pausedNewOrders || control.emergency || (control.mode !== 'PAPER' && control.mode !== 'APPROVAL')) {
    return 'SESSION_OWNER_ENTRY_HALT';
  }
  if ((control.updatedAt as number) > started) return 'SESSION_OWNER_CONTROL_CHANGED';
  if (entryCreatedAt !== undefined && (!Number.isSafeInteger(entryCreatedAt) || entryCreatedAt < started || entryCreatedAt > at)) {
    return 'ENTRY_EVIDENCE_OUTSIDE_SESSION';
  }
  const ledger = r.ledger();
  if (!ledger.ok || r.unreconciled() || r.fillGaps()) return 'EXECUTION_NOT_RECONCILED';
  if (!r.policyPresent() || !Number.isFinite(ledger.cash) || ledger.cash <= 0) return 'SESSION_RISK_POLICY_OR_FUNDS_UNAVAILABLE';
  if (!r.offline() && !r.protectionCurrent(fence)) return 'SESSION_PROTECTION_UNVERIFIED';
  if (!r.offline() && !r.integrityOk(fence)) return 'SESSION_INTEGRITY_UNVERIFIED';
  return null;
}

/**
 * Authorized-capital check for an entry whose actual cost (fill notional plus fees) is known. Call inside the
 * OMS write transaction after `paperSpotEntryDenial` has passed.
 */
export function paperSpotCapitalDenial(entryCostUnits: number, at: number): string | null {
  const session = durableSessionStatus();
  if (!session) return config.offline ? null : 'PAPER_SPOT_SESSION_REQUIRED';
  return mandateCapitalDenial(session, entryCostUnits, at);
}
