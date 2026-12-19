import { all, get, run, tx, getDb, J, P } from '../db/db.js';
import { uid, sha256 } from '../core/util.js';
import { canonical } from '../core/signing.js';
import { copyFeatureSnapshot, detachWorkerContext, workerContextEvidence } from '../market/workerContext.js';
import { market, type TickerState } from '../market/store.js';
import { assessQuality } from '../market/quality.js';
import { getControl } from '../core/mode.js';
import type { Interval } from '../market/types.js';
import type { Candidate, WorkerContext } from '../workers/types.js';
import type { DecisionReport } from '../decision/engine.js';
import { classifyRegime } from '../regime/regime.js';
import { STRATEGIES, strategyById } from '../lab/strategies.js';
import { fingerprint } from './fingerprint.js';
import type { ChoiceShadowRound } from '../choice/arbitration.js';
import { assertWriteFence, type LeaseFence } from '../ops/lease.js';
import type { DirectionForecast } from './directionForecast.js';
import type { DirectionInputLineage } from './directionInput.js';
import { buildWorkingMemorySeed, captureF02Evidence, captureStrategyRegimePolicy, memoryEventContentHash } from './memoryEvidence.js';
import { recallPriorOutcomes } from './recall.js';
export { readVerifiedWorkerContextSnapshot, verifyWorkerContextSnapshot } from './memoryEvidence.js';
import type { FirstTouchForecast } from './firstTouchForecast.js';

export type MemoryKind = 'NO_SIGNAL' | 'REJECTED' | 'PROPOSAL' | 'DECISION' | 'CORRECTION' | 'CHOICE_SHADOW' | 'DIRECTION_FORECAST' | 'FIRST_TOUCH_FORECAST';
export interface MemoryEvent {
  id: string; kind: MemoryKind; instrumentId: string; strategyId: string | null; decisionId: string | null;
  createdAt: number; snapshotId: string | null; parentEventId: string | null; payload: any; hash: string;
}
const atomic = <T>(fn: () => T): T => tx(fn); // tx joins an enclosing transaction

const pick = (obj: any, keys: string) => Object.fromEntries(keys.split(' ').filter(k => obj[k] !== undefined).map(k => [k, obj[k]]));
const feature = copyFeatureSnapshot;
type ProposalTickerObservation = { ticker: Readonly<TickerState> | null; quoteSampledAtMs: number };

/** Explicit allowlist: no credentials, config, chats or unrestricted agent tool context. */
/**
 * What a snapshot reads from the store: the owner controls and the prior-outcome recall. The SQLite defaults are the
 * incumbent reads; the PostgreSQL proposal writer (decision/postgresDecision.ts) supplies its own, read in its unit.
 */
export interface SnapshotStoreReads {
  control: ReturnType<typeof getControl>;
  recall: (input: Parameters<typeof recallPriorOutcomes>[0]) => ReturnType<typeof recallPriorOutcomes>;
}

export type { ProposalTickerObservation };

/**
 * Everything a snapshot reads from live market memory, read at once at `asOf` into plain values. A capture that must
 * await store reads (the PostgreSQL proposal) takes this first, so no later market update can enter the snapshot.
 */
