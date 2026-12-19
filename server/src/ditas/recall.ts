/**
 * CORTEX-03: bounded, point-in-time recall of actual PAPER outcomes. Capture this
 * evidence before QCI and persist it in the canonical DITAS snapshot. Similarity
 * describes prior observations; it never votes, changes a model or authorizes risk.
 */
import { z } from 'zod';
import { all, get } from '../db/db.js';
import { canonical } from '../core/signing.js';
import { sha256 } from '../core/util.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { REGIMES } from '../regime/regime.js';
import { compareFingerprints, type MarketFingerprint } from './fingerprint.js';
import { memoryEventContentHash, verifiedWorkerContextFrom, type MemoryEventContent, type SnapshotRow } from './memoryEvidence.js';
import { storedContentHash, TRADE_OUTCOME_SCHEMA } from './tradeOutcomes.js';

const CANDIDATE_LIMIT = 100;
const EPISODE_LIMIT = 10;
const OUTCOME_BYTES = 16 * 1024;
const EVENT_BYTES = 64 * 1024;
const SNAPSHOT_BYTES = 512 * 1024;
const TOTAL_BYTES = 1024 * 1024;
const token = z.string().min(1).max(128);
const time = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const snapshotId = z.string().regex(/^snap_[a-f0-9]{64}$/);
const finite = z.number().finite();
const ratio = finite.min(0).max(1);
const Fingerprint = z.object({
  version: z.literal('market-dna-v1'), asOf: time, instrumentId: token,
  timeframe: z.enum(['15m', '1h', '4h']), regime: z.enum(REGIMES), dataQuality: z.enum(['OK', 'WARN', 'FAIL']),
  metrics: z.record(z.string().min(1).max(64), ratio.nullable()).refine(v => Object.keys(v).length <= 20),
  missing: z.array(z.string().max(64)).max(20), limitations: z.array(z.string().max(512)).max(10),
}).strict();
const Scope = z.object({ instrumentId: token, strategyId: token, strategyVersion: token,
  timeframe: z.enum(['15m', '1h', '4h']), regime: z.enum(REGIMES) }).strict();
const Episode = z.object({
  positionId: token, decisionId: token, eventId: token, snapshotId,
  outcomeHash: digest, eventHash: digest, contextHash: digest,
  snapshotCapturedAt: time, openedAt: time, closedAt: time, linkedAt: time, availableAt: time,
  similarity: ratio, coverage: ratio, sharedDimensions: z.array(z.string().max(64)).min(3).max(20),
  netPnl: finite, netR: finite.nullable(), outcome: z.enum(['WIN', 'LOSS_OR_FLAT']),
  attribution: z.object({ costsRemovedEdge: z.boolean(), lossBeyondPlannedRisk: z.boolean() }).strict(),
}).strict();
const exclusionCodes = ['OUTCOME_UNVERIFIED', 'SOURCE_TOO_LARGE', 'BYTE_BUDGET', 'SOURCE_LINK_MISSING',
  'EVENT_UNVERIFIED', 'DECISION_UNVERIFIED', 'SNAPSHOT_UNVERIFIED', 'SOURCE_SCOPE_MISMATCH',
  'SOURCE_TIME_MISMATCH', 'FINGERPRINT_NOT_COMPARABLE', 'DUPLICATE_SNAPSHOT', 'WINDOW_BOUNDARY_TIE'] as const;
