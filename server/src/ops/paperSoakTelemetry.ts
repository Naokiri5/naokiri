import { config } from '../config.js';
import { auditRecord } from '../core/audit.js';
import { dbFilePath, get, readOnlySnapshot } from '../db/db.js';
import {
  canFitPaperSoak, MAX_INTEGRITY_SAMPLE_AGE_MS, PAPER_SOAK_ACTION, PAPER_SOAK_ACTOR, PAPER_SOAK_MAX_GAP_MS,
  PAPER_SOAK_MS, PAPER_SOAK_REVISION, SOAK_CLOSED_TRADE_TARGET, paperSoakIncludes, parseObservation, type PaperSoakAuditRow,
} from '../qa/paperSoakEvidence.js';
import { durableSessionStatus, sessionBoundToLease } from './paperSpotEntry.js';
import { currentLease, validLeaseAt } from './lease.js';
import { completeMandate } from './tradingMandateContract.js';
import type { BrainosSessionState } from './sessionContract.js';

// A dashboard poll must not scan the full audit chain or reconstruct all historical fills
// on the same process that protects positions. Full verification operates on a staged backup.
const AUDIT_TAIL_ROWS = 4096;
type SampleStatus = 'DISABLED' | 'NO_ACTIVE_SESSION' | 'MANDATE_TOO_SHORT' | 'NO_RECENT_SAMPLE' |
  'UNVERIFIED_SAMPLE' | 'UNHEALTHY_SAMPLE' | 'STALE_SAMPLE' | 'RECORDED_SAMPLE';

export interface PaperSoakTelemetry {
  schemaVersion: 'mia.paper-soak.telemetry.v1';
  environment: 'PAPER';
  sessionState: BrainosSessionState | null;
  capturedAt: number;
  status: SampleStatus;
  detail: string;
  latestObservationAt: number | null;
  recordedSampleHealthy: boolean | null;
  /** Age of the session at this observation, NOT continuous operating time. */
  sessionAgeAtObservationMs: number | null;
  targetObservationHours: number;
  targetVerifiedClosedTrades: number;
  continuousOperatingHours: null;
  verifiedClosedTradeCount: null;
  independentWatchdogUptimeBps: null;
  zeroDriftVerified: null;
  certified: false;
  liveAllowed: false;
}

const positiveInteger = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

/** Bounded query-only status from the incumbent PAPER observation writer; never a release gate.
 * No external credentials, PostgreSQL rehearsal tables, writes or invented continuity/cohort metrics.
 */