export function captureMarketView(instrumentId: string, interval: Interval, asOf: number, ctx?: WorkerContext, proposal?: { ticker?: ProposalTickerObservation }) {
  const d = market.deep.get(instrumentId);
  const observation = proposal?.ticker;
  const t = observation ? observation.ticker : market.tickers.get(instrumentId);
  const ticker = t ? pick(t, 'instrumentId symbol base quote last bid ask changePct quoteVolume high low open trades providerTs receivedAt source') : null;
  ctx = ctx ? detachWorkerContext(ctx) : undefined;
  const candidate = ctx?.candidate;
  const strategyRegimePolicy = proposal && candidate?.instrumentId === instrumentId
    ? captureStrategyRegimePolicy(candidate, strategyById(candidate.strategyId)) : null;
  const workerEvidence = ctx ? workerContextEvidence(ctx) : undefined;
  const workerContextHash = workerEvidence ? sha256(canonical(workerEvidence)) : undefined;
  const signalEngine = proposal && candidate?.instrumentId === instrumentId && d?.instrument.id === instrumentId &&
    d.instrument.venue === 'binance' && d.instrument.market === 'crypto' && d.instrument.symbol === candidate.symbol
    ? d.engines[candidate.interval] : undefined;
  const f02Evidence = signalEngine && workerEvidence && workerContextHash
    ? captureF02Evidence({ asOf, context: workerEvidence.context, contextHash: workerContextHash, instrumentId,
      point: signalEngine.chartEmaObservations(1)[0], inputAvailableThrough: signalEngine.chartEmaInputsAvailableThrough() }) : null;
  const capturedFingerprint = ctx ? fingerprint(ctx, asOf) : null;
  const recallInput = ctx && capturedFingerprint ? { fingerprint: capturedFingerprint,
    strategyId: ctx.candidate.strategyId, strategyVersion: ctx.candidate.strategyVersion, cutoffMs: asOf } : null;
  return { asOf, instrumentId, interval, ctx, observation, ticker, strategyRegimePolicy, workerEvidence, workerContextHash,
    f02Evidence, capturedFingerprint, recallInput,
    regime: classifyRegime(d?.engines[interval].last ?? null).regime,
    candles: Object.fromEntries((['15m', '1h', '4h'] as const).map(iv => [iv, d?.engines[iv].candles.map(c => pick(c, 't o h l c v qv n tbv closeTime')) ?? []])),
    features: Object.fromEntries((['15m', '1h', '4h'] as const).map(iv => [iv, feature(ctx ? ctx.f[iv] : d?.engines[iv].last)])),
    book: d?.book ? { ts: d.book.ts, bids: d.book.bids.slice(0, 100).map(l => structuredClone(l)), asks: d.book.asks.slice(0, 100).map(l => structuredClone(l)) } : null,
    cross: Object.fromEntries(Object.entries(d?.cross ?? {}).map(([venue, q]) => [venue, pick(q, 'price bid ask ts venue')])),
    quality: ctx?.quality ?? assessQuality(instrumentId, interval, asOf) };
}
export type MarketView = ReturnType<typeof captureMarketView>;

/** The snapshot JSON from a market view taken at its `asOf` and the store reads (owner controls, prior-outcome recall). */
export function snapshotFromView(view: MarketView, reads: SnapshotStoreReads): string {
  return J(snapshotObject(view, reads));
}

function capture(instrumentId: string, interval: Interval, asOf: number, ctx?: WorkerContext, proposal?: { ticker?: ProposalTickerObservation },
  reads: SnapshotStoreReads = { control: getControl(), recall: recallPriorOutcomes }) {
  return snapshotObject(captureMarketView(instrumentId, interval, asOf, ctx, proposal), reads);
}

