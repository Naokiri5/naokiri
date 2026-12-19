import { CONSENSUS_VALIDITY_MS, SignedPacket, type EvidencePacket, type ConsensusRecord, type ConsensusState } from './schemas.js';
import { verify } from '../core/signing.js';
import { DOMAINS, REQUIRED_DOMAINS, WORKERS } from '../workers/registry.js';
import { dispatch, flushWorkerStats, isApplicable } from '../workers/runtime.js';
import { workerTaskKey, workerTaskBinding } from '../workers/taskPolicy.js';
import { freezeWorkerContext, workerContextHash } from '../market/workerContext.js';
import { QUALITY_LIMITS } from '../market/quality.js';
import { INTERVAL_MS, type Interval } from '../market/types.js';
import { challengePanel } from './challenge.js';
import { discountSupport, storedSupportDiscounts, type StoredSupportDiscounts } from './supportDiscount.js';
import type { WorkerContext } from '../workers/types.js';
import { uid, iso } from '../core/util.js';
import { record } from '../core/latency.js';
import { commitConsensus } from './committedEvidence.js';

/**
 * Part 29 L3 consensus coordinator. Not a majority vote:
 *  - packets authenticated (HMAC), schema-validated, replay-checked, candidate-scoped;
 *  - same dependency group ⇒ one vote (mean stance); each domain capped at its weight;
 *  - quorum needs response ratio, every required domain AND a decisive scoped packet for every applicable mandatory worker;
 *  - any veto ⇒ VETOED; critical challenge ⇒ VETOED; timeouts are ABSTAIN.
 * Thresholds are research defaults, NOT calibrated — labeled as such in every record.
 */
export const QCI_POLICY = Object.freeze({ supportThreshold: 0.5, maxOpposition: 0.25, minResponseRatio: 0.6, validityMs: CONSENSUS_VALIDITY_MS, minPredictiveGroups: 2, minPredictiveDomains: 2 });
export const OPPOSITION_DOMAIN_WEIGHTS: Readonly<Record<string, number>> = Object.freeze({ trend: 0.16, momentum: 0.1, volatility: 0.08, flow: 0.1, liquidity: 0.12, structure: 0.1, regime: 0.1, news: 0.06, onchain: 0.04, risk: 0.08, execution: 0.06 });
export const DOMAIN_WEIGHTS: Readonly<Record<string, number>> = Object.freeze({ ...OPPOSITION_DOMAIN_WEIGHTS, risk: 0, execution: 0 });
const COORDINATOR_VERSION = 'qci-coordinator@1.5.1';
const workerById = new Map(WORKERS.map(w => [w.id, w]));
const predictiveDomain = (domain: string) => domain !== 'risk' && domain !== 'execution';
const seen = new Set<string>(); // replay protection
const SEEN_MAX = 200_000;

export function validatePacket(raw: unknown, candidateId: string, nowTs = Date.now()): EvidencePacket | string {
  const p = SignedPacket.safeParse(raw);
  if (!p.success) return 'SCHEMA_INVALID';
  if (!verify(p.data.packet, p.data.sig)) return 'SIGNATURE_INVALID';
  if (p.data.packet.candidate_id !== candidateId) return 'SCOPE_MISMATCH';
  const analyzedAt = Date.parse(p.data.packet.analysis_timestamp);
  if (!Number.isSafeInteger(nowTs) || nowTs <= 0 || !Number.isSafeInteger(analyzedAt) || analyzedAt <= 0) return 'EVIDENCE_CLOCK_INVALID';
  if (analyzedAt > nowTs) return 'EVIDENCE_FUTURE';
  if (nowTs - analyzedAt >= QCI_POLICY.validityMs) return 'EVIDENCE_EXPIRED';
  if (p.data.packet.expires_at !== undefined) {
    const expires = Date.parse(p.data.packet.expires_at);
    if (!Number.isSafeInteger(expires) || expires <= analyzedAt || expires - analyzedAt > QCI_POLICY.validityMs) return 'EVIDENCE_CLOCK_INVALID';
    if (nowTs >= expires) return 'EVIDENCE_EXPIRED';
  }
  if (seen.has(p.data.packet.packet_id)) return 'REPLAY';
  seen.add(p.data.packet.packet_id); if (seen.size > SEEN_MAX) seen.clear();
  return p.data.packet;
}

