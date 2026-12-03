import { verifyP0Evidence } from './p0Evidence.js';
import { verifyPg16Manifest } from './pg16Evidence.js';

/**
 * Composes the existing strict offline and isolated PostgreSQL verifiers.
 * Hashes bind the supplied reports to the claimed revision; authenticity still
 * requires a trusted run/artifact source. Never an operational or LIVE gate.
 */
export function verifyEngineeringEvidence(
  expectedSha: string,
  p0: { manifest: unknown; reports: readonly string[] },
  pg16: { manifest: unknown; report: Uint8Array },
) {
  const offline = verifyP0Evidence(expectedSha, p0.manifest, p0.reports);
  const database = verifyPg16Manifest(expectedSha, pg16.manifest, pg16.report);
  return {
    ok: offline.ok && database.ok,
    schema: 'mia.engineering-evidence.v1' as const,
    sha: expectedSha,
    offline,
    database,
    scope: 'offline P0 and isolated PostgreSQL rehearsal only' as const,
    certified: false as const,
    liveAllowed: false as const,
    notVerified: [
      'deployed revision and hosted runtime', 'prospective PAPER soak',
      'independent watchdog delivery and recovery', 'external venue parity and settlement',
      'strategy qualification and LIVE authorization',
      'authoritative PostgreSQL writer cutover and full financial replay parity (F2)',
      'physical PostgreSQL point-in-time recovery (T10)',
      'restart-safe hosted runtime and durable tick dispatch (R1/R2)',
      'complete TITAN Gate 2 fault-injection and independent REFLEX qualification (T40/T66)',
    ] as const,
  };
}
