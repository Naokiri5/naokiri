import { z } from 'zod';
import { assessFastMemecoinResearch, reconstructDeepFuturesResearch } from '../choice/dualResearch.js';
import { fetchFuturesResearchSnapshot, type FuturesResearchSnapshot } from '../providers/binanceFuturesResearch.js';
import { latestTokenPairs, type DexPair } from '../providers/dexscreener.js';

/**
 * Bounded BrainOS research pass for the free serverless research mode.
 * Evidence only: it reuses the FAST and DEEP research functions, owns no decision, risk, order or ledger path,
 * and must stay importable without the persistent engine (no config, SQLite or database initialization).
 */
export const RESEARCH_SNAPSHOT_VERSION = 'mia.research-snapshot.v1';
export const RESEARCH_MAX_CANDIDATES = 20;
/** Each lane is bounded well below the function limit; a stalled provider can never hold the whole pass. */
export const RESEARCH_LANE_TIMEOUT_MS = 12_000;
/** A snapshot older than this is shown as stale. The schedule runs about every 15 minutes. */
export const RESEARCH_STALE_AFTER_MS = 45 * 60_000;
export const DEEP_RESEARCH_SYMBOL = 'BTCUSDT';

export const RESEARCH_FAILURE_REASONS = ['provider_unavailable', 'timeout', 'invalid_response'] as const;
export type ResearchFailureReason = typeof RESEARCH_FAILURE_REASONS[number];

const unavailable = z.strictObject({ status: z.literal('UNAVAILABLE'), reason: z.enum(RESEARCH_FAILURE_REASONS) });
const fastResult = z.looseObject({
  lane: z.literal('FAST_MEMECOIN'), rolloutMode: z.literal('RESEARCH_ONLY'), tradingAuthority: z.literal(false),
  status: z.string(), reason: z.string(), sourceAsOf: z.number(),
  candidates: z.array(z.looseObject({ eligibleForAutomation: z.literal(false) })).max(RESEARCH_MAX_CANDIDATES),
});
const deepResult = z.looseObject({
  lane: z.literal('DEEP_FUTURES'), rolloutMode: z.literal('RESEARCH_ONLY'), tradingAuthority: z.literal(false),
  symbol: z.string(), asOf: z.number(), state: z.string(), reason: z.string(),
});

export const researchSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(RESEARCH_SNAPSHOT_VERSION),
  capturedAt: z.iso.datetime(),
  rolloutMode: z.literal('RESEARCH_ONLY'),
  tradingAuthority: z.literal(false),
  fast: z.discriminatedUnion('status', [z.strictObject({ status: z.literal('OBSERVED'), result: fastResult }), unavailable]),
  deep: z.discriminatedUnion('status', [z.strictObject({ status: z.literal('OBSERVED'), result: deepResult }), unavailable]),
});
export type ResearchSnapshot = z.infer<typeof researchSnapshotSchema>;

export interface ResearchFetchers {
  fastPairs(): Promise<readonly DexPair[]>;
  deepSnapshot(): Promise<FuturesResearchSnapshot>;
}
export const defaultResearchFetchers: ResearchFetchers = {
  fastPairs: () => latestTokenPairs(30),
  deepSnapshot: () => fetchFuturesResearchSnapshot(DEEP_RESEARCH_SYMBOL),
};

class ResearchDeadline extends Error {}

/** Reject at the deadline or on abort; a late provider result is discarded and its rejection swallowed. */
function withDeadline<T>(work: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  work.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const expire = () => reject(new ResearchDeadline());
    if (signal?.aborted) return expire();
    const timer = setTimeout(expire, timeoutMs);
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', expire); };
    signal?.addEventListener('abort', expire, { once: true });
    work.then(value => { done(); resolve(value); }, error => { done(); reject(error); });
  });
}

/** Map any failure to a fixed category. Provider and driver text never leaves this function. */
export function researchFailureReason(error: unknown): ResearchFailureReason {
  if (error instanceof ResearchDeadline) return 'timeout';
  const message = error instanceof Error ? error.message : '';
  if (/\btimeout\b/i.test(message)) return 'timeout';
  if (/INVALID_|invalid JSON|exceeds byte limit|missing JSON|invalid provider/i.test(message)) return 'invalid_response';
  return 'provider_unavailable';
}

type Lane<R> = { status: 'OBSERVED'; result: R } | { status: 'UNAVAILABLE'; reason: ResearchFailureReason };

async function observeLane<T, S extends z.ZodType>(read: () => Promise<T>, build: (value: T) => unknown, schema: S,
  timeoutMs: number, signal?: AbortSignal): Promise<Lane<z.infer<S>>> {
  let value: T;
  try { value = await withDeadline(read(), timeoutMs, signal); }
  catch (error) { return { status: 'UNAVAILABLE', reason: researchFailureReason(error) }; }
  // A provider payload the research functions reject is an invalid response, not an outage.
  try { return { status: 'OBSERVED', result: schema.parse(build(value)) }; }
  catch { return { status: 'UNAVAILABLE', reason: 'invalid_response' }; }
}

export interface CollectResearchOptions {
  fetchers?: ResearchFetchers;
  now?: () => number;
  signal?: AbortSignal;
  laneTimeoutMs?: number;
}

/** Collect one validated snapshot. A failed lane is recorded as UNAVAILABLE; the pass itself does not throw for it. */
export async function collectResearchSnapshot(options: CollectResearchOptions = {}): Promise<ResearchSnapshot> {
  const { fetchers = defaultResearchFetchers, now = Date.now, signal, laneTimeoutMs = RESEARCH_LANE_TIMEOUT_MS } = options;
  const [fast, deep] = await Promise.all([
    observeLane(() => fetchers.fastPairs(), pairs => {
      const at = now();
      const result = assessFastMemecoinResearch(pairs, at, at);
      return { ...result, candidates: result.candidates.slice(0, RESEARCH_MAX_CANDIDATES) };
    }, fastResult, laneTimeoutMs, signal),
    observeLane(() => fetchers.deepSnapshot(), snapshot => reconstructDeepFuturesResearch(snapshot, now()), deepResult, laneTimeoutMs, signal),
  ]);
  return researchSnapshotSchema.parse({
    schemaVersion: RESEARCH_SNAPSHOT_VERSION, capturedAt: new Date(now()).toISOString(),
    rolloutMode: 'RESEARCH_ONLY', tradingAuthority: false, fast, deep,
  });
}