type ExclusionCode = typeof exclusionCodes[number];
const CapturedRecall = z.object({
  schemaVersion: z.literal('mia.ditas.recall.v1'), asOf: time, scope: Scope,
  status: z.enum(['READY', 'INSUFFICIENT_EVIDENCE', 'ABSTAIN']), reasons: z.array(z.string().max(64)).max(4),
  episodes: z.array(Episode).max(EPISODE_LIMIT),
  scan: z.object({ candidateLimit: z.literal(CANDIDATE_LIMIT), episodeLimit: z.literal(EPISODE_LIMIT),
    byteLimit: z.literal(TOTAL_BYTES), scanned: z.number().int().min(0).max(CANDIDATE_LIMIT),
    sourceBytes: z.number().int().min(0).max(TOTAL_BYTES), truncated: z.boolean(),
    excluded: z.array(z.object({ reason: z.enum(exclusionCodes), count: z.number().int().min(1).max(CANDIDATE_LIMIT) }).strict()).max(exclusionCodes.length),
  }).strict(),
  tradingAuthority: z.literal(false), automaticPromotion: z.literal(false), similarityIsProbability: z.literal(false),
  evidence: z.literal('PRIOR_PAPER_OUTCOMES_NOT_CALIBRATION'),
  integrity: z.literal('CONTENT_HASHES_AND_LOCAL_EVENT_LINK_NOT_FULL_CHAIN'), recallHash: digest,
}).strict();
export type PriorOutcomeRecall = z.infer<typeof CapturedRecall>;
type RecallEpisode = z.infer<typeof Episode>;

interface OutcomeRow extends Omit<Parameters<typeof storedContentHash>[0], 'payload'> { hash: string; bytes: number }
interface EventRow extends Omit<MemoryEventContent, 'payload'> { seq: number; hash: string; bytes: number }
const EventPayload = z.object({ strategy: z.object({ id: token, version: token }), report: z.unknown() });
const Decision = z.object({ id: token, candidateId: token, traceId: token, instrumentId: token,
  createdAt: z.string().datetime(), strategy: z.object({ id: token, version: token }), regime: z.enum(REGIMES),
  consensus: z.object({ contextHash: digest.optional(), memorySnapshotId: snapshotId.optional() }),
});
const Candidate = z.object({ id: token, instrumentId: token, strategyId: token, strategyVersion: token,
  traceId: token, interval: z.string(), regime: z.enum(REGIMES), createdAt: time });
const Context = z.object({ candidate: Candidate });
const OutcomePayload = z.object({
  schema: z.literal(TRADE_OUTCOME_SCHEMA), snapshotId,
  decision: z.object({ id: token, regime: z.enum(REGIMES) }),
  settlement: z.object({ status: z.literal('VERIFIED'), issues: z.array(z.string()).length(0) }),
  attribution: z.object({ costsRemovedEdge: z.boolean(), lossBeyondPlannedRisk: z.boolean() }),
  tradingAuthority: z.literal(false),
});
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const rank = (a: RecallEpisode, b: RecallEpisode): number => b.similarity - a.similarity ||
  b.availableAt - a.availableAt || compare(a.positionId, b.positionId);
const validTime = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

function sameJson(a: unknown, b: unknown): boolean {
  // A corrupt, excessively nested record is unavailable evidence, not a crash
  // in the next proposal's capture. Database exceptions are not caught here.
  try { return canonical(a) === canonical(b); } catch { return false; }
}

/** Read already captured recall. This never recomputes a historical decision using later records. */
export function readCapturedRecall(raw: unknown, expected: {
  asOf: number; instrumentId: string; strategyId: string; strategyVersion: string; timeframe: string; regime: string;
}): PriorOutcomeRecall | null {
  const parsed = CapturedRecall.safeParse(raw);
  if (!parsed.success) return null;
  const value = parsed.data, scope = value.scope;
  const unavailableRegime = scope.regime === 'UNKNOWN' && value.status === 'ABSTAIN' && value.episodes.length === 0 &&
    value.reasons.length === 1 && value.reasons[0] === 'TARGET_FINGERPRINT_UNAVAILABLE';
  if (value.asOf !== expected.asOf || scope.instrumentId !== expected.instrumentId ||
      scope.strategyId !== expected.strategyId || scope.strategyVersion !== expected.strategyVersion ||
      scope.timeframe !== expected.timeframe || (scope.regime !== expected.regime && !unavailableRegime) ||
      (value.status === 'READY') !== (value.episodes.length > 0)) return null;
  const positions = new Set<string>(), snapshots = new Set<string>();
  for (const [index, e] of value.episodes.entries()) {
    if (e.snapshotCapturedAt > e.openedAt || e.openedAt > e.closedAt || e.closedAt > e.linkedAt ||
        e.linkedAt !== e.availableAt || e.availableAt > value.asOf || positions.has(e.positionId) ||
        snapshots.has(e.snapshotId) || (index > 0 && rank(value.episodes[index - 1], e) > 0) ||
        (e.outcome === 'WIN') !== (e.netPnl > 0)) return null;
    positions.add(e.positionId); snapshots.add(e.snapshotId);
  }
  const { recallHash, ...payload } = value;
  return sha256(canonical(payload)) === recallHash ? value : null;
}

