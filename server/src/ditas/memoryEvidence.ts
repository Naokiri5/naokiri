/** Shared readers for the canonical DITAS bytes. These verify stored content,
 * not execution authority or the integrity of the entire event chain. */
import { get, J } from '../db/db.js';
import { canonical } from '../core/signing.js';
import { sha256 } from '../core/util.js';
import { F02_EMA_VERSION, type ChartEmaObservation } from '../features/indicators.js';
import { math50Formula } from '../knowledge/cognitive/formulaCatalog.js';
import { INTERVAL_MS } from '../market/types.js';
import { REGIMES } from '../regime/regime.js';
import type { StrategyDef } from '../lab/strategies.js';
import type { Candidate } from '../workers/types.js';
import { z } from 'zod';

export interface MemoryEventContent {
  id: string; dedupe_key: string; created_at: number; kind: string; instrument: string;
  strategy: string | null; decision_id: string | null; snapshot_id: string | null;
  parent_event_id: string | null; payload: string; prev_hash: string;
}

/** Keep the original byte contract: existing chain hashes must not change. */
export function memoryEventContentHash(row: MemoryEventContent): string {
  return sha256(J([row.id, row.dedupe_key, row.created_at, row.kind, row.instrument, row.strategy,
    row.decision_id, row.snapshot_id, row.parent_event_id, row.payload, row.prev_hash]));
}

const token = z.string().min(1).max(128);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const clock = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const CandidateScope = z.object({
  id: token, eventId: token, traceId: token, instrumentId: token, venue: token,
  strategyId: token, strategyVersion: token, interval: z.enum(['15m', '1h', '4h']), createdAt: clock,
  regime: z.enum(REGIMES), symbol: token, market: token, product: z.string().optional(),
});
const WorkerTicker = z.strictObject({
  last: z.number().positive(), changePct: z.number().finite(), quoteVolume: z.number().nonnegative(),
  trades: z.number().int().nonnegative(), high: z.number().positive(), low: z.number().positive(),
});
const ObservedTicker = z.object({
  ...WorkerTicker.shape,
  instrumentId: token, source: z.literal('binance'), providerTs: clock, receivedAt: clock,
});
const OriginalInputs = z.object({ candidate: CandidateScope, ticker: z.unknown() });
const F02Context = z.object({ candidate: CandidateScope, f: z.object({ '15m': z.unknown(), '1h': z.unknown(), '4h': z.unknown() }) });
const EmaInput = z.object({ t: clock, ema20: z.number().positive(), ema50: z.number().positive() });
const hash = (value: unknown) => sha256(canonical(value));
const F02Params = [{ period: 20 as const, parameterHash: hash({ period: 20 }) }, { period: 50 as const, parameterHash: hash({ period: 50 }) }];
// The v1 reader retains the original catalogue identity. A revised definition needs a new version and reader.
const F02_V1_DEFINITION_HASH = '9859d1373f44afbbaa7bd245d59aea66cf2ee5c644baf481f16db7b386660466';
const F02_V1_MANIFEST_HASH = hash({ id: 'F02', version: '1', definitionHash: F02_V1_DEFINITION_HASH,
  seed: 'SMA_SEED', unit: 'QUOTE_PER_BASE', parameters: F02Params });
const F02Evidence = z.strictObject({
  schemaVersion: z.literal('mia.ditas.f02.v1'),
  formulaId: z.literal('F02'), formulaVersion: z.literal('1'),
  definitionHash: z.literal(F02_V1_DEFINITION_HASH), manifestHash: z.literal(F02_V1_MANIFEST_HASH),
  evidenceHash: digest, contextHash: digest,
  instrumentId: token, timeframe: CandidateScope.shape.interval,
  barOpenAtMs: clock, barReceivedAtMs: clock, inputAvailableThroughMs: clock, capturedAtMs: clock,
  outputs: z.tuple([
    z.strictObject({ period: z.literal(20), parameterHash: digest, value: z.number().positive() }),
    z.strictObject({ period: z.literal(50), parameterHash: digest, value: z.number().positive() }),
  ]),
  financialAuthority: z.literal(false),
});

function originalF02Input(rawContext: unknown, asOf: unknown, instrumentId: string) {
  const context = F02Context.safeParse(rawContext);
  const cutoff = clock.safeParse(asOf);
  if (!context.success || !cutoff.success) return null;
  const { candidate, f } = context.data;
  if (candidate.instrumentId !== instrumentId || instrumentId !== `crypto:binance:${candidate.symbol}` ||
      candidate.market !== 'crypto' || candidate.venue !== 'binance' ||
      (candidate.product !== undefined && candidate.product !== 'SPOT') || candidate.createdAt > cutoff.data) return null;
  const features = EmaInput.safeParse(f[candidate.interval]);
  return features.success ? { candidate, features: features.data, asOf: cutoff.data } : null;
}