export function aggregate(packets: EvidencePacket[], applicableDomains: Set<string>) {
  const byDomain = new Map<string, Map<string, EvidencePacket[]>>();
  for (const p of packets) {
    const d = byDomain.get(p.evidence_domain) ?? new Map(); byDomain.set(p.evidence_domain, d);
    const g = d.get(p.dependency_group) ?? []; g.push(p); d.set(p.dependency_group, g);
  }
  let ws = 0, wo = 0, wTotal = 0; let groups = 0;
  const supportingGroups = new Set<string>(), supportingDomains = new Set<string>();
  const isPredictive = (p: EvidencePacket) => predictiveDomain(p.evidence_domain) &&
    (p.evidence_class === 'PREDICTIVE' || (p.evidence_class === undefined && workerById.get(p.worker_id)?.capability !== 'CONSTANT_RULE' && workerById.get(p.worker_id)?.capability !== 'PROVIDER_BLOCKED'));
  const domains: ConsensusRecord['domains'] = [];
  for (const dom of DOMAINS) {
    if (!applicableDomains.has(dom)) continue;
    const weight = OPPOSITION_DOMAIN_WEIGHTS[dom]; wTotal += weight;
    const gm: Map<string, EvidencePacket[]> = byDomain.get(dom) ?? new Map();
    let s = 0, o = 0, a = 0; const groupScores: number[] = []; const opposingFractions: number[] = [];
    for (const [group, ps] of gm) {
      groups++;
      // Policy checks are still mandatory and their dissent is retained, but
      // a passing risk/execution rule is not independent predictive evidence.
      const voting = ps.filter(p => p.stance === 'OPPOSE' || (p.stance === 'SUPPORT' && isPredictive(p)));
      const predictive = ps.filter(p => isPredictive(p) && p.stance !== 'ABSTAIN');
      if (predictive.filter(p => p.stance === 'SUPPORT').length > predictive.length / 2) {
        supportingGroups.add(group); supportingDomains.add(dom);
      }
      s += ps.filter((p) => p.stance === 'SUPPORT').length; o += ps.filter((p) => p.stance === 'OPPOSE').length; a += ps.filter((p) => p.stance === 'ABSTAIN').length;
      if (voting.length) {
        const oppose = voting.filter(p => p.stance === 'OPPOSE').length / voting.length;
        groupScores.push(1 - 2 * oppose);
        opposingFractions.push(oppose);
      }
    }
    const score = groupScores.length ? groupScores.reduce((x, y) => x + y, 0) / groupScores.length : null;
    if (score != null) {
      // Keep the incumbent net-positive support (never increase conviction).
      // Dissent is independently capped at the same domain weight: correlated
      // SUPPORT packets cannot erase an opposing group or mixed group.
      if (predictiveDomain(dom)) ws += weight * Math.max(0, score);
      wo += weight * opposingFractions.reduce((sum, fraction) => sum + fraction, 0) / opposingFractions.length;
    }
    domains.push({ domain: dom, groups: gm.size, support: s, oppose: o, abstain: a, score, weight: predictiveDomain(dom) ? weight : 0, required: REQUIRED_DOMAINS.includes(dom as any) });
  }
  // Do not magnify conviction by omitting an absent domain. Preserve the
  // incumbent full CEX denominator (including risk/execution budget).
  const fullCexWeight = DOMAINS.filter(d => d !== 'onchain').reduce((sum, d) => sum + OPPOSITION_DOMAIN_WEIGHTS[d], 0);
  wTotal = Math.max(fullCexWeight, wTotal);
  return { domains, weightedSupport: ws / wTotal, weightedOpposition: wo / wTotal, groups,
    predictiveGroups: supportingGroups.size, predictiveDomains: supportingDomains.size };
}

