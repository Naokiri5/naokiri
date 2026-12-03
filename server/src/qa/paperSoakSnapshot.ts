import { BRAINOS_SESSION_ID } from '../ops/sessionContract.js';
import { completeMandate } from '../ops/tradingMandateContract.js';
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

/** Isolated snapshot evidence only: no live database, execution, or certification.
 * A previously healthy audit sample is not proof that the final snapshot reconciles. */
export function verifyPaperSoakSnapshot(directory: string, revision: string, version: number, now = Date.now()) {
  const { db, marker, checkSnapshot } = openVerifiedStagedSnapshot(directory);
  try {
    const rows = db.prepare('SELECT id,ts,actor,action,detail,prev_hash,hash FROM audit_log ORDER BY id').all() as unknown as PaperSoakAuditRow[];
    const result = evaluatePaperSoak(rows, revision, version, now);
    let mandateMatched = false;
    let sessionHistoryIntact = false;
    let sessionFenceEpoch: number | null = null;
    if ('samples' in result) {
      const event = db.prepare('SELECT kind,to_state,ts,mandate_json,fence_epoch,seq FROM brainos_session_events WHERE session_id=? AND version=?')
        .get(BRAINOS_SESSION_ID, version);
      try {
        const mandate = event && typeof event.mandate_json === 'string' ? completeMandate(JSON.parse(event.mandate_json)) : null;
        mandateMatched = !!event && event.kind === 'OWNER_OPEN_SPOT_PAPER_SESSION' && event.to_state === 'RUNNING' &&
          event.ts === result.sessionStartedAt && mandate?.market_scope === 'BINANCE_SPOT' &&
          mandate.authorized_at === result.sessionStartedAt && mandate.expires_at === result.mandateExpiresAt;
        if (mandateMatched && typeof event!.fence_epoch === 'number' && Number.isSafeInteger(event!.fence_epoch) && event!.fence_epoch > 0) {
          sessionFenceEpoch = event!.fence_epoch;
          // A sampled window cannot span a close, suspension, replacement, or regressing version.
          // A later legitimate transition does not invalidate historical evidence.
          const contradictory = db.prepare(`SELECT 1 FROM brainos_session_events WHERE session_id=? AND version<>? AND
            ((version>? AND (ts<=? OR seq<=?)) OR (version<? AND (ts>? OR seq>=?))) LIMIT 1`)
            .get(BRAINOS_SESSION_ID, version, version, result.lastAt, event!.seq, version, result.sessionStartedAt, event!.seq);
          sessionHistoryIntact = !contradictory;
        }
      } catch { /* malformed persisted mandate is not matching evidence */ }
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
    let paperControl = false;
    try {
      const control = typeof stored === 'string' ? JSON.parse(stored) : null;
      paperControl = control?.mode === 'PAPER' && control.emergency === false && control.pausedNewOrders === false;
    } catch { /* invalid persisted control is not PAPER evidence */ }
    const closedTradeEvidence = 'samples' in result && sessionHistoryIntact && sessionFenceEpoch !== null
      ? paperSoakClosedCohort(db, rows, { version, fenceEpoch: sessionFenceEpoch, firstAt: result.firstAt, lastAt: result.lastAt })
      : null;
    checkSnapshot();
    const failureReasons = [
      ...(!result.observationWindowComplete ? [result.reason] : []),
      ...(!mandateMatched ? ['persisted opening mandate mismatch'] : []),
      ...(mandateMatched && !sessionHistoryIntact ? ['session changed during sampled window'] : []),
      ...(!snapshotIntegrity.ok ? ['staged financial reconciliation failed'] : []),
      ...(!paperControl ? ['staged control is not unpaused PAPER'] : []),
    ];
    const body = { ...result, snapshotSha256: marker.stagedDatabaseSha256, mandateMatched, sessionHistoryIntact, closedTradeEvidence, snapshotIntegrity, paperControl, failureReasons,
      evidenceAccepted: failureReasons.length === 0,
      decisionReplay: 'NOT_CERTIFIED', fullRunLatency: 'NOT_CERTIFIED', externalFaultDrills: 'NOT_CERTIFIED' };
    // Reproducible content receipt, not a signature or permission token. No wall-clock timestamp in the digest.
    return { ...body, manifestSha256: payloadHash(body) };
  } finally { db.close(); }
}