/**
 * The reads recall makes, one at a time and in order. The core (recallSteps) yields each read and receives its answer,
 * so the SQLite reader answers synchronously and the PostgreSQL reader (ditas/postgresRecall.ts) asynchronously,
 * from one implementation: the same exclusions, byte budgets and episode order on both stores.
 */
export type RecallRead =
  | { read: 'candidates'; strategy: string; cutoffMs: number; limit: number }
  | { read: 'outcomePayload'; positionId: string }
  | { read: 'event'; id: string }
  | { read: 'eventPayload'; id: string }
  | { read: 'predecessorHash'; seq: number }
  | { read: 'decisionMeta'; id: string }
  | { read: 'report'; id: string }
  | { read: 'position'; id: string }
  | { read: 'snapshotMeta'; id: string }
  | { read: 'snapshotRow'; id: string };
export type RecallInput = { fingerprint: MarketFingerprint; strategyId: string; strategyVersion: string; cutoffMs: number };
export type { OutcomeRow as RecallOutcomeRow, EventRow as RecallEventRow };

/** The SQLite answer to one recall read (the incumbent queries). */
function sqliteRecallRead(r: RecallRead): unknown {
  switch (r.read) {
    case 'candidates': return all<OutcomeRow>(`SELECT position_id,decision_id,strategy,strategy_version,instrument,decision_event_id,
      opened_at,closed_at,linked_at,settlement,net_pnl,net_r,hash,length(CAST(payload AS BLOB)) bytes
    FROM ditas_trade_outcomes INDEXED BY ditas_trade_outcomes_strategy WHERE strategy=? AND closed_at<=?
    ORDER BY closed_at DESC,rowid DESC LIMIT ?`, r.strategy, r.cutoffMs, r.limit);
    case 'outcomePayload': return get<{ payload: string }>('SELECT payload FROM ditas_trade_outcomes WHERE position_id=?', r.positionId)?.payload;
    case 'event': return get<EventRow>(`SELECT seq,id,dedupe_key,created_at,kind,instrument,strategy,decision_id,snapshot_id,
      parent_event_id,prev_hash,hash,length(CAST(payload AS BLOB)) bytes FROM ditas_events WHERE id=?`, r.id);
    case 'eventPayload': return get<{ payload: string }>('SELECT payload FROM ditas_events WHERE id=?', r.id)?.payload;
    case 'predecessorHash': return get<{ hash: string }>('SELECT hash FROM ditas_events WHERE seq=?', r.seq)?.hash;
    case 'decisionMeta': return get('SELECT candidate_id,instrument,strategy,created_at,length(CAST(report AS BLOB)) bytes FROM decisions WHERE id=?', r.id);
    case 'report': return get<{ report: string }>('SELECT report FROM decisions WHERE id=?', r.id)?.report;
    case 'position': return get('SELECT account,status,instrument,strategy,direction,decision_id,opened_at,closed_at FROM positions WHERE id=?', r.id);
    case 'snapshotMeta': return get('SELECT created_at,length(CAST(payload AS BLOB)) bytes FROM ditas_snapshots WHERE id=?', r.id);
    case 'snapshotRow': return get<SnapshotRow>('SELECT instrument,payload,hash FROM ditas_snapshots WHERE id=?', r.id);
  }
}

