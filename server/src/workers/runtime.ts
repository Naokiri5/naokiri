import { WORKERS } from './registry.js';
import { workerTaskBinding, workerTaskKey } from './taskPolicy.js';
import { WorkerLaneScheduler } from './laneScheduler.js';
import { freezeWorkerContext, workerContextHash } from '../market/workerContext.js';
import type { WorkerContext, WorkerDef, WorkerResult } from './types.js';
import { EVIDENCE_SCHEMA_VERSION, type SignedPacket } from '../qci/schemas.js';
import { sign } from '../core/signing.js';
import { uid, iso } from '../core/util.js';
import { run, get, tx } from '../db/db.js';
import { record } from '../core/latency.js';

/** Bounded elastic worker pool (Part 29.2): fixed concurrency, per-worker deadline, failures ⇒ ABSTAIN. */
export const POOL = { concurrency: 16, deadlineMs: 250, quarantineAfterFailures: 5 };
const failures = new Map<string, number>();
export const quarantined = new Set<string>();

export function isApplicable(w: WorkerDef, ctx: WorkerContext) {
  return workerTaskBinding(w, ctx) !== 'EXCLUDED';
}

type WorkerOutcome = SignedPacket | { failed: string; worker_id: string };
const scheduler = new WorkerLaneScheduler(POOL.concurrency, 6, 256);
const inFlight = new Map<string, Promise<WorkerOutcome>>();

function signedResult(w: WorkerDef, ctx: WorkerContext, hash: string, taskKey: string, res: WorkerResult, ms: number): SignedPacket {
  const veto = !!(w.canVeto && res.veto);
  if (veto && res.stance !== 'OPPOSE') throw new Error('INVALID_VETO');
  const evidenceClass: 'SAFETY_VETO' | 'PREDICTIVE' | 'POLICY' = veto ? 'SAFETY_VETO' : w.policy.allowedEvidenceClasses.includes('PREDICTIVE') ? 'PREDICTIVE' : 'POLICY';
  if (!w.policy.allowedEvidenceClasses.includes(evidenceClass)) throw new Error('INVALID_EVIDENCE_CLASS');
  const ageMs = ctx.quality.quoteAgeMs;
  const now = Date.now();
  const captured = ctx.candidate.createdAt;
  if (!Number.isSafeInteger(captured) || captured <= 0 || captured > now || now >= captured + w.policy.maxEvidenceAgeMs)
    throw new Error('STALE_CONTEXT');
  const packet = {
    schema_version: EVIDENCE_SCHEMA_VERSION, packet_id: uid('ev'), event_id: ctx.candidate.eventId, candidate_id: ctx.candidate.id,
    instrument_id: ctx.candidate.instrumentId, venue_or_chain: ctx.candidate.venue, worker_id: w.id, worker_version: w.version,
    context_hash: hash, task_key: taskKey, policy_version: w.policy.policyVersion, evidence_class: evidenceClass,
    model_or_algorithm_version: `${w.id}@${w.version}`, analysis_timestamp: iso(now), expires_at: iso(captured + w.policy.maxEvidenceAgeMs),
    source_ids: w.sourceIds, source_freshness_ms: ageMs == null || !Number.isFinite(ageMs) || ageMs < 0 ? null : Math.round(ageMs + now - captured),
    stance: res.stance, evidence_domain: w.domain, dependency_group: w.dependencyGroup, features: sanitize(res.features),
    confidence: 'NOT_CALIBRATED' as const, uncertainty_notes: res.stance === 'ABSTAIN' ? res.reasons.slice(0, 3) : [],
    invalidation_conditions: [ctx.candidate.signal.invalidation],
    reason_codes: res.reasons.slice(0, 10).map((r) => r.slice(0, 300)), veto, latency_ms: Math.round(ms * 1000) / 1000, trace_id: ctx.candidate.traceId,
  };
  return { packet, sig: sign(packet) };
}
// Only faults attributable to the worker itself count toward quarantine. Capacity and context
// outcomes (QUEUE_FULL, STALE_CONTEXT, COLD_LANE) still produce no evidence for this pass, but
// must not accumulate into an owner-only quarantine that halts autonomous PAPER operation.
const QUARANTINE_REASONS = new Set(['DEADLINE', 'EXCEPTION']);
function failure(w: WorkerDef, reason: string): WorkerOutcome {
  if (QUARANTINE_REASONS.has(reason)) {
    const n = (failures.get(w.id) ?? 0) + 1; failures.set(w.id, n);
    if (!w.mandatory && n >= POOL.quarantineAfterFailures) quarantined.add(w.id);
  }
  bumpStat(w.id, 'failed');
  return { failed: reason, worker_id: w.id };
}
function runOne(w: WorkerDef, ctx: WorkerContext, hash: string): Promise<WorkerOutcome> {
  const key = workerTaskKey(w, ctx, hash);
  const prior = inFlight.get(key);
  if (prior) return prior;
  if (w.capability === 'PROVIDER_BLOCKED') {
    // Diagnostic abstention only; do not run disabled providers or consume a queue slot.
    try {
      const result = signedResult(w, ctx, hash, key, { stance: 'ABSTAIN', features: {}, reasons: ['PROVIDER_BLOCKED'] }, 0);
      bumpStat(w.id, 'abstain');
      return Promise.resolve(result);
    } catch { return Promise.resolve(failure(w, 'STALE_CONTEXT')); }
  }
  const lane = w.policy.computeLane;
  if (lane === 'COLD') return Promise.resolve(failure(w, 'COLD_LANE'));
  const pending = scheduler.schedule(lane, () => {
    const t0 = performance.now();
    const res = w.evaluate(ctx);
    const ms = performance.now() - t0;
    record('qci.worker.compute', ms);
    // Existing evaluators are synchronous: never claim timeout can interrupt them.
    // Late results cannot support entry, even if event-loop timers could not fire.
    if (ms > w.policy.computeBudgetMs) return failure(w, 'DEADLINE');
    const signed = signedResult(w, ctx, hash, key, res, ms);
    failures.set(w.id, 0);
    bumpStat(w.id, res.stance === 'SUPPORT' ? 'support' : res.stance === 'OPPOSE' ? 'oppose' : 'abstain');
    return signed;
  }).catch((e: unknown) => failure(w, e instanceof Error && e.message === 'QUEUE_FULL' ? 'QUEUE_FULL' : 'EXCEPTION'))
    .finally(() => { inFlight.delete(key); });
  inFlight.set(key, pending);
  return pending;
}
function sanitize(f: WorkerResult['features']) {
  const o: Record<string, number | string | boolean | null> = {};
  for (const [k, v] of Object.entries(f)) o[k] = typeof v === 'number' && !Number.isFinite(v) ? null : v;
  return o;
}

