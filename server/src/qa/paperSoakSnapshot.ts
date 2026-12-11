import { BRAINOS_SESSION_ID } from '../ops/sessionContract.js';
import { completeMandate, MANDATE_LIMITS, type MandateColumns, type TradingMandate } from '../ops/tradingMandateContract.js';
import { openVerifiedStagedSnapshot } from '../ops/migrationInventory.js';
import { evaluatePaperSoak, type PaperSoakAuditRow } from './paperSoakEvidence.js';
import { reconcileSqliteSnapshot, sqliteFillEvidenceMismatches } from '../portfolio/sqliteReconciliation.js';
import { paperRecoveryQueries } from '../exec/recoveryContract.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { PAPER_STOP_TYPE, VENUE } from '../exec/paperOrders.js';
import { paperSoakClosedCohort } from './paperSoakCohort.js';
import { payloadHash } from '../fabric/contracts.js';

const recovery = paperRecoveryQueries('sqlite');
const validCount = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('invalid staged reconciliation count');
  return value;
};
const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function decodeStoredObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) && JSON.stringify(value) === raw
      ? value as Record<string, unknown> : null;
  } catch { return null; }
}

/** Match the atomic owner audit written by authorizePaperSpotSession with the
 * opening transition. Neither a mutable session-event row nor a sample's claimed
 * health alone demonstrates that an owner actually gave the corresponding mandate. */
function matchesOwnerAuthorization(row: PaperSoakAuditRow, mandate: TradingMandate): boolean {
  if (row.actor !== 'owner' || !positiveInteger(row.ts)) return false;
  const p = decodeStoredObject(row.detail);
  return !!p && Object.keys(p).length === 4 &&
    positiveInteger(p.durationHours) && p.durationHours >= MANDATE_LIMITS.minDurationHours &&
    p.durationHours <= MANDATE_LIMITS.maxDurationHours &&
    mandate.expires_at - mandate.authorized_at === p.durationHours * 3_600_000 &&
    p.capitalCeiling === mandate.capital_ceiling && p.expiresAt === mandate.expires_at &&
    positiveInteger(p.riskPolicyVersion) && p.riskPolicyVersion === mandate.risk_policy_version;
}

/** Isolated snapshot evidence only: no live database, execution, or certification.
 * A previously healthy audit sample is not proof that the final snapshot reconciles. */
