import { verifyAuditChain } from '../core/audit.js';
import { MAX_EXEC_BOOK_AGE_MS } from '../market/quality.js';

export const PAPER_SOAK_ACTION = 'qa.paper_soak.observation.v1';
export const PAPER_SOAK_ACTOR = 'engine';
export const PAPER_SOAK_MS = 14 * 24 * 60 * 60_000;
export const SOAK_CLOSED_TRADE_TARGET = 50;
export const PAPER_SOAK_MAX_GAP_MS = 45 * 60_000;
export const MAX_INTEGRITY_SAMPLE_AGE_MS = 60_000;
export const PAPER_SOAK_REVISION = /^[a-f0-9]{40}$/;

export interface PaperSoakObservation {
  revision: string;
  sessionVersion: number;
  sessionStartedAt: number;
  mandateExpiresAt: number;
  leaseEpoch: number;
  integrityCheckedAt: number;
  protectionAttempt: number | null;
  protectionFinishedAt: number | null;
  protectionMaxAgeMs: number;
  healthy: boolean;
}
export interface PaperSoakAuditRow {
  id: number; ts: number; actor: string; action: string;
  detail: string | null; prev_hash: string | null; hash: string;
}
const positiveInteger = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

/** Shared strict decoder; callers still must verify provenance, time and scope before using a sample. */
export function parseObservation(raw: string | null): PaperSoakObservation {
  const o: unknown = JSON.parse(raw ?? '');
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('invalid observation');
  const p = o as Record<string, unknown>;
  if (typeof p.revision !== 'string' || !PAPER_SOAK_REVISION.test(p.revision) ||
      ![p.sessionVersion, p.sessionStartedAt, p.mandateExpiresAt, p.leaseEpoch,
        p.integrityCheckedAt, p.protectionMaxAgeMs].every(positiveInteger) ||
      !(p.protectionAttempt === null || positiveInteger(p.protectionAttempt)) ||
      !(p.protectionFinishedAt === null || positiveInteger(p.protectionFinishedAt)) ||
      typeof p.healthy !== 'boolean' || (p.protectionMaxAgeMs as number) > MAX_EXEC_BOOK_AGE_MS) throw new Error('invalid observation fields');
  return p as unknown as PaperSoakObservation;
}

/** Candidate evidence from actual stored audit observations, not independent certification.
 * Even a complete sampled window cannot prove uninterrupted operation, venue settlement,
 * historical replay, full-run latency, external fault drills, or verified deployed code.
 */
export function evaluatePaperSoak(rows: readonly PaperSoakAuditRow[], expectedRevision: string, sessionVersion: number, now = Date.now()) {
  const base = { schema: 'mia.paper-soak.observations.v1', certified: false as const, liveAllowed: false as const,
    expectedRevision, sessionVersion };
  const fail = (reason: string) => ({ ...base, observationWindowComplete: false, reason });
  if (!PAPER_SOAK_REVISION.test(expectedRevision) || !positiveInteger(sessionVersion) || !positiveInteger(now)) return fail('invalid revision, session or clock');
  if (rows.some((row, i) => !positiveInteger(row.id) || (i > 0 && row.id <= rows[i - 1].id)) || !verifyAuditChain([...rows]).ok) return fail('audit chain mismatch');
  let first: { at: number; data: PaperSoakObservation } | undefined;
  let last: typeof first;
  let samples = 0;
  for (const row of rows) {
    if (row.action !== PAPER_SOAK_ACTION) continue;
    let p: PaperSoakObservation;
    try { p = parseObservation(row.detail); } catch { return fail('malformed soak audit observation'); }
    if (p.sessionVersion !== sessionVersion) continue;
    if (row.actor !== PAPER_SOAK_ACTOR || !positiveInteger(row.ts) || row.ts > now ||
        p.revision !== expectedRevision || !p.healthy ||
        row.ts < p.sessionStartedAt || row.ts >= p.mandateExpiresAt ||
        p.integrityCheckedAt < p.sessionStartedAt || p.integrityCheckedAt > row.ts ||
        row.ts - p.integrityCheckedAt > MAX_INTEGRITY_SAMPLE_AGE_MS ||
        p.protectionAttempt === null || p.protectionFinishedAt === null ||
        p.protectionFinishedAt < p.sessionStartedAt || p.protectionFinishedAt > row.ts || row.ts - p.protectionFinishedAt > p.protectionMaxAgeMs)
      return fail('unhealthy, stale, future, or mismatched observation');
    if (!first) {
      if (row.ts - p.sessionStartedAt > PAPER_SOAK_MAX_GAP_MS) return fail('missing beginning of prospective session');
      first = { at: row.ts, data: p };
    }
    if (p.sessionStartedAt !== first.data.sessionStartedAt || p.mandateExpiresAt !== first.data.mandateExpiresAt ||
        p.leaseEpoch !== first.data.leaseEpoch || p.protectionMaxAgeMs !== first.data.protectionMaxAgeMs)
      return fail('session, fence or protection cadence changed');
    if (last && (row.ts <= last.at || row.ts - last.at > PAPER_SOAK_MAX_GAP_MS ||
        p.integrityCheckedAt <= last.data.integrityCheckedAt ||
        p.protectionAttempt <= last.data.protectionAttempt! ||
        p.protectionFinishedAt <= last.data.protectionFinishedAt!)) return fail('gap, reused or regressing evidence');
    last = { at: row.ts, data: p };
    samples++;
  }
  if (!first || !last) return fail('no matching prospective observations');
  const elapsedMs = last.at - first.at;
  return { ...base, observationWindowComplete: elapsedMs >= PAPER_SOAK_MS, firstAt: first.at, lastAt: last.at,
    samples, elapsedMs, sessionStartedAt: first.data.sessionStartedAt, mandateExpiresAt: first.data.mandateExpiresAt,
    reason: elapsedMs >= PAPER_SOAK_MS
      ? 'sampled 14-day window complete; independent continuous-runtime and release certification remain required'
      : 'prospective observation window incomplete' };
}