type FrozenF02Evidence = z.infer<typeof F02Evidence>;

/** Freeze canonical EMA values for the signal's timeframe. Latest receipt and whole-prefix availability are distinct. */
export function captureF02Evidence(input: {
  asOf: unknown; context: unknown; contextHash: string; instrumentId: string;
  point: ChartEmaObservation | undefined; inputAvailableThrough: number | null;
}): FrozenF02Evidence | null {
  const origin = originalF02Input(input.context, input.asOf, input.instrumentId);
  const point = input.point;
  if (!origin || !point || point.t !== origin.features.t ||
      point.ema20 !== origin.features.ema20 || point.ema50 !== origin.features.ema50) return null;
  const formula = math50Formula('F02');
  if (formula?.formulaVersion !== F02_EMA_VERSION || formula.formulaVersion !== '1' ||
      formula.definitionHash !== F02_V1_DEFINITION_HASH) return null;
  const evidence = {
    schemaVersion: 'mia.ditas.f02.v1', formulaId: 'F02', formulaVersion: F02_EMA_VERSION,
    definitionHash: F02_V1_DEFINITION_HASH, manifestHash: F02_V1_MANIFEST_HASH, contextHash: input.contextHash,
    instrumentId: input.instrumentId, timeframe: origin.candidate.interval,
    barOpenAtMs: point.t, barReceivedAtMs: point.knownAt, inputAvailableThroughMs: input.inputAvailableThrough,
    capturedAtMs: origin.asOf, financialAuthority: false,
    outputs: [{ ...F02Params[0], value: point.ema20 }, { ...F02Params[1], value: point.ema50 }],
  };
  return readF02Evidence({ ...evidence, evidenceHash: hash(evidence) }, origin, input.contextHash);
}

function readF02Evidence(raw: unknown, origin: NonNullable<ReturnType<typeof originalF02Input>>, contextHash: string): FrozenF02Evidence | null {
  const checked = F02Evidence.safeParse(raw);
  if (!checked.success) return null;
  const value = checked.data;
  const { candidate, features, asOf } = origin;
  const { evidenceHash, ...evidence } = value;
  if (hash(evidence) !== evidenceHash ||
      value.contextHash !== contextHash || value.instrumentId !== candidate.instrumentId || value.timeframe !== candidate.interval ||
      value.barOpenAtMs !== features.t || value.capturedAtMs !== asOf ||
      features.t + INTERVAL_MS[candidate.interval] > value.barReceivedAtMs ||
      value.barReceivedAtMs > value.inputAvailableThroughMs || value.inputAvailableThroughMs > asOf ||
      value.outputs[0].parameterHash !== F02Params[0].parameterHash || value.outputs[1].parameterHash !== F02Params[1].parameterHash ||
      value.outputs[0].value !== features.ema20 || value.outputs[1].value !== features.ema50) return null;
  return value;
}
const StrategyRegimePolicy = z.strictObject({
  schemaVersion: z.literal('mia.strategy-regimes.v1'),
  strategyId: token, strategyVersion: token, interval: CandidateScope.shape.interval,
  suitableRegimes: z.array(z.enum(REGIMES)).min(1).max(REGIMES.length)
    .refine(regimes => new Set(regimes).size === regimes.length),
});
const CapturedStrategyRegimePolicy = StrategyRegimePolicy.extend({ definitionHash: digest });
export type CapturedStrategyRegimePolicy = z.infer<typeof CapturedStrategyRegimePolicy>;

/** Freeze the regime policy that actually applies to the original candidate scope. */
export function captureStrategyRegimePolicy(candidate: Pick<Candidate, 'strategyId' | 'strategyVersion' | 'interval'>,
  strategy: StrategyDef | undefined): CapturedStrategyRegimePolicy | null {
  if (!strategy || strategy.id !== candidate.strategyId || strategy.version !== candidate.strategyVersion ||
      strategy.interval !== candidate.interval) return null;
  const definition = StrategyRegimePolicy.safeParse({
    schemaVersion: 'mia.strategy-regimes.v1',
    strategyId: strategy.id, strategyVersion: strategy.version, interval: strategy.interval, suitableRegimes: strategy.suitableRegimes,
  });
  return definition.success ? { ...definition.data, definitionHash: sha256(canonical(definition.data)) } : null;
}