export function paperSoakTelemetry(at = Date.now()): PaperSoakTelemetry {
  return readOnlySnapshot(() => {
    const session = durableSessionStatus();
    const base = {
      schemaVersion: 'mia.paper-soak.telemetry.v1', environment: 'PAPER', capturedAt: at,
      sessionState: session?.state ?? null, latestObservationAt: null, recordedSampleHealthy: null,
      sessionAgeAtObservationMs: null, targetObservationHours: PAPER_SOAK_MS / 3_600_000,
      targetVerifiedClosedTrades: SOAK_CLOSED_TRADE_TARGET, continuousOperatingHours: null,
      verifiedClosedTradeCount: null, independentWatchdogUptimeBps: null, zeroDriftVerified: null,
      certified: false, liveAllowed: false,
    } as const;
    const describe = (status: SampleStatus, detail: string): PaperSoakTelemetry => ({ ...base, status, detail });
    const revision = process.env.MIA_PAPER_SOAK_REVISION;
    if (config.offline || !dbFilePath() || !revision || !PAPER_SOAK_REVISION.test(revision) || !positiveInteger(at))
      return describe('DISABLED', 'Prospective observation recording is not configured for this online persisted runtime.');
    if (!session || session.state !== 'RUNNING' || session.environment !== 'PAPER' || session.mind !== 'SPOT_PAPER')
      return describe('NO_ACTIVE_SESSION', 'No running Binance spot PAPER session is available to observe.');
    const { started_at: startedAt, expires_at: expiresAt } = session;
    const lease = currentLease('engine');
    if (startedAt === null || expiresAt === null || !paperSoakIncludes(at, startedAt, expiresAt) ||
        session.authorized_at !== startedAt || completeMandate(session)?.market_scope !== 'BINANCE_SPOT' ||
        !positiveInteger(session.version) || !positiveInteger(session.lease_epoch) || !lease ||
        !validLeaseAt(lease, at) || lease.expires_at < at || !sessionBoundToLease(session, lease))
      return describe('UNVERIFIED_SAMPLE', 'The current session has no valid active mandate and recorded lease scope.');
    if (!canFitPaperSoak(startedAt, expiresAt))
      return describe('MANDATE_TOO_SHORT', 'The prospective observation window must finish before this mandate expires.');
    // Primary-key range keeps the audit lookup bounded even on a large append-only chain.
    // When the tail contains no sample, report unavailable rather than claiming zero activity.
    const row = get<PaperSoakAuditRow>(`SELECT id,ts,actor,action,detail,prev_hash,hash FROM audit_log
      WHERE id > COALESCE((SELECT MAX(id) FROM audit_log),0)-? AND action=? ORDER BY id DESC LIMIT 1`,
    AUDIT_TAIL_ROWS, PAPER_SOAK_ACTION);
    if (!row)
      return describe('NO_RECENT_SAMPLE', 'No observation is available in the bounded recent audit tail.');
    try {
      const sample = parseObservation(row.detail);
      // Check this stored row, not the predecessor chain: full audit-chain, final reconciliation,
      // cohort and continuous runtime verification remain a separate staged qualification.
      const reconstructed = auditRecord(row.prev_hash, row.ts, row.actor, row.action, sample);
      if (reconstructed.hash !== row.hash || reconstructed.detail !== row.detail ||
          row.actor !== PAPER_SOAK_ACTOR || !paperSoakIncludes(row.ts, startedAt, expiresAt) || row.ts > at ||
          sample.revision !== revision || sample.sessionVersion !== session.version ||
          sample.sessionStartedAt !== startedAt || sample.mandateExpiresAt !== expiresAt || sample.leaseEpoch !== session.lease_epoch ||
          sample.integrityCheckedAt < startedAt || sample.integrityCheckedAt > row.ts ||
          row.ts - sample.integrityCheckedAt > MAX_INTEGRITY_SAMPLE_AGE_MS ||
          (sample.protectionFinishedAt !== null && (sample.protectionFinishedAt < startedAt || sample.protectionFinishedAt > row.ts)) ||
          (sample.healthy && (sample.protectionAttempt === null || sample.protectionFinishedAt === null ||
            row.ts - sample.protectionFinishedAt > sample.protectionMaxAgeMs)))
        return describe('UNVERIFIED_SAMPLE', 'The latest stored observation does not match this session, revision, lease or evidence scope.');
      const status = !sample.healthy ? 'UNHEALTHY_SAMPLE' : at - row.ts > PAPER_SOAK_MAX_GAP_MS ? 'STALE_SAMPLE' : 'RECORDED_SAMPLE';
      const detail = status === 'UNHEALTHY_SAMPLE' ? 'The latest stored sample recorded unhealthy operation.'
        : status === 'STALE_SAMPLE' ? 'The last observation is older than the allowed sample gap.'
          : 'A matching recent sample was recorded; it is not independent continuous-runtime or release evidence.';
      return { ...base, status, detail, latestObservationAt: row.ts, recordedSampleHealthy: sample.healthy,
        sessionAgeAtObservationMs: row.ts - startedAt };
    } catch (error) {
      // Only decoding or hashing of the already-read row is in this scope. DB errors are not swallowed.
      if (error instanceof Error) return describe('UNVERIFIED_SAMPLE', 'The stored observation cannot be decoded or checked.');
      throw error;
    }
  });
}