function snapshotObject(v: MarketView, reads: SnapshotStoreReads) {
  const { asOf, ctx, observation, ticker, workerEvidence, workerContextHash, strategyRegimePolicy, f02Evidence } = v;
  // The scanner reaches this before QCI. Freeze what was actually available at
  // capture, once; decisions and owner reads reuse these same immutable bytes.
  const recall = v.recallInput ? reads.recall(v.recallInput) : null;
  const workingMemory = observation && workerEvidence && workerContextHash && ctx?.candidate.instrumentId === v.instrumentId
    ? buildWorkingMemorySeed({ asOf, context: workerEvidence.context, contextHash: workerContextHash,
      capturedRecallHash: recall?.recallHash ?? null, ticker, quoteSampledAtMs: observation.quoteSampledAtMs }) : null;
  return {
    schemaVersion: 'ditas.snapshot.v1', asOf, instrumentId: v.instrumentId, interval: v.interval, regime: v.regime,
    ticker,
    candles: v.candles,
    features: v.features,
    book: v.book,
    cross: v.cross, quality: v.quality,
    control: reads.control, fingerprint: v.capturedFingerprint, recall,
    context: ctx ? { breadth: ctx.breadth ?? null, frameQuality: ctx.frameQuality ?? null, btc1h: feature(ctx.btc1h), btc4h: feature(ctx.btc4h), ticker: ctx.ticker ? pick(ctx.ticker, 'last changePct quoteVolume trades high low') : null, safety: ctx.safety, impact: ctx.impact, news: ctx.news, prints: ctx.prints, corrToBtc: ctx.corrToBtc, feeRate: ctx.feeRate, intendedNotional: ctx.intendedNotional, strategyStats: ctx.strategyStats } : null,
    ...(workerEvidence ? { workerContextEvidence: workerEvidence, workerContextHash } : {}),
    ...(workingMemory ? { workingMemory } : {}),
    ...(strategyRegimePolicy ? { strategyRegimePolicy } : {}),
    ...(f02Evidence ? { f02Evidence } : {}),
    lineage: { intelligence: 'deterministic-workers', modelVersion: null, promptVersion: null, calibrationId: null, strategyVersions: STRATEGIES.map(s => ({ id: s.id, version: s.version })), note: 'No LLM prediction probability used by deterministic decision path.' },
  };
}

function directionInputSummary(raw: unknown) {
  if (!raw || typeof raw !== 'object') return null;
  const { version, source, modelVersion, instrumentId, horizon, closedBarCutoffAt, capturedAt, inputHash, bars } = raw as Record<string, unknown>;
  if (typeof version !== 'string' || typeof source !== 'string' || typeof modelVersion !== 'string' ||
      typeof instrumentId !== 'string' || typeof horizon !== 'string' ||
      !Number.isSafeInteger(closedBarCutoffAt) || !Number.isSafeInteger(capturedAt) ||
      typeof inputHash !== 'string' || !/^[a-f0-9]{64}$/.test(inputHash) || !Array.isArray(bars)) return null;
  return { version, source, modelVersion, instrumentId, horizon, closedBarCutoffAt, capturedAt, inputHash, barCount: bars.length };
}

function eventRow(r: any): MemoryEvent {
  const payload = P(r.payload);
  // The stored event retains exact input bytes for verification. Owner views expose a compact receipt.
  if (r.kind === 'DIRECTION_FORECAST' && payload && Object.hasOwn(payload, 'inputLineage'))
    payload.inputLineage = directionInputSummary(payload.inputLineage);
  return { id: r.id, kind: r.kind, instrumentId: r.instrument, strategyId: r.strategy, decisionId: r.decision_id,
    createdAt: r.created_at, snapshotId: r.snapshot_id, parentEventId: r.parent_event_id, payload, hash: r.hash };
}
const hashEvent = memoryEventContentHash;

export function recordOpportunity(input: { kind: Exclude<MemoryKind, 'CORRECTION' | 'CHOICE_SHADOW' | 'DIRECTION_FORECAST' | 'FIRST_TOUCH_FORECAST'>; instrumentId: string; strategyId?: string; interval?: Interval; dedupeKey: string; reason: string; candidate?: Candidate; ctx?: WorkerContext; report?: DecisionReport; snapshotId?: string; proposalTicker?: ProposalTickerObservation }) {
  return atomic(() => {
    const exists = get<any>('SELECT * FROM ditas_events WHERE dedupe_key=?', input.dedupeKey);
    if (exists) return eventRow(exists);
    const ts = Date.now(), id = uid('evt');
    let snapshotId = input.snapshotId ?? input.ctx?.memorySnapshotId;
    if (snapshotId) { const original = get<any>('SELECT instrument FROM ditas_snapshots WHERE id=?', snapshotId); if (!original || original.instrument !== input.instrumentId) throw new Error('invalid original snapshot reference'); }
    else { const snapshot = J(capture(input.instrumentId, input.interval ?? '1h', ts, input.ctx,
      input.kind === 'PROPOSAL' ? { ticker: input.proposalTicker } : undefined)); const hash = sha256(snapshot); snapshotId = `snap_${hash}`;
      run('INSERT OR IGNORE INTO ditas_snapshots(id,created_at,instrument,payload,hash) VALUES (?,?,?,?,?)', snapshotId, ts, input.instrumentId, snapshot, hash); }

    const prevHash = get<any>('SELECT hash FROM ditas_events ORDER BY seq DESC LIMIT 1')?.hash ?? 'GENESIS';
    const row = opportunityEventContent(input, { id, ts, snapshotId, prevHash });
    run('INSERT INTO ditas_events(id,dedupe_key,created_at,kind,instrument,strategy,decision_id,snapshot_id,parent_event_id,payload,prev_hash,hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', id, row.dedupe_key, ts, row.kind, row.instrument, row.strategy, row.decision_id, snapshotId, null, row.payload, prevHash, row.hash);
    return eventRow(row);
  });
}