function capturedSpotQuote(candidate: z.infer<typeof CandidateScope>, workerInput: unknown, source: unknown, at: number) {
  const unavailable = (reason: 'QUOTE_MISSING' | 'QUOTE_SOURCE_UNVERIFIED' | 'QUOTE_AFTER_CAPTURE') =>
    ({ state: 'UNAVAILABLE' as const, reason });
  if (workerInput == null && source == null) return unavailable('QUOTE_MISSING');
  const worker = WorkerTicker.safeParse(workerInput);
  const ticker = ObservedTicker.safeParse(source);
  if (!worker.success || !ticker.success) return unavailable('QUOTE_SOURCE_UNVERIFIED');
  const { instrumentId, source: venue, providerTs, receivedAt, ...values } = ticker.data;
  if (candidate.market !== 'crypto' || candidate.venue !== venue || candidate.instrumentId !== instrumentId ||
      instrumentId !== `crypto:binance:${candidate.symbol}` || (candidate.product && candidate.product !== 'SPOT') ||
      providerTs > receivedAt || canonical(worker.data) !== canonical(values)) return unavailable('QUOTE_SOURCE_UNVERIFIED');
  if (receivedAt > at) return unavailable('QUOTE_AFTER_CAPTURE');
  return {
    state: 'CAPTURED' as const, source: 'BINANCE_SPOT_TICKER' as const,
    occurredAtMs: providerTs, receivedAtMs: receivedAt, workerInputHash: sha256(canonical(worker.data)),
  };
}

/** Capture one source revision the scanner actually observed, without retroactively dating other inputs.
 * The snapshot id is assigned after these bytes are written and never appears in the seed. */
export function buildWorkingMemorySeed(input: {
  asOf: unknown; context: unknown; contextHash: string; capturedRecallHash: string | null;
  ticker: unknown; quoteSampledAtMs: unknown;
}) {
  const cutoff = clock.safeParse(input.asOf);
  const sampled = clock.safeParse(input.quoteSampledAtMs);
  const context = OriginalInputs.safeParse(input.context);
  if (!cutoff.success || !sampled.success || !context.success || sampled.data > cutoff.data ||
      context.data.candidate.createdAt > sampled.data || !digest.safeParse(input.contextHash).success ||
      (input.capturedRecallHash !== null && !digest.safeParse(input.capturedRecallHash).success)) return null;
  const { id, eventId, traceId, instrumentId, venue, strategyId, strategyVersion, interval, regime } = context.data.candidate;
  return {
    schemaVersion: 'mia.ditas.working-memory.v1' as const,
    scope: { candidateId: id, eventId, traceId, instrumentId, venue, strategyId, strategyVersion, timeframe: interval, regime },
    cutoffMs: cutoff.data, quoteSampledAtMs: sampled.data, workerContextHash: input.contextHash,
    capturedRecallHash: input.capturedRecallHash,
    quote: capturedSpotQuote(context.data.candidate, context.data.ticker, input.ticker, sampled.data),
    tradingAuthority: false as const,
  };
}

export type WorkingMemorySeed = NonNullable<ReturnType<typeof buildWorkingMemorySeed>>;

interface VerifiedWorkerContextSnapshot {
  asOf: unknown; context: unknown; contextHash: string; fingerprint: unknown; recall: unknown;
  ticker: unknown; workingMemory: unknown; strategyRegimePolicy: unknown; f02Evidence: unknown;
}

/** Read the stored formula evidence only after the owner has verified the original worker snapshot. */
export function readCapturedF02Evidence(snapshot: VerifiedWorkerContextSnapshot, instrumentId: string): FrozenF02Evidence | null {
  const origin = originalF02Input(snapshot.context, snapshot.asOf, instrumentId);
  return origin ? readF02Evidence(snapshot.f02Evidence, origin, snapshot.contextHash) : null;
}

/** Verify the captured definition against the committed candidate, without resolving the current registry. */
export function readCapturedStrategyRegimePolicy(snapshot: VerifiedWorkerContextSnapshot, expected: {
  candidateId: string; traceId: string; instrumentId: string; strategyId: string; strategyVersion: string;
  regime: string; decisionAt: number;
}): CapturedStrategyRegimePolicy | null {
  const context = OriginalInputs.safeParse(snapshot.context);
  const stored = CapturedStrategyRegimePolicy.safeParse(snapshot.strategyRegimePolicy);
  const asOf = clock.safeParse(snapshot.asOf);
  if (!context.success || !stored.success || !asOf.success || !clock.safeParse(expected.decisionAt).success) return null;
  const { candidate } = context.data;
  const { definitionHash, ...definition } = stored.data;
  if (candidate.id !== expected.candidateId || candidate.traceId !== expected.traceId || candidate.instrumentId !== expected.instrumentId ||
      candidate.strategyId !== expected.strategyId || candidate.strategyVersion !== expected.strategyVersion || candidate.regime !== expected.regime ||
      candidate.createdAt > asOf.data || asOf.data > expected.decisionAt ||
      definition.strategyId !== candidate.strategyId || definition.strategyVersion !== candidate.strategyVersion ||
      definition.interval !== candidate.interval || sha256(canonical(definition)) !== definitionHash) return null;
  return stored.data;
}

