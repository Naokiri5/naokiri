/** BrainOS 7.1 internal cognitive processes. No order, risk or permission authority.
 * FAST/DEEP are the only trading minds; protection and learning are lifecycle responsibilities.
 */
export interface AutonomicObservation {
  now: number;
  monitorAt: number;
  monitorMaxAgeMs: number;
  monitorFailing: boolean;
  eventLoopUtilization: number;
}
export function assessAutonomicProtection(o: AutonomicObservation) {
  const validTime = Number.isSafeInteger(o.now) && o.now > 0 &&
    Number.isSafeInteger(o.monitorAt) && o.monitorAt > 0 && o.monitorAt <= o.now &&
    Number.isFinite(o.monitorMaxAgeMs) && o.monitorMaxAgeMs > 0;
  const protectionOverdue = !validTime || o.monitorFailing ||
    o.now - o.monitorAt > o.monitorMaxAgeMs;
  const overloaded = !Number.isFinite(o.eventLoopUtilization) ||
    o.eventLoopUtilization < 0 || o.eventLoopUtilization > 0.8;
  const reason = protectionOverdue ? 'Protection needs attention' :
    overloaded ? 'Event loop is busy' : null;
  return Object.freeze({
    status: reason ? 'DEFERRED' as const : 'OBSERVED' as const,
    researchAllowed: reason === null, reason, observedAt: o.now,
    tradingAuthority: false as const,
  });
}

export interface LearningEvidence {
  observedAt: number;
  recentPaperClosedCount: number;
  latestPaperClosedAt: number | null;
  recentOwnerReportedOutcomes: number;
}
export function summarizeLearningEvidence(e: LearningEvidence) {
  const valid = Number.isSafeInteger(e.observedAt) && e.observedAt > 0 &&
    Number.isSafeInteger(e.recentPaperClosedCount) && e.recentPaperClosedCount >= 0 &&
    e.recentPaperClosedCount <= 100 &&
    Number.isSafeInteger(e.recentOwnerReportedOutcomes) && e.recentOwnerReportedOutcomes >= 0 &&
    e.recentOwnerReportedOutcomes <= 100 &&
    (e.recentPaperClosedCount === 0 ? e.latestPaperClosedAt === null :
      e.latestPaperClosedAt !== null && Number.isSafeInteger(e.latestPaperClosedAt) &&
      e.latestPaperClosedAt > 0 && e.latestPaperClosedAt <= e.observedAt);
  if (!valid) throw new Error('INVALID_INTERNAL_LEARNING_EVIDENCE');
  return Object.freeze({
    ...e,
    status: e.recentPaperClosedCount || e.recentOwnerReportedOutcomes
      ? 'REVIEW_EVIDENCE_ONLY' as const : 'WAITING_FOR_OUTCOMES' as const,
    provenance: 'PAPER_RECORDS_AND_OWNER_REPORTED_FORECASTS_NOT_INDEPENDENTLY_VERIFIED' as const,
    calibrationScore: null, automaticPromotion: false as const, tradingAuthority: false as const,
  });
}

type Protection = ReturnType<typeof assessAutonomicProtection>;
type Learning = ReturnType<typeof summarizeLearningEvidence>;
// The diagnostic deadline belongs to the monitor sample, not the later read/refresh.
let protection: { observation: Protection; monitorAt: number; monitorMaxAgeMs: number } | null = null;
let learning: Learning | null = null;

export const REFLECTION_STALL_AFTER_MS = 60_000;
type LearningAttempt = Readonly<{ startedAt: number }>;
type LearningState = 'IDLE' | 'RUNNING' | 'STALLED' | 'FAILED' | 'DEFERRED' | 'COMPLETED' | 'STALE';
let attempt: LearningAttempt | null = null;
let learningState: LearningState = 'IDLE';
let learningStateAt: number | null = null;
const validClock = (at: number) => Number.isSafeInteger(at) && at > 0;

export function recordAutonomicObservation(o: AutonomicObservation) {
  const observation = assessAutonomicProtection(o);
  protection = { observation, monitorAt: o.monitorAt, monitorMaxAgeMs: o.monitorMaxAgeMs };
  return observation;
}

/** A process-local evidence attempt, never a scheduler or a financial capability.
 * The actual background lane retains its in-flight guard even after a stall.
 */
export function beginLearningCycle(now: number): LearningAttempt | null {
  if (attempt || !validClock(now)) return null;
  learning = null;
  attempt = Object.freeze({ startedAt: now });
  learningState = 'RUNNING';
  learningStateAt = now;
  return attempt;
}

export function completeLearningCycle(token: LearningAttempt, e: LearningEvidence): boolean {
  if (attempt !== token) return false; // old generation or duplicate completion
  if (!validClock(e.observedAt) || e.observedAt < token.startedAt)
    throw new Error('INVALID_INTERNAL_LEARNING_TIME');
  const result = summarizeLearningEvidence(e);
  learning = result;
  attempt = null;
  learningState = 'COMPLETED';
  learningStateAt = e.observedAt;
  return true;
}

export function failLearningCycle(token: LearningAttempt, now: number): boolean {
  if (attempt !== token) return false;
  attempt = null;
  learning = null;
  learningState = 'FAILED';
  learningStateAt = validClock(now) && now >= token.startedAt ? now : token.startedAt;
  return true;
}

export function deferLearningCycle(now: number, token?: LearningAttempt) {
  if (attempt !== (token ?? null)) return;
  if (!validClock(now) || (token && now < token.startedAt)) {
    if (token) failLearningCycle(token, now);
    return;
  }
  attempt = null;
  learning = null;
  learningState = 'DEFERRED';
  learningStateAt = now;
}

export function resetInternalProcesses() {
  protection = null; learning = null; attempt = null;
  learningState = 'IDLE'; learningStateAt = null;
}

export function internalProcessOverview(now: number, maxAgeMs: number) {
  const fresh = (at: number) => validClock(now) && Number.isFinite(maxAgeMs) &&
    maxAgeMs > 0 && validClock(at) && at <= now && now - at <= maxAgeMs;
  // A later research sample cannot extend a healthy protection observation past
  // the canonical monitor's deadline, even when the enclosing view has a longer TTL.
  const currentProtection = protection && fresh(protection.observation.observedAt) &&
    (!protection.observation.researchAllowed || (protection.monitorAt <= now &&
      now - protection.monitorAt <= protection.monitorMaxAgeMs)) ? protection.observation : null;
  const observation = learning && fresh(learning.observedAt) ? learning : null;
  let state: LearningState = learningState;
  if (!validClock(now) || (learningStateAt !== null && learningStateAt > now)) state = 'STALE';
  else if (attempt && now - attempt.startedAt >= REFLECTION_STALL_AFTER_MS) state = 'STALLED';
  else if (state === 'COMPLETED' && !observation) state = 'STALE';
  return {
    pathways: ['FAST', 'DEEP'] as const,
    autonomicProtection: { activation: 'AUTOMATIC' as const, observation: currentProtection },
    continuousLearning: { activation: 'AUTOMATIC' as const, observation: state === 'COMPLETED' ? observation : null,
      state, stateAt: learningStateAt },
    tradingAuthority: false as const,
    note: 'Internal evidence only; canonical protection, settlement and strategy review remain authoritative.',
  };
}