/** An opportunity event's stored row (payload, chain link and content hash). Pure; shared with the PostgreSQL port. */
export function opportunityEventContent(input: { kind: MemoryKind; instrumentId: string; strategyId?: string; dedupeKey: string; reason: string;
  candidate?: Candidate; report?: DecisionReport }, at: { id: string; ts: number; snapshotId: string; prevHash: string }) {
  const payload = J({ reason: input.reason, strategy: input.strategyId ? { id: input.strategyId, version: strategyById(input.strategyId)?.version ?? null } : null, candidate: input.candidate ?? null, report: input.report ?? null, prediction: { probability: null, status: 'UNCALIBRATED' } });
  const row = { id: at.id, dedupe_key: input.dedupeKey, created_at: at.ts, kind: input.kind, instrument: input.instrumentId, strategy: input.strategyId ?? null, decision_id: input.report?.id ?? null, snapshot_id: at.snapshotId, parent_event_id: null, payload, prev_hash: at.prevHash };
  return { ...row, hash: hashEvent(row) };
}
export { eventRow as memoryEventFromRow };

/**
 * Append a completed, observational choice comparison to the canonical DITAS
 * hash chain. No synthetic instrument snapshot or financial ledger write is
 * created; the round references existing immutable decision ids.
 */
export function recordShadowChoice(round: ChoiceShadowRound, fence?: LeaseFence): MemoryEvent {
  return atomic(() => {
    assertWriteFence(fence);
    return appendResearchEvent('CHOICE_SHADOW', 'choice-shadow:' + round.roundId, 'portfolio:choice',
      { reason: round.noTradeReason ?? 'SHADOW_RANKING_ONLY', comparison: round }, Date.now());
  });
}

export function recordDirectionForecast(forecast: DirectionForecast, key: string, at: number, fence: LeaseFence, inputLineage?: DirectionInputLineage): MemoryEvent {
  assertWriteFence(fence);
  return appendResearchEvent('DIRECTION_FORECAST', 'direction:' + key, forecast.instrumentId,
    { reason: 'PROSPECTIVE_RESEARCH_FORECAST', forecast, ...(inputLineage ? { inputLineage } : {}) }, at);
}

export function recordFirstTouchForecast(forecast: FirstTouchForecast, key: string, at: number, fence: LeaseFence): MemoryEvent {
  assertWriteFence(fence);
  return appendResearchEvent('FIRST_TOUCH_FORECAST', 'first-touch:' + key, forecast.instrumentId,
    { reason: 'PROSPECTIVE_RESEARCH_FORECAST', forecast }, at);
}