// Follow only the bounded shape of the reconstructed seed when comparing decoded stored JSON.
function matchesSeed(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return actual === expected;
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
  const entries = Object.entries(expected);
  const stored = actual as Record<string, unknown>;
  return Object.keys(stored).length === entries.length &&
    entries.every(([key, value]) => Object.hasOwn(stored, key) && matchesSeed(stored[key], value));
}

/** Verify only the stored seed against its immutable siblings and the independently decoded recall. */
export function readCapturedWorkingMemory(snapshot: VerifiedWorkerContextSnapshot, capturedRecallHash: string | null): WorkingMemorySeed | null {
  const raw = snapshot.workingMemory;
  if (!raw || typeof raw !== 'object' || !('quoteSampledAtMs' in raw) || (snapshot.recall != null && capturedRecallHash === null)) return null;
  const seed = buildWorkingMemorySeed({ ...snapshot, capturedRecallHash, quoteSampledAtMs: raw.quoteSampledAtMs });
  return seed && matchesSeed(raw, seed) ? seed : null;
}

/** Verify immutable snapshot bytes and the versioned worker-input projection.
 * An expected hash additionally binds this snapshot to a committed QCI record.
 * Historical records without the projection remain readable elsewhere, but
 * cannot establish the inputs used in a new review. */
export function readVerifiedWorkerContextSnapshot(snapshotId: string, instrumentId: string, expectedHash?: string): VerifiedWorkerContextSnapshot | null {
  if (!/^snap_[a-f0-9]{64}$/.test(snapshotId) ||
      (expectedHash !== undefined && !/^[a-f0-9]{64}$/.test(expectedHash))) return null;
  // Storage faults must remain visible to the runtime. Only malformed evidence
  // is unavailable; a failed database read is not a successful empty recall.
  const row = get<SnapshotRow>('SELECT instrument,payload,hash FROM ditas_snapshots WHERE id=?', snapshotId);
  return verifiedWorkerContextFrom(row, snapshotId, instrumentId, expectedHash);
}

export type SnapshotRow = { instrument: string; payload: string; hash: string };
/** readVerifiedWorkerContextSnapshot over an already read ditas_snapshots row (any store), with the same checks. */
export function verifiedWorkerContextFrom(row: SnapshotRow | undefined, snapshotId: string, instrumentId: string, expectedHash?: string): VerifiedWorkerContextSnapshot | null {
  if (!/^snap_[a-f0-9]{64}$/.test(snapshotId) ||
      (expectedHash !== undefined && !/^[a-f0-9]{64}$/.test(expectedHash))) return null;
  try {
    if (!row || row.instrument !== instrumentId || row.hash !== sha256(row.payload) || snapshotId !== `snap_${row.hash}`) return null;
    const payload = JSON.parse(row.payload);
    const evidence = payload?.workerContextEvidence;
    const contextHash = payload?.workerContextHash;
    if (payload?.instrumentId === instrumentId && typeof contextHash === 'string' &&
      /^[a-f0-9]{64}$/.test(contextHash) && (expectedHash === undefined || contextHash === expectedHash) &&
      evidence?.schemaVersion === 'mia.worker-context.v1' && evidence.context?.candidate?.instrumentId === instrumentId &&
      sha256(canonical(evidence)) === contextHash) return { asOf: payload.asOf, context: evidence.context,
        contextHash, fingerprint: payload.fingerprint, recall: payload.recall, ticker: payload.ticker, workingMemory: payload.workingMemory,
        strategyRegimePolicy: payload.strategyRegimePolicy, f02Evidence: payload.f02Evidence };
    return null;
  } catch { return null; }
}

export function verifyWorkerContextSnapshot(snapshotId: string, instrumentId: string, expectedHash: string): boolean {
  return typeof expectedHash === 'string' && /^[a-f0-9]{64}$/.test(expectedHash) &&
    readVerifiedWorkerContextSnapshot(snapshotId, instrumentId, expectedHash) !== null;
}