export function verifyPaperSoakSnapshot(directory: string, revision: string, version: number, now = Date.now()) {
  const { db, marker, checkSnapshot } = openVerifiedStagedSnapshot(directory);
  try {
    const rows = db.prepare('SELECT id,ts,actor,action,detail,prev_hash,hash FROM audit_log ORDER BY id').all() as unknown as PaperSoakAuditRow[];
    const result = evaluatePaperSoak(rows, revision, version, now);
    let mandateMatched = false;
    let sessionHistoryIntact = false;
    let ownerAuthorizationMatched = false;
    let controlHistoryIntact = false;
    // The canonical opening snapshot retains the engine lease epoch separately
    // from the session fence epoch; incomplete legacy snapshots are not proof.
    let recordedLeaseMatched: boolean | null = null;
    let openingScope: { fenceEpoch: number; mandate: TradingMandate } | null = null;
    if ('samples' in result) {
      const event = db.prepare('SELECT kind,from_state,to_state,ts,mandate_json,fence_epoch,seq FROM brainos_session_events WHERE session_id=? AND version=?')
        .get(BRAINOS_SESSION_ID, version);
      const opening = decodeStoredObject(event?.mandate_json);
      const mandate = opening && completeMandate(opening as unknown as MandateColumns);
      mandateMatched = !!event && event.kind === 'OWNER_OPEN_SPOT_PAPER_SESSION' && event.from_state === 'CLOSED' && event.to_state === 'RUNNING' &&
        event.ts === result.sessionStartedAt && mandate?.market_scope === 'BINANCE_SPOT' &&
        typeof mandate.authorized_by === 'string' && typeof mandate.strategy_config_version === 'string' &&
        mandate.authorized_at === result.sessionStartedAt && mandate.expires_at === result.mandateExpiresAt;
      if (mandateMatched && event && opening && mandate && positiveInteger(event.fence_epoch) && positiveInteger(event.seq)) {
        openingScope = { fenceEpoch: event.fence_epoch, mandate };
        // A sampled window cannot span a close, suspension, replacement, or regressing version.
        // A later legitimate transition does not invalidate historical evidence.
        const contradictory = db.prepare(`SELECT 1 FROM brainos_session_events WHERE session_id=? AND version<>? AND
          ((version>? AND (ts<=? OR seq<=?)) OR (version<? AND (ts>? OR seq>=?))) LIMIT 1`)
          .get(BRAINOS_SESSION_ID, version, version, result.lastAt, event.seq, version, result.sessionStartedAt, event.seq);
        sessionHistoryIntact = !contradictory;

        const openingAudits = rows.filter(row => row.action === 'session.paper_spot.run' &&
          row.id < result.firstAuditId && row.ts >= result.sessionStartedAt && row.ts <= result.firstAt);
        if (openingAudits.length === 1 && matchesOwnerAuthorization(openingAudits[0], mandate)) {
          ownerAuthorizationMatched = true;
          // Check append order as well as wall-clock timestamps: a backdated control
          // mutation inserted between two healthy samples still contradicts the run.
          const openingId = openingAudits[0].id;
          controlHistoryIntact = !rows.some(row =>
            (row.action === 'control.update' || row.action === 'risk.policy.accept' || row.action === 'session.paper_spot.run') &&
            row.id > openingId && (row.id <= result.lastAuditId ||
              (row.ts >= result.sessionStartedAt && row.ts <= result.lastAt)));
        }

        recordedLeaseMatched = opening.session_id === BRAINOS_SESSION_ID && opening.version === version &&
          opening.state === 'RUNNING' && opening.environment === 'PAPER' && opening.mind === 'SPOT_PAPER' &&
          opening.started_at === result.sessionStartedAt && opening.closed_at === null && opening.updated_at === event.ts &&
          opening.suspend_reason === 'NONE' && opening.lease_epoch === result.leaseEpoch && opening.fence_epoch === event.fence_epoch &&
          typeof opening.lease_holder === 'string' && opening.lease_holder.length > 0 &&
          positiveInteger(opening.lease_acquired_at) && opening.lease_acquired_at <= result.sessionStartedAt;
        const current = db.prepare(`SELECT version,state,environment,mind,started_at,closed_at,suspend_reason,
          lease_epoch,lease_holder,lease_acquired_at,fence_epoch,updated_at,market_scope,capital_ceiling,
          authorized_at,authorized_by,expires_at,risk_policy_version,strategy_config_version
          FROM brainos_sessions WHERE session_id=?`).get(BRAINOS_SESSION_ID);
        if (!current || !positiveInteger(current.version) || current.version < version) recordedLeaseMatched = false;
        else if (current.version === version) {
          recordedLeaseMatched = recordedLeaseMatched && current.state === 'RUNNING' &&
            current.environment === 'PAPER' && current.mind === 'SPOT_PAPER' && current.closed_at === null &&
            current.suspend_reason === 'NONE' && current.started_at === result.sessionStartedAt && current.updated_at === event.ts &&
            current.lease_epoch === result.leaseEpoch && current.fence_epoch === event.fence_epoch &&
            current.lease_holder === opening.lease_holder && current.lease_acquired_at === opening.lease_acquired_at;
          mandateMatched = current.market_scope === mandate.market_scope && current.capital_ceiling === mandate.capital_ceiling &&
            current.authorized_at === mandate.authorized_at && current.authorized_by === mandate.authorized_by &&
            current.expires_at === mandate.expires_at && current.risk_policy_version === mandate.risk_policy_version &&
            current.strategy_config_version === mandate.strategy_config_version;
        }
        else {
          // A higher current version is only credible when backed by a matching, later transition.
          const later = db.prepare('SELECT seq,ts,to_state,fence_epoch FROM brainos_session_events WHERE session_id=? AND version=?')
            .get(BRAINOS_SESSION_ID, current.version);
          recordedLeaseMatched = recordedLeaseMatched && !!later && positiveInteger(later.seq) && later.seq > event.seq &&
            positiveInteger(later.ts) && later.ts > result.lastAt && later.ts <= now && later.ts === current.updated_at &&
            later.to_state === current.state && later.fence_epoch === current.fence_epoch;
        }
      }
    }
    // Share the real ledger/fill reconciliation and exact stop/order predicates; not a mock margin ledger.
    const ledger = reconcileSqliteSnapshot(db);
    const fillMismatchCount = validCount(sqliteFillEvidenceMismatches(db));
    const unresolvedOrders = validCount(db.prepare(recovery.unresolved).get(PAPER_ACCOUNT, VENUE, PAPER_STOP_TYPE)?.count);
    const missingProtection = validCount(db.prepare(recovery.missingStops).get(PAPER_ACCOUNT, VENUE, PAPER_STOP_TYPE)?.count);
    const integrity = { ledgerReconciled: ledger.ok, unitsMissing: ledger.unitsMissing,
      unitsDivergence: ledger.unitsDivergence, mismatchedClosedPositions: ledger.mismatchedClosedPositions,
      orphanPrincipalEntries: ledger.orphanPrincipalEntries, fillMismatchCount, unresolvedOrders, missingProtection };
    const snapshotIntegrity = { ...integrity,
      ok: ledger.ok && fillMismatchCount === 0 && unresolvedOrders === 0 && missingProtection === 0 };
    // Check the raw persisted mode, never an effective OBSERVE fallback for legacy LIVE.
    const stored = db.prepare("SELECT value FROM settings WHERE key='control'").get()?.value;
    const control = decodeStoredObject(stored);
    const validControlTime = typeof control?.updatedAt === 'number' && Number.isSafeInteger(control.updatedAt) &&
      control.updatedAt >= 0 && control.updatedAt <= now;
    const paperControl = validControlTime && control?.mode === 'PAPER' && control.emergency === false && control.pausedNewOrders === false;
    if (ownerAuthorizationMatched && 'samples' in result &&
        (!validControlTime || (typeof control.updatedAt === 'number' &&
          control.updatedAt > result.sessionStartedAt && control.updatedAt <= result.lastAt))) controlHistoryIntact = false;
    const closedTradeEvidence = 'samples' in result && mandateMatched && sessionHistoryIntact && openingScope &&
        ownerAuthorizationMatched && controlHistoryIntact && recordedLeaseMatched === true
      ? paperSoakClosedCohort(db, rows, { ...openingScope, version, firstAt: result.firstAt, lastAt: result.lastAt })
      : null;
    checkSnapshot();
    const failureReasons = [
      ...(!result.observationWindowComplete ? [result.reason] : []),
      ...(!mandateMatched ? ['persisted opening mandate mismatch'] : []),
      ...(mandateMatched && !sessionHistoryIntact ? ['session changed during sampled window'] : []),
      ...(mandateMatched && !ownerAuthorizationMatched ? ['missing or mismatched owner opening authorization audit'] : []),
      ...(ownerAuthorizationMatched && !controlHistoryIntact ? ['control or mandate authorization changed during sampled window'] : []),
      ...(recordedLeaseMatched === false ? ['persisted session contradicts sampled lease scope'] : []),
      ...(!snapshotIntegrity.ok ? ['staged financial reconciliation failed'] : []),
      ...(!paperControl ? ['staged control is not unpaused PAPER'] : []),
    ];
    const body = { ...result, snapshotSha256: marker.stagedDatabaseSha256, mandateMatched, sessionHistoryIntact,
      ownerAuthorizationMatched, controlHistoryIntact, recordedLeaseMatched, closedTradeEvidence, snapshotIntegrity, paperControl, failureReasons,
      evidenceAccepted: failureReasons.length === 0,
      decisionReplay: 'NOT_CERTIFIED', fullRunLatency: 'NOT_CERTIFIED', externalFaultDrills: 'NOT_CERTIFIED' };
    // Reproducible content receipt, not a signature or permission token. No wall-clock timestamp in the digest.
    return { ...body, manifestSha256: payloadHash(body) };
  } finally { db.close(); }
}