function appendResearchEvent(kind: 'CHOICE_SHADOW' | 'DIRECTION_FORECAST' | 'FIRST_TOUCH_FORECAST', key: string, instrument: string,
  evidence: object, at: number): MemoryEvent {
  const existing = get<any>('SELECT * FROM ditas_events WHERE dedupe_key=?', key);
  if (existing) return eventRow(existing);
  const id = uid('evt'), payload = J(evidence);
  const prevHash = get<{ hash: string }>('SELECT hash FROM ditas_events ORDER BY seq DESC LIMIT 1')?.hash ?? 'GENESIS';
  const row = { id, dedupe_key: key, created_at: at, kind, instrument, strategy: null, decision_id: null,
    snapshot_id: null, parent_event_id: null, payload, prev_hash: prevHash };
  const hash = hashEvent(row);
  run('INSERT INTO ditas_events(id,dedupe_key,created_at,kind,instrument,strategy,decision_id,snapshot_id,parent_event_id,payload,prev_hash,hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    id, key, at, kind, instrument, null, null, null, null, payload, prevHash, hash);
  return eventRow({ ...row, hash });
}
/** Only committed, source-linked shadow rounds, never projected live orders. */
export function recentChoiceShadows(limit = 20): ChoiceShadowRound[] {
  const n = Math.max(1, Math.min(100, Math.floor(limit)));
  return all<{ payload: string }>("SELECT payload FROM ditas_events WHERE kind='CHOICE_SHADOW' ORDER BY seq DESC LIMIT ?", n)
    .map((r) => P<{ comparison: ChoiceShadowRound }>(r.payload).comparison);
}

export function correctEvent(eventId: string, reason: string, correction: string) {
  if (!reason.trim() || reason.length > 1000 || !correction.trim() || correction.length > 5000) throw new Error('correction reason/text required within limits');
  return atomic(() => {
    const parent = get<any>('SELECT * FROM ditas_events WHERE id=?', eventId); if (!parent) throw new Error('event not found');
    const id = uid('evt'), ts = Date.now(), payload = J({ reason, correction, actor: 'owner' });
    const prevHash = get<any>('SELECT hash FROM ditas_events ORDER BY seq DESC LIMIT 1')?.hash ?? 'GENESIS';
    const row = { id, dedupe_key: id, created_at: ts, kind: 'CORRECTION', instrument: parent.instrument, strategy: parent.strategy, decision_id: parent.decision_id, snapshot_id: parent.snapshot_id, parent_event_id: eventId, payload, prev_hash: prevHash };
    run('INSERT INTO ditas_events(id,dedupe_key,created_at,kind,instrument,strategy,decision_id,snapshot_id,parent_event_id,payload,prev_hash,hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', id, id, ts, row.kind, row.instrument, row.strategy, row.decision_id, row.snapshot_id, eventId, payload, prevHash, hashEvent(row));
    return eventRow({ ...row, hash: hashEvent(row) });
  });
}
export function memoryEvents(limit = 100) { return all<any>('SELECT * FROM ditas_events ORDER BY seq DESC LIMIT ?', Math.min(500, Math.max(1, limit))).map(eventRow); }
export function memoryDetail(id: string) {
  const r = get<any>('SELECT * FROM ditas_events WHERE id=?', id); if (!r) return null;
  const snapshot = r.snapshot_id ? get<any>('SELECT * FROM ditas_snapshots WHERE id=?', r.snapshot_id) : null;
  return { event: eventRow(r), snapshot: snapshot ? { id: snapshot.id, createdAt: snapshot.created_at, hash: snapshot.hash, ...P(snapshot.payload) } : null,
    relatedEvents: all<any>('SELECT * FROM ditas_events WHERE parent_event_id=? ORDER BY seq', id).map(eventRow) };
}
/** Verifies the event chain and snapshot hashes; rows may come from a backup snapshot instead of the live database. */
export function verifyMemory(events: any[] = all<any>('SELECT * FROM ditas_events ORDER BY seq'), snapshots: any[] = all<any>('SELECT * FROM ditas_snapshots')) {
  let prev = 'GENESIS';
  for (const r of events) { if (r.prev_hash !== prev || r.hash !== hashEvent(r)) return { ok: false, brokenAt: r.id }; prev = r.hash; }
  for (const r of snapshots) if (sha256(r.payload) !== r.hash || r.id !== `snap_${r.hash}`) return { ok: false, brokenAt: r.id };
  return { ok: true, entries: events.length };
}