/** Trusted internal capture boundary. The cutoff is the new snapshot's clock, never an API query. */
export function recallPriorOutcomes(input: RecallInput): PriorOutcomeRecall {
  const steps = recallSteps(input);
  let next = steps.next();
  while (!next.done) next = steps.next(sqliteRecallRead(next.value));
  return next.value;
}

/** The recall core: yields each read, receives its answer. Pure apart from the reads. */
export function* recallSteps(input: RecallInput): Generator<RecallRead, PriorOutcomeRecall, unknown> {
  const target = Fingerprint.parse(input.fingerprint);
  const scope = Scope.parse({ instrumentId: target.instrumentId, strategyId: input.strategyId,
    strategyVersion: input.strategyVersion, timeframe: target.timeframe, regime: target.regime });
  if (!validTime(input.cutoffMs)) throw new Error('INVALID_RECALL_CUTOFF');
  const excluded = new Map<ExclusionCode, number>();
  const episodes: RecallEpisode[] = [];
  let sourceBytes = 0, scanned = 0, truncated = false;
  const exclude = (reason: ExclusionCode): void => { excluded.set(reason, (excluded.get(reason) ?? 0) + 1); };
  const budget = (bytes: number, ceiling: number): boolean => {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > ceiling) { exclude('SOURCE_TOO_LARGE'); return false; }
    if (sourceBytes + bytes > TOTAL_BYTES) { exclude('BYTE_BUDGET'); truncated = true; return false; }
    sourceBytes += bytes; return true;
  };
  const finish = (status: PriorOutcomeRecall['status'], reasons: string[]): PriorOutcomeRecall => {
    const payload: Omit<PriorOutcomeRecall, 'recallHash'> = { schemaVersion: 'mia.ditas.recall.v1', asOf: input.cutoffMs, scope, status, reasons,
      episodes: episodes.sort(rank).slice(0, EPISODE_LIMIT),
      scan: { candidateLimit: CANDIDATE_LIMIT, episodeLimit: EPISODE_LIMIT, byteLimit: TOTAL_BYTES,
        scanned, sourceBytes, truncated, excluded: [...excluded].sort(([a], [b]) => compare(a, b)).map(([reason, count]) => ({ reason, count })) },
      tradingAuthority: false as const, automaticPromotion: false as const, similarityIsProbability: false as const,
      evidence: 'PRIOR_PAPER_OUTCOMES_NOT_CALIBRATION' as const,
      integrity: 'CONTENT_HASHES_AND_LOCAL_EVENT_LINK_NOT_FULL_CHAIN' as const };
    return { ...payload, recallHash: sha256(canonical(payload)) };
  };
  if (target.asOf !== input.cutoffMs || target.regime === 'UNKNOWN' || !compareFingerprints(target, target).comparable)
    return finish('ABSTAIN', ['TARGET_FINGERPRINT_UNAVAILABLE']);

  // Use the existing (strategy, closed_at, implicit rowid) index before applying
  // other cohort filters, so an empty exact cohort cannot scan the whole table.
  // This is a bounded recent-strategy window, not an exhaustive nearest search.
  // Metadata precedes every TEXT fetch; the extra metadata row signals truncation.
  const rows = (yield { read: 'candidates', strategy: scope.strategyId, cutoffMs: input.cutoffMs, limit: CANDIDATE_LIMIT + 1 }) as OutcomeRow[];
  truncated = rows.length > CANDIDATE_LIMIT;
  let candidates = rows.slice(0, CANDIDATE_LIMIT);
  if (truncated && rows[CANDIDATE_LIMIT].closed_at === candidates[candidates.length - 1].closed_at) {
    // Do not choose an arbitrary physical subset when a close-time group crosses
    // the bounded window. A restore may give those rows different rowids.
    const boundary = rows[CANDIDATE_LIMIT].closed_at;
    const completeGroups = candidates.filter(row => row.closed_at !== boundary);
    const omitted = candidates.length - completeGroups.length;
    excluded.set('WINDOW_BOUNDARY_TIE', omitted); scanned += omitted;
    candidates = completeGroups;
  }
  // Sorting only the already bounded metadata also makes the byte-budget prefix
  // deterministic within complete close-time groups after an import or restore.
  candidates.sort((a, b) => b.closed_at - a.closed_at || compare(a.position_id, b.position_id));
  const seenSnapshots = new Set<string>();
  for (const row of candidates) {
    scanned++;
    if (row.strategy_version !== scope.strategyVersion || row.instrument !== scope.instrumentId) { exclude('SOURCE_SCOPE_MISMATCH'); continue; }
    if (!validTime(row.linked_at) || row.linked_at > input.cutoffMs) { exclude('SOURCE_TIME_MISMATCH'); continue; }
    if (!budget(row.bytes, OUTCOME_BYTES)) continue;
    const payload = (yield { read: 'outcomePayload', positionId: row.position_id }) as string | undefined;
    if (payload === undefined || row.settlement !== 'VERIFIED' || storedContentHash({ ...row, payload }) !== row.hash ||
        !Number.isFinite(row.net_pnl) || (row.net_r !== null && !Number.isFinite(row.net_r))) { exclude('OUTCOME_UNVERIFIED'); continue; }
    const outcome = OutcomePayload.safeParse(parseJson(payload));
    if (!outcome.success || !row.decision_id || !row.decision_event_id || outcome.data.decision.id !== row.decision_id) {
      exclude('SOURCE_LINK_MISSING'); continue;
    }
    const snapshot = outcome.data.snapshotId;
    if (seenSnapshots.has(snapshot)) { exclude('DUPLICATE_SNAPSHOT'); continue; }
    const event = (yield { read: 'event', id: row.decision_event_id }) as EventRow | undefined;
    if (!event) { exclude('SOURCE_LINK_MISSING'); continue; }
    if (!budget(event.bytes, EVENT_BYTES)) continue;
    const eventPayload = (yield { read: 'eventPayload', id: event.id }) as string | undefined;
    const predecessorHash = event.seq > 1 ? (yield { read: 'predecessorHash', seq: event.seq - 1 }) as string | undefined : undefined;
    if (eventPayload === undefined || !Number.isSafeInteger(event.seq) || event.seq < 1 || event.kind !== 'DECISION' ||
        event.decision_id !== row.decision_id || event.snapshot_id !== snapshot || event.parent_event_id !== null ||
        event.instrument !== scope.instrumentId || event.strategy !== scope.strategyId ||
        memoryEventContentHash({ ...event, payload: eventPayload }) !== event.hash ||
        event.prev_hash !== (event.seq === 1 ? 'GENESIS' : predecessorHash)) { exclude('EVENT_UNVERIFIED'); continue; }
    const original = EventPayload.safeParse(parseJson(eventPayload));
    const decision = (yield { read: 'decisionMeta', id: row.decision_id }) as { candidate_id: string; instrument: string; strategy: string; created_at: number; bytes: number } | undefined;
    if (!original.success || !decision) { exclude('SOURCE_LINK_MISSING'); continue; }
    if (!budget(decision.bytes, EVENT_BYTES)) continue;
    const reportText = (yield { read: 'report', id: row.decision_id }) as string | undefined;
    const decoded = reportText === undefined ? null : parseJson(reportText), report = Decision.safeParse(decoded);
    if (!report.success || !sameJson(decoded, original.data.report) || report.data.id !== row.decision_id ||
        report.data.candidateId !== decision.candidate_id || decision.instrument !== scope.instrumentId ||
        decision.strategy !== scope.strategyId || report.data.instrumentId !== scope.instrumentId ||
        report.data.strategy.id !== scope.strategyId || report.data.strategy.version !== scope.strategyVersion ||
        original.data.strategy.id !== scope.strategyId || original.data.strategy.version !== scope.strategyVersion ||
        (report.data.consensus.memorySnapshotId !== undefined && report.data.consensus.memorySnapshotId !== snapshot)) {
      exclude('DECISION_UNVERIFIED'); continue;
    }
    const position = (yield { read: 'position', id: row.position_id }) as { account: string; status: string; instrument: string; strategy: string; direction: string;
      decision_id: string | null; opened_at: number; closed_at: number | null } | undefined;
    if (!position || position.account !== PAPER_ACCOUNT || position.status !== 'CLOSED' || position.direction !== 'LONG' ||
        position.instrument !== scope.instrumentId || position.strategy !== scope.strategyId || position.decision_id !== row.decision_id ||
        position.opened_at !== row.opened_at || position.closed_at !== row.closed_at) { exclude('SOURCE_LINK_MISSING'); continue; }
    const metadata = (yield { read: 'snapshotMeta', id: snapshot }) as { created_at: number; bytes: number } | undefined;
    if (!metadata) { exclude('SOURCE_LINK_MISSING'); continue; }
    if (!budget(metadata.bytes, SNAPSHOT_BYTES)) continue;
    const source = verifiedWorkerContextFrom((yield { read: 'snapshotRow', id: snapshot }) as SnapshotRow | undefined,
      snapshot, scope.instrumentId, report.data.consensus.contextHash);
    const historical = Fingerprint.safeParse(source?.fingerprint), context = Context.safeParse(source?.context);
    if (!source || !historical.success || !context.success) { exclude('SNAPSHOT_UNVERIFIED'); continue; }
    const fp = historical.data, cand = context.data.candidate;
    if (fp.instrumentId !== scope.instrumentId || fp.timeframe !== scope.timeframe || fp.regime !== scope.regime ||
        fp.regime !== report.data.regime || fp.regime !== outcome.data.decision.regime ||
        cand.instrumentId !== scope.instrumentId || cand.strategyId !== scope.strategyId || cand.strategyVersion !== scope.strategyVersion ||
        cand.id !== report.data.candidateId || cand.traceId !== report.data.traceId || cand.interval !== scope.timeframe || cand.regime !== fp.regime) {
      exclude('SOURCE_SCOPE_MISMATCH'); continue;
    }
    const reportAt = Date.parse(report.data.createdAt);
    if (![row.opened_at, row.closed_at, row.linked_at, event.created_at, decision.created_at, metadata.created_at, reportAt].every(validTime) ||
        source.asOf !== metadata.created_at || fp.asOf !== metadata.created_at || cand.createdAt > fp.asOf ||
        fp.asOf > reportAt || reportAt > decision.created_at || decision.created_at > event.created_at || event.created_at > row.opened_at ||
        row.opened_at > row.closed_at || row.closed_at > row.linked_at || row.linked_at > input.cutoffMs || fp.asOf >= target.asOf) {
      exclude('SOURCE_TIME_MISMATCH'); continue;
    }
    const similarity = compareFingerprints(target, fp);
    if (!similarity.comparable || similarity.similarity === null) { exclude('FINGERPRINT_NOT_COMPARABLE'); continue; }
    const episode = Episode.safeParse({ positionId: row.position_id, decisionId: row.decision_id, eventId: event.id, snapshotId: snapshot,
      outcomeHash: row.hash, eventHash: event.hash, contextHash: source.contextHash,
      snapshotCapturedAt: fp.asOf, openedAt: row.opened_at, closedAt: row.closed_at, linkedAt: row.linked_at, availableAt: row.linked_at,
      similarity: similarity.similarity, coverage: similarity.coverage, sharedDimensions: similarity.sharedDimensions.sort(compare),
      netPnl: row.net_pnl, netR: row.net_r, outcome: row.net_pnl > 0 ? 'WIN' : 'LOSS_OR_FLAT',
      attribution: outcome.data.attribution });
    if (!episode.success) { exclude('OUTCOME_UNVERIFIED'); continue; }
    seenSnapshots.add(snapshot); episodes.push(episode.data);
  }
  return finish(episodes.length ? 'READY' : 'INSUFFICIENT_EVIDENCE', episodes.length ? [] : ['NO_ELIGIBLE_PRIOR_OUTCOMES']);
}
