import { z } from 'zod';
import { canonical } from '../core/signing.js';
import { sha256 } from '../core/util.js';
import { readCapturedF02Evidence, readCapturedWorkingMemory, readVerifiedWorkerContextSnapshot } from '../ditas/memoryEvidence.js';
import { readCapturedRecall } from '../ditas/recall.js';
import { REGIMES } from '../regime/regime.js';
import { verifiedConsensusObservation, type ConsensusRow } from './committedEvidence.js';
import { CONSENSUS_VALIDITY_MS, ConsensusState, DomainEnum, EVIDENCE_SCHEMA_VERSION, EvidencePacket } from './schemas.js';

const MAX_PACKETS = 100;
const token = z.string().min(1).max(64);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const worker = EvidencePacket.shape.worker_id;
const Packet = EvidencePacket.extend({ dependency_group: token, source_ids: z.array(token).min(1).max(10) })
  .required({ context_hash: true, task_key: true, policy_version: true, evidence_class: true, expires_at: true }).strict();
type PerceptionPacket = z.infer<typeof Packet>;
const PacketList = z.object({ packets: z.array(z.unknown()).max(MAX_PACKETS) });
const Summary = z.object({
  schema_version: z.literal(EVIDENCE_SCHEMA_VERSION),
  candidate_id: token, event_id: token, instrument_id: token, strategy_id: token, strategy_version: token,
  trace_id: token, context_hash: digest, memory_snapshot_id: z.string().regex(/^snap_[a-f0-9]{64}$/),
  state: ConsensusState, created_at: z.string().datetime(), expires_at: z.string().datetime(),
  weighted_support: z.number().min(0).max(1), weighted_opposition: z.number().min(0).max(1),
  domains: z.array(z.object({
    domain: DomainEnum, required: z.boolean(), support: z.number().int().min(0).max(MAX_PACKETS),
    oppose: z.number().int().min(0).max(MAX_PACKETS), score: z.number().min(-1).max(1).nullable(),
  })).max(DomainEnum.options.length),
  support_discounts: z.array(z.object({ worker_id: worker, worker_version: z.string().max(16) })).max(MAX_PACKETS).optional(),
  missing_inputs: z.array(z.string().max(180)).max(MAX_PACKETS * 2),
});

const Context = z.object({ candidate: z.object({
  id: token, eventId: token, instrumentId: token, strategyId: token, strategyVersion: token, traceId: token,
  venue: z.string().min(1).max(32), createdAt: z.number().int().positive(), regime: z.unknown(),
  interval: z.enum(['15m', '1h', '4h']),
}) });
const Regime = z.enum(REGIMES);
const MAX_RECORD_LENGTH = 512 * 1024;
const MISSING_WORKER = /^mandatory worker without decisive evidence: (W-[A-Z]{3}-\d{2})$/;
const OPPOSING_WORKER = /^mandatory worker opposing entry: (W-[A-Z]{3}-\d{2})$/;
const STALE_INPUT = /^snapshot (?:quote or book expired|(?:15m|1h|4h|btc1h|btc4h) candles unavailable or expired) before consensus$/;

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const uniqueSorted = (values: Iterable<string>) => [...new Set(values)].sort(compare);
const unavailable = (reason: string) => ({ status: 'ABSTAIN' as const, reasons: [reason], frame: null, tradingAuthority: false as const });

export function readConsensusDetail(row: ConsensusRow) {
  let record: unknown;
  try { record = JSON.parse(row.record); } catch { return null; }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  return { ...record, perception: consensusPerception(row, record) };
}

/** Reconstruct the evidence QCI had at the original cutoff. The result carries no receipt and
 * is never written back to consensus, DITAS, or the decision used by the OMS. */