export async function runConsensus(input: WorkerContext): Promise<ConsensusRecord> {
  const { record: rec, packets } = await assembleConsensus(input);
  rec.commit_receipt = commitConsensus(rec, packets);
  return rec;
}

/** What consensus reads from or records to its store; the SQLite defaults are the incumbent behaviour. */
export interface ConsensusStore {
  supportDiscounts: StoredSupportDiscounts | null;
  /** Best-effort worker telemetry flush. */
  flushStats: () => void;
}

/**
 * The consensus record and its signed packets, not yet committed. The caller commits them to its store
 * (runConsensus: SQLite; qci/postgresCommittedEvidence.ts: PostgreSQL) and sets the receipt.
 */
export async function assembleConsensus(input: WorkerContext, store?: ConsensusStore): Promise<{ record: ConsensusRecord; packets: EvidencePacket[] }> {
  const t0 = performance.now();
  const ctx = freezeWorkerContext(input);
  const contextHash = workerContextHash(ctx);
  const { eligible, quarantined, results } = await dispatch(ctx);
  const created = Date.now();
  const expected = new Map(WORKERS.filter(w => isApplicable(w, ctx)).map(w => [w.id, w]));
  const responded = new Set<string>();
  const packets: EvidencePacket[] = []; let failed = 0; let rejected = 0;
  for (const r of results) {
    if ('failed' in r) { failed++; continue; }
    const v = validatePacket(r, ctx.candidate.id, created);
    if (typeof v === 'string') { rejected++; continue; }
    // A valid HMAC alone does not prove the packet came from the applicable canonical
    // worker/version for this particular event. Count each worker at most once.
    const w = expected.get(v.worker_id);
    if (!w || v.worker_version !== w.version || v.evidence_domain !== w.domain || v.dependency_group !== w.dependencyGroup ||
        v.instrument_id !== ctx.candidate.instrumentId || v.event_id !== ctx.candidate.eventId ||
        v.venue_or_chain !== ctx.candidate.venue || v.trace_id !== ctx.candidate.traceId || responded.has(w.id) ||
        v.context_hash !== contextHash || v.task_key !== workerTaskKey(w, ctx, contextHash) ||
        v.policy_version !== w.policy.policyVersion || !v.evidence_class ||
        !w.policy.allowedEvidenceClasses.includes(v.evidence_class) ||
        v.source_ids.length !== w.sourceIds.length || v.source_ids.some((source, i) => source !== w.sourceIds[i]) ||
        v.expires_at === undefined || Date.parse(v.expires_at) - Date.parse(v.analysis_timestamp) > w.policy.maxEvidenceAgeMs ||
        Date.parse(v.expires_at) > ctx.candidate.createdAt + w.policy.maxEvidenceAgeMs ||
        (v.veto && (!w.canVeto || v.stance !== 'OPPOSE' || v.evidence_class !== 'SAFETY_VETO')) ||
        (v.evidence_class === 'SAFETY_VETO' && !v.veto) ||
        (w.capability === 'PROVIDER_BLOCKED' && v.stance !== 'ABSTAIN')) {
      rejected++; continue;
    }
    responded.add(w.id);
    packets.push(v);
  }
  const applicable = new Set(DOMAINS.filter((d) => d !== 'onchain' || ctx.candidate.market === 'crypto-dex'));
  // Measured-unreliable SUPPORT is scored as ABSTAIN on a copy; vetoes, challenge and storage use the signed originals.
  const { scored, discounted } = discountSupport(packets, store ? store.supportDiscounts : storedSupportDiscounts());
  const agg = aggregate(scored, applicable);
  const challenge = challengePanel(ctx, packets);
  const responding = packets.filter((p) => p.stance !== 'ABSTAIN').length;
  const abstaining = packets.length - responding;
  const vetoes = packets.filter((p) => p.veto).map((p) => ({ worker_id: p.worker_id, reasons: p.reason_codes }));
  const missingRequired = agg.domains.filter((d) => d.required && (d.support + d.oppose) === 0).map((d) => d.domain);
  const decisive = new Set(packets.filter(p => p.stance !== 'ABSTAIN').map(p => p.worker_id));
  const missingMandatory = [...expected.values()].filter(w => workerTaskBinding(w, ctx) === 'MANDATORY' && !decisive.has(w.id))
    .map(w => `mandatory worker without decisive evidence: ${w.id}`);
  const mandatoryOpposition = packets.filter(p => p.stance === 'OPPOSE' && expected.get(p.worker_id)?.mandatory)
    .map(p => `mandatory worker opposing entry: ${p.worker_id}`);
  const lacksIndependentSupport = agg.predictiveGroups < QCI_POLICY.minPredictiveGroups ||
    agg.predictiveDomains < QCI_POLICY.minPredictiveDomains;
  const elapsed = created - ctx.candidate.createdAt;
  const freshAtConsensus = (age: number | null | undefined, max: number) =>
    age != null && Number.isFinite(age) && age >= 0 && Number.isSafeInteger(elapsed) &&
    elapsed >= 0 && age + elapsed <= max;
  const staleQuoteBook = !freshAtConsensus(ctx.quality.quoteAgeMs, QUALITY_LIMITS.maxQuoteAgeMs) ||
    !freshAtConsensus(ctx.quality.bookAgeMs, QUALITY_LIMITS.maxBookAgeMs);
  // The scanner's primary quality assessment is always 1h. Use the same closed-bar
  // freshness limit as validateCandles (two interval durations), not quote freshness.
  const staleCandles = new Set<string>();
  const checkCandles = (frame: string, interval: Interval, age: number | null | undefined) => {
    if (!freshAtConsensus(age, 2 * INTERVAL_MS[interval])) staleCandles.add(frame);
  };
  checkCandles('1h', '1h', ctx.quality.candleAgeMs);
  // Additional frames that were actually supplied to workers must remain fresh too.
  // Missing optional frames are already withheld by the scanner; don't require them.
  // Legacy primary-only contexts can rely on quality; a supplied secondary frame
  // without its own capture-age attestation must fail closed even if the whole map is absent.
  for (const interval of ['15m', '1h', '4h'] as const) {
    if ((ctx.frameQuality || interval !== '1h') && (ctx.f[interval] || interval === ctx.candidate.interval))
      checkCandles(interval, interval, ctx.frameQuality?.[interval]?.candleAgeMs);
  }
  if (ctx.btc1h) checkCandles('btc1h', '1h', ctx.frameQuality?.btc1h?.candleAgeMs);
  if (ctx.btc4h) checkCandles('btc4h', '4h', ctx.frameQuality?.btc4h?.candleAgeMs);
  const freshnessIssues = [...(staleQuoteBook ? ['snapshot quote or book expired before consensus'] : []),
    ...[...staleCandles].map(frame => `snapshot ${frame} candles unavailable or expired before consensus`)];
  const missing = [...freshnessIssues, ...missingMandatory, ...mandatoryOpposition, ...missingRequired.map((d) => `required domain without evidence: ${d}`), ...agg.domains.filter((d) => !d.required && d.score == null).map((d) => `no evidence: ${d.domain}`)];
  const reasons: string[] = [];
  let state: ConsensusState;
  const criticalChallenges = challenge.filter((c) => c.critical);
  // A quarantined optional worker is missing, not a smaller quorum target.
  // Disabled-provider diagnostic abstentions are not a response to a real task.
  const activeExpected = [...expected.values()].filter(w => w.capability !== 'PROVIDER_BLOCKED').length;
  const respRatio = activeExpected ? packets.filter(p => expected.get(p.worker_id)?.capability !== 'PROVIDER_BLOCKED').length / activeExpected : 0;
  if (vetoes.length || criticalChallenges.length) {
    state = 'VETOED';
    vetoes.forEach((v) => reasons.push(`VETO ${v.worker_id}: ${v.reasons.join('; ')}`));
    criticalChallenges.forEach((c) => reasons.push(`CRITICAL ${c.reviewer}: ${c.findings.join('; ')}`));
  } else if (respRatio < QCI_POLICY.minResponseRatio || missingRequired.length || missingMandatory.length || mandatoryOpposition.length || lacksIndependentSupport || freshnessIssues.length) {
    state = 'NO_QUORUM';
    if (respRatio < QCI_POLICY.minResponseRatio) reasons.push(`response ratio ${(respRatio * 100).toFixed(0)}% < ${QCI_POLICY.minResponseRatio * 100}%`);
    reasons.push(...missingMandatory, ...mandatoryOpposition);
    if (lacksIndependentSupport) reasons.push('insufficient independent predictive support');
    reasons.push(...freshnessIssues);
    missingRequired.forEach((d) => reasons.push(`required domain ${d} has no non-abstaining evidence`));
  } else if (agg.weightedSupport >= QCI_POLICY.supportThreshold && agg.weightedOpposition <= QCI_POLICY.maxOpposition) {
    state = 'STRONG_CONSENSUS';
    reasons.push(`weighted support ${agg.weightedSupport.toFixed(3)} ≥ ${QCI_POLICY.supportThreshold}`, `weighted opposition ${agg.weightedOpposition.toFixed(3)} ≤ ${QCI_POLICY.maxOpposition}`);
  } else {
    state = 'MIXED_CONSENSUS';
    reasons.push(`weighted support ${agg.weightedSupport.toFixed(3)}, opposition ${agg.weightedOpposition.toFixed(3)}`);
  }
  if (discounted.length) reasons.push(`support discounted (measured below base win rate): ${discounted.map((d) => d.worker_id).join(', ')}`);
  const ms = performance.now() - t0; record('qci.consensus', ms);
  (store?.flushStats ?? flushWorkerStats)();
  // Do not extend a packet's evidence lifetime merely by aggregating it in a new record.
  const expires = packets.reduce((earliest, p) => Math.min(earliest,
    p.expires_at ? Date.parse(p.expires_at) : Date.parse(p.analysis_timestamp) + QCI_POLICY.validityMs), created + QCI_POLICY.validityMs);
  const rec: ConsensusRecord = {
    schema_version: '1.0', consensus_id: uid('qci'), candidate_id: ctx.candidate.id, event_id: ctx.candidate.eventId, instrument_id: ctx.candidate.instrumentId,
    strategy_id: ctx.candidate.strategyId, strategy_version: ctx.candidate.strategyVersion, context_hash: contextHash,
    ...(ctx.memorySnapshotId ? { memory_snapshot_id: ctx.memorySnapshotId } : {}), state, reason_codes: reasons, created_at: iso(created), expires_at: iso(expires), analysis_ms: Math.round(ms * 100) / 100,
    method: { id: 'domain-capped-weighted-v4', support_threshold: QCI_POLICY.supportThreshold, max_opposition: QCI_POLICY.maxOpposition, min_response_ratio: QCI_POLICY.minResponseRatio, calibration: 'NOT_CALIBRATED' },
    workers: { eligible, responding, abstaining, failed, quarantined, rejected_packets: rejected },
    domains: agg.domains, dependency_groups: agg.groups, weighted_support: round3(agg.weightedSupport), weighted_opposition: round3(agg.weightedOpposition),
    vetoes, challenge, support_discounts: discounted, missing_inputs: missing, coordinator_version: COORDINATOR_VERSION, trace_id: ctx.candidate.traceId,
  };
  return { record: rec, packets };
}
export const isExpired = (r: ConsensusRecord, nowTs = Date.now()) => {
  const created = Date.parse(r.created_at), expires = Date.parse(r.expires_at);
  return !Number.isSafeInteger(nowTs) || nowTs <= 0 || !Number.isSafeInteger(created) || created <= 0 || created > nowTs ||
    !Number.isSafeInteger(expires) || expires <= nowTs || expires <= created || expires - created > QCI_POLICY.validityMs;
};
const round3 = (x: number) => Math.round(x * 1000) / 1000;