export async function dispatch(input: WorkerContext) {
  const ctx = freezeWorkerContext(input);
  const hash = workerContextHash(ctx);
  const eligible = WORKERS.filter((w) => isApplicable(w, ctx));
  // Mandatory checks run first and are never excluded by a stale quarantine entry.
  const mandatory = eligible.filter(w => workerTaskBinding(w, ctx) === 'MANDATORY');
  for (const worker of mandatory) quarantined.delete(worker.id);
  const active = [...mandatory, ...eligible.filter(w => workerTaskBinding(w, ctx) !== 'MANDATORY' && !quarantined.has(w.id))];
  const results = await Promise.all(active.map(w => runOne(w, ctx, hash)));
  return { eligible: eligible.length, quarantined: eligible.length - active.length, results };
}

type Col = 'support' | 'oppose' | 'abstain' | 'failed';
const pendingStats = new Map<string, Record<Col, number>>();
function bumpStat(id: string, col: Col) {
  const s = pendingStats.get(id) ?? { support: 0, oppose: 0, abstain: 0, failed: 0 }; s[col]++; pendingStats.set(id, s);
}
/** Flushed off the hot path (Part 33: no DB waits inside worker evaluation). */
export function flushWorkerStats() {
  if (!pendingStats.size) return;
  try {
    tx(() => { for (const [id, s] of pendingStats) {
      if (!get('SELECT 1 FROM worker_stats WHERE worker_id=?', id)) run('INSERT INTO worker_stats(worker_id, updated_at) VALUES (?,?)', id, Date.now());
      run('UPDATE worker_stats SET support=support+?, oppose=oppose+?, abstain=abstain+?, failed=failed+?, updated_at=? WHERE worker_id=?', s.support, s.oppose, s.abstain, s.failed, Date.now(), id);
    } });
    pendingStats.clear();
  } catch { /* best-effort stats */ }
}
export function releaseQuarantine(actor: string, id: string) {
  if (actor !== 'owner') throw new Error('only the owner may release a quarantined worker');
  quarantined.delete(id); failures.set(id, 0);
}