function consensusPerception(row: ConsensusRow, record: unknown) {
  if (row.record.length > MAX_RECORD_LENGTH || !PacketList.safeParse(record).success) return unavailable('PACKET_DETAIL_UNAVAILABLE');
  const observation = verifiedConsensusObservation(row, record);
  if (!observation) return unavailable('CONSENSUS_EVIDENCE_UNVERIFIED');
  if (observation.consensus.method?.id !== 'domain-capped-weighted-v4') return unavailable('CONSENSUS_METHOD_UNSUPPORTED');
  const parsed = Summary.safeParse(observation.consensus);
  if (!parsed.success) return unavailable('CONSENSUS_CONTEXT_UNAVAILABLE');
  const summary = parsed.data;
  if (summary.state === 'STRONG_CONSENSUS' && !observation.packets.length) return unavailable('PACKET_DETAIL_UNAVAILABLE');

  const snapshot = readVerifiedWorkerContextSnapshot(summary.memory_snapshot_id, summary.instrument_id, summary.context_hash);
  const context = Context.safeParse(snapshot?.context);
  const capturedAt = snapshot?.asOf;
  if (!context.success || typeof capturedAt !== 'number' || !Number.isSafeInteger(capturedAt)) return unavailable('SNAPSHOT_UNVERIFIED');
  const candidate = context.data.candidate;
  if (candidate.createdAt > capturedAt || capturedAt > row.created_at ||
      candidate.id !== summary.candidate_id || candidate.eventId !== summary.event_id ||
      candidate.instrumentId !== summary.instrument_id || candidate.traceId !== summary.trace_id ||
      candidate.strategyId !== summary.strategy_id || candidate.strategyVersion !== summary.strategy_version)
    return unavailable('SNAPSHOT_SCOPE_MISMATCH');

  const domains = new Map(summary.domains.map(domain => [domain.domain, domain]));
  if (domains.size !== summary.domains.length) return unavailable('CONSENSUS_EVIDENCE_UNVERIFIED');
  const discounts = new Map(summary.support_discounts?.map(d => [d.worker_id, d.worker_version]));
  const packets = new Set<string>(), workers = new Set<string>();
  const groups = new Map<string, { domain: PerceptionPacket['evidence_domain']; groupId: string; packets: PerceptionPacket[] }>();
  let expiresAt = row.created_at + CONSENSUS_VALIDITY_MS;
  for (const input of observation.packets) {
    const checked = Packet.safeParse(input);
    if (!checked.success) return unavailable('PACKET_UNVERIFIED');
    const p = checked.data;
    const available = Date.parse(p.analysis_timestamp), expiry = Date.parse(p.expires_at);
    if (!domains.has(p.evidence_domain) || workers.has(p.worker_id) || packets.has(p.packet_id) ||
        p.candidate_id !== summary.candidate_id || p.event_id !== summary.event_id || p.instrument_id !== summary.instrument_id ||
        p.trace_id !== summary.trace_id || p.context_hash !== summary.context_hash || p.venue_or_chain !== candidate.venue ||
        !Number.isSafeInteger(available) || available < capturedAt || available > row.created_at ||
        !Number.isSafeInteger(expiry) || expiry <= row.created_at || expiry - candidate.createdAt > CONSENSUS_VALIDITY_MS ||
        p.veto !== (p.evidence_class === 'SAFETY_VETO') || (p.veto && p.stance !== 'OPPOSE'))
      return unavailable('PACKET_UNVERIFIED');
    packets.add(p.packet_id);
    workers.add(p.worker_id);
    expiresAt = Math.min(expiresAt, expiry);
    const key = JSON.stringify([p.evidence_domain, p.dependency_group]);
    const group = groups.get(key);
    if (group) group.packets.push(p);
    else groups.set(key, { domain: p.evidence_domain, groupId: p.dependency_group, packets: [p] });
  }
  if (expiresAt !== row.expires_at) return unavailable('CONSENSUS_EXPIRY_UNVERIFIED');

  const sources = new Map<string, string[]>();
  const views = [...groups.entries()].map(([key, group]) => {
    // These are observation counts. QCI's existing capped scores are carried separately, without rescore.
    const evidence = group.packets.map(p => {
      const discounted = p.stance === 'SUPPORT' && discounts.get(p.worker_id) === p.worker_version;
      return { packetId: p.packet_id, workerId: p.worker_id, stance: p.stance, discounted, veto: p.veto,
        availableAt: new Date(p.analysis_timestamp).toISOString(), expiresAt: new Date(p.expires_at).toISOString(),
        predictiveSupport: p.stance === 'SUPPORT' && !discounted && p.evidence_class === 'PREDICTIVE' &&
          group.domain !== 'risk' && group.domain !== 'execution' };
    }).sort((a, b) => compare(b.availableAt, a.availableAt) || compare(a.packetId, b.packetId));
    const sourceIds = uniqueSorted(group.packets.flatMap(p => p.source_ids));
    for (const source of sourceIds) {
      const prior = sources.get(source);
      if (prior) prior.push(key);
      else sources.set(source, [key]);
    }
    return { domain: group.domain, groupId: group.groupId, requiredDomain: domains.get(group.domain)!.required, sourceIds, evidence,
      predictiveSupport: evidence.filter(p => p.predictiveSupport).length,
      opposition: evidence.filter(p => p.stance === 'OPPOSE').length,
      veto: evidence.some(p => p.veto),
      expiresAt: new Date(Math.min(...evidence.map(p => Date.parse(p.expiresAt)))).toISOString(),
    };
  }).sort((a, b) => Number(b.veto) - Number(a.veto) || Number(b.requiredDomain) - Number(a.requiredDomain) ||
    compare(b.evidence[0].availableAt, a.evidence[0].availableAt) || compare(a.domain, b.domain) || compare(a.groupId, b.groupId));
  const opposingDomains = new Set(views.filter(group => group.opposition > 0).map(group => group.domain));
  const regime = Regime.safeParse(candidate.regime).data ?? 'UNKNOWN';
  // Show only the recall frozen before this QCI run. Re-querying today's
  // outcomes here would leak later information into the historical decision.
  const recall = readCapturedRecall(snapshot?.recall, { asOf: capturedAt,
    instrumentId: summary.instrument_id, strategyId: summary.strategy_id,
    strategyVersion: summary.strategy_version, timeframe: candidate.interval, regime });
  const workingMemory = snapshot ? readCapturedWorkingMemory(snapshot, recall?.recallHash ?? null) : null;
  const formulaEvidence = snapshot ? readCapturedF02Evidence(snapshot, summary.instrument_id) : null;
  const frame = {
    version: 'mia.qci.perception.v1' as const,
    instrumentId: summary.instrument_id, strategyId: summary.strategy_id, strategyVersion: summary.strategy_version,
    contextHash: summary.context_hash, snapshotId: summary.memory_snapshot_id,
    observedAt: new Date(candidate.createdAt).toISOString(), snapshotCapturedAt: new Date(capturedAt).toISOString(),
    asOf: summary.created_at, expiresAt: summary.expires_at,
    regime, unusualRegime: regime === 'UNKNOWN' || regime === 'HIGH_VOLATILITY',
    // A rule-based regime flag does not establish an empirical feature distribution.
    outOfDistribution: null,
    recall,
    recallUnavailableReason: recall ? null : snapshot?.recall == null ? 'NOT_CAPTURED' : 'CAPTURED_RECALL_UNVERIFIED',
    ...(workingMemory ? { workingMemory } : {}),
    ...(formulaEvidence ? { formulaEvidence } : {}),
    consensus: { state: summary.state, weightedSupport: summary.weighted_support, weightedOpposition: summary.weighted_opposition },
    domains: summary.domains.sort((a, b) => compare(a.domain, b.domain)),
    groups: views,
    sharedSources: [...sources.entries()].filter(([, keys]) => keys.length > 1).sort(([a], [b]) => compare(a, b))
      .map(([sourceId, keys]) => ({ sourceId, groups: keys.sort(compare).map(key => {
        const { domain, groupId } = groups.get(key)!;
        return { domain, groupId };
      }) })),
    missingDomains: uniqueSorted(summary.domains.filter(d => d.required && d.support + d.oppose === 0).map(d => d.domain)),
    conflictDomains: uniqueSorted(views.filter(d => d.predictiveSupport > 0 && opposingDomains.has(d.domain)).map(d => d.domain)),
    missingMandatoryWorkers: uniqueSorted(summary.missing_inputs.flatMap(line => MISSING_WORKER.exec(line)?.slice(1) ?? [])),
    opposingMandatoryWorkers: uniqueSorted(summary.missing_inputs.flatMap(line => OPPOSING_WORKER.exec(line)?.slice(1) ?? [])),
    staleInputs: uniqueSorted(summary.missing_inputs.filter(line => STALE_INPUT.test(line))),
  };
  const reasons: string[] = [];
  if (summary.state !== 'STRONG_CONSENSUS') reasons.push('QCI_' + summary.state);
  if (regime === 'UNKNOWN') reasons.push('REGIME_UNKNOWN');
  if (frame.missingDomains.length || frame.missingMandatoryWorkers.length) reasons.push('MANDATORY_EVIDENCE_MISSING');
  if (frame.opposingMandatoryWorkers.length || views.some(group => group.veto)) reasons.push('MANDATORY_OPPOSITION_OR_VETO');
  if (frame.staleInputs.length) reasons.push('MARKET_EVIDENCE_STALE');
  return { status: reasons.length ? 'ABSTAIN' as const : 'READY' as const, reasons,
    formulaEvidenceStatus: formulaEvidence ? 'CAPTURED' as const : snapshot?.f02Evidence === undefined ? 'NOT_CAPTURED' as const : 'UNVERIFIED' as const,
    frame: { ...frame, frameHash: sha256(canonical(frame)) }, tradingAuthority: false as const };
}
