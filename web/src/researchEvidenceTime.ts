/** Conservative display validity: delayed replies and wall-clock skew can only shorten
 * a server-declared evidence window. Never use a client clock to renew evidence. */
export function researchEvidenceRemainingMs(observedAt: number, expiresAt: number, maxAgeMs: number,
  serverAsOf: number | undefined, requestedAt: number | null, now: number, monotonicNow: number): number {
  if (!Number.isSafeInteger(observedAt) || !Number.isSafeInteger(expiresAt) ||
      serverAsOf === undefined || !Number.isSafeInteger(serverAsOf) || serverAsOf < observedAt ||
      requestedAt === null || !Number.isFinite(requestedAt) || !Number.isFinite(monotonicNow) ||
      monotonicNow < requestedAt || !Number.isSafeInteger(now) || now < observedAt ||
      expiresAt - observedAt > maxAgeMs) return 0;
  return Math.max(0, Math.min(expiresAt - now,
    expiresAt - serverAsOf - (monotonicNow - requestedAt)));
}
