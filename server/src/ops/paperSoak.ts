import { config } from '../config.js';
import { audit } from '../core/audit.js';
import { controlAuthority } from '../core/mode.js';
import { dbFilePath, get, tx } from '../db/db.js';
import { fillEvidenceMismatches, reconcile } from '../portfolio/calendar.js';
import { canFitPaperSoak, MAX_INTEGRITY_SAMPLE_AGE_MS, PAPER_SOAK_ACTION, PAPER_SOAK_ACTOR, PAPER_SOAK_REVISION,
  paperSoakIncludes, type PaperSoakObservation } from '../qa/paperSoakEvidence.js';
import { assertWriteFence, type LeaseFence } from './lease.js';
import { laneCheckpoint } from './laneCheckpoint.js';
import { durableSessionStatus, sessionBoundToLease } from './paperSpotEntry.js';
import { currentProtectionHeartbeat, hasCurrentProtection, protectionMaxAgeMs } from './protectionHealth.js';
import { readiness, type EngineView } from './readiness.js';
import { runtimeIntegrityStatus } from './runtimeIntegrity.js';
import { mandateEntryDenial } from './tradingMandate.js';
import { isShuttingDown } from './shutdown.js';

/** Called solely after a completed background integrity pass, not from public probes.
 * One append per actual integrity refresh, no new scheduler, mode, financial write,
 * account or approval. The declared revision is a label, not deployment attestation.
 */
export function recordPaperSoakObservation(fence: LeaseFence, engine: EngineView) {
  const revision = process.env.MIA_PAPER_SOAK_REVISION;
  if (!revision || !PAPER_SOAK_REVISION.test(revision) || config.offline || !dbFilePath() || isShuttingDown()) return false;
  return tx(() => {
    assertWriteFence(fence);
    const at = Date.now();
    const session = durableSessionStatus();
    if (!session || session.state !== 'RUNNING' || session.environment !== 'PAPER' || session.mind !== 'SPOT_PAPER' ||
        session.started_at === null || session.expires_at === null || !paperSoakIncludes(at, session.started_at, session.expires_at) ||
        !canFitPaperSoak(session.started_at, session.expires_at) ||
        !sessionBoundToLease(session, fence)) return false;
    const integrity = runtimeIntegrityStatus(at, fence);
    const checkedAt = integrity.record?.checkedAt;
    if (integrity.record?.source !== 'runtime' || checkedAt === undefined || checkedAt < session.started_at ||
        checkedAt > at || at - checkedAt > MAX_INTEGRITY_SAMPLE_AGE_MS) return false;
    // Retry of the same already-recorded integrity result adds no sample.
    const prior = get<{ detail: string }>('SELECT detail FROM audit_log WHERE action=? ORDER BY id DESC LIMIT 1', PAPER_SOAK_ACTION);
    if (prior && JSON.parse(prior.detail).integrityCheckedAt >= checkedAt) return false;
    const { control, unavailableMode } = controlAuthority();
    const checkpoint = laneCheckpoint('protection');
    const healthy = !unavailableMode && control.mode === 'PAPER' && !control.emergency && !control.pausedNewOrders &&
      control.updatedAt <= session.started_at && mandateEntryDenial(session, at) === null &&
      engine.running && engine.role === 'LEADER' && engine.instanceId === fence.holder &&
      integrity.ok && currentProtectionHeartbeat(engine.lastMonitorAt, engine.monitorFailing, at) &&
      hasCurrentProtection(fence, at, engine.lastMonitorAt) &&
      engine.lastTickerAt > 0 && engine.lastScanAt > 0 && readiness(engine, at).ready &&
      reconcile().ok && fillEvidenceMismatches() === 0;
    const sample: PaperSoakObservation = {
      revision, sessionVersion: session.version, sessionStartedAt: session.started_at, mandateExpiresAt: session.expires_at,
      leaseEpoch: fence.epoch, integrityCheckedAt: checkedAt, protectionAttempt: checkpoint?.attempt ?? null,
      protectionFinishedAt: checkpoint?.finished_at ?? null, protectionMaxAgeMs: protectionMaxAgeMs(), healthy,
    };
    assertWriteFence(fence);
    audit(PAPER_SOAK_ACTOR, PAPER_SOAK_ACTION, sample, at);
    return true;
  });
}
