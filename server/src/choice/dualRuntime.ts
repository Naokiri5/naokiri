import { config } from '../config.js';
import { bus } from '../core/bus.js';
import { sampleFuturesMarketTruth, type FuturesTruthObservation } from '../providers/binanceFuturesMarketTruth.js';
import { market } from '../market/store.js';
import { projectOrderFlowEvidence, type OrderFlowEvidence } from '../market/orderFlowEvidence.js';
import { isDbOpen } from '../db/db.js';
import type { DirectionForecast } from '../ditas/directionForecast.js';
import { captureObservedDirectionInput, type DirectionInputLineage } from '../ditas/directionInput.js';
import { INTERVAL_MS } from '../market/types.js';
import { persistFlinPreparation, prepareFlinDexSnapshot, type FlinIntakeResult,
  type FastRouteObservation, type FastSwapObservation, type FlinPreparation, type FlinPreparationEvidence } from '../market/flinQueue.js';
import { currentFuturesPremiumEvidence, fetchFuturesResearchSnapshot, futuresResearchInstrumentId,
  FUTURES_CONTEXT_MAX_AGE_MS, FUTURES_RESEARCH_SYMBOLS, type FuturesResearchSymbol } from '../providers/binanceFuturesResearch.js';
import { fetchFinalizedMintObservations, MAX_FAST_MINTS_PER_PASS, type MintObservation } from '../providers/solanaRpc.js';
import { FAST_ROUTE_QUOTE_MAX_AGE_MS, fetchFastRoundTripQuote } from '../providers/raydiumQuote.js';
import { fetchFinalizedPumpSwapSample } from '../providers/solanaPumpSwaps.js';
import { WRAPPED_SOL_MINT } from '../providers/solanaAddress.js';
import {
  describeFastPreparation, FAST_RESEARCH_MAX_AGE_MS, reconstructDeepFuturesResearch,
  type FastResearchResult, type DeepFuturesResearchResult,
} from './dualResearch.js';

/**
 * Running, bounded FAST/DEEP research using the existing market store and public futures feed.
 * This service does not create candidates for the canonical OMS or authorize any order.
 * PAPER and a future certified LIVE environment can consume the same observations.
 */
const DEEP_POLL_MS = 5 * 60_000;
export const DEEP_RESEARCH_MAX_AGE_MS = 20 * 60_000;
type FuturesReader = typeof fetchFuturesResearchSnapshot;
interface FastReaders {
  route?: typeof fetchFastRoundTripQuote;
  swaps?: typeof fetchFinalizedPumpSwapSample;
}

let fast: FastResearchResult | null = null;
let fastCheckedAt = 0;
let fastIntake: FlinIntakeResult | null = null;
let latestDeepSymbol: FuturesResearchSymbol | null = null;
const deepReadings = new Map<FuturesResearchSymbol, DeepReading>();
let deepAttemptAt = 0;
let nextSymbol = 0;
let running = false;

interface DeepReading {
  attemptAt: number;
  successAt: number;
  error: string | null;
  consecutiveFailures: number;
  result: DeepFuturesResearchResult | null;
  marketTruth: FuturesTruthObservation | null;
}

const emptyDeepReading: DeepReading = { attemptAt: 0, successAt: 0, error: null, consecutiveFailures: 0, result: null, marketTruth: null };

function deepReading(symbol: FuturesResearchSymbol | null): DeepReading {
  return symbol === null ? emptyDeepReading : deepReadings.get(symbol) ?? emptyDeepReading;
}

function deepStatus<Symbol extends FuturesResearchSymbol | null>(symbol: Symbol, now: number) {
  const reading = deepReading(symbol);
  const { result: cached, successAt } = reading;
  const stale = !cached || !successAt || now < successAt || now < cached.asOf
    || now - cached.asOf > DEEP_RESEARCH_MAX_AGE_MS
    || (cached.plan !== null && now >= cached.plan.expiresAt);
  const sample = reading.marketTruth;
  // A previous stream sample is never a current book, including after a restart
  // or on a read while the next research pass is running.
  const marketTruth = sample?.status === 'OBSERVED' && (now < sample.observedAt || now >= sample.expiresAt)
    ? { ...sample, status: 'STALE' as const, reason: 'SAMPLE_EXPIRED', evidence: null } : sample;
  const orderFlow = symbol === null ? null : projectOrderFlowEvidence(symbol, sample, now);
  if (!cached) return { ...reading, symbol, stale, marketTruth, orderFlow };
  // SMC evidence is tied to the closed 15m bar, not the polling clock or
  // the longer DEEP runtime freshness window. Do not re-time it on reads.
  const smc = cached.smcEvidence;
  const smcEvidence = !stale && Number.isSafeInteger(now) && smc &&
    (smc.expiresAt === null ? smc.status === 'INVALID' : now < smc.expiresAt) ? smc : null;
  const result = { ...cached, smcEvidence };
  const freshContext = <T extends { localAt: number }>(item: T | null) =>
    item && item.localAt <= now && now - item.localAt <= FUTURES_CONTEXT_MAX_AGE_MS ? item : null;
  const directionForecasts = Object.fromEntries(Object.entries(result.directionForecasts)
    .filter(([, forecast]) => !stale && forecast.asOf <= now && forecast.targetAt > now));
  // A forecast whose first path bar has closed is no longer prospective; show it as withdrawn rather than current.
  const adaptiveEvidence = Object.fromEntries(Object.entries(result.adaptiveEvidence ?? {}).map(([interval, evidence]) => [interval, {
    ...evidence, firstTouch: !stale && evidence.firstTouch && now < evidence.firstTouch.referenceAt + INTERVAL_MS[evidence.firstTouch.timeframe]
      ? evidence.firstTouch : null }]));
  return { ...reading, symbol, stale, marketTruth, orderFlow, result: { ...result, directionForecasts, adaptiveEvidence, marketContext: {
    funding: freshContext(result.marketContext.funding), openInterest: freshContext(result.marketContext.openInterest),
    ...(symbol === null ? {} : currentFuturesPremiumEvidence(result.marketContext, symbol, now)),
  } } };
}

export interface DualResearchRuntimeStatus {
  version: 'dual-runtime-v1';
  /** Server observation clock, not a source market timestamp. */
  asOf: number;
  tradingAuthority: false;
  backgroundRunning: boolean;
  fast: { checkedAt: number; stale: boolean; result: FastResearchResult | null; launchIntake: FlinIntakeResult | null };
  deep: DeepReading & { symbol: FuturesResearchSymbol | null; stale: boolean; orderFlow: OrderFlowEvidence | null };
  deepInstruments: (DeepReading & { instrumentId: string; symbol: FuturesResearchSymbol; stale: boolean; orderFlow: OrderFlowEvidence | null })[];
}

interface DualResearchPass extends DualResearchRuntimeStatus {
  directionForecastCaptures: { forecast: DirectionForecast; inputLineage: DirectionInputLineage }[];
}

/** A snapshot is always explicitly labeled stale; old plans must never be treated as fresh. */
export function dualResearchStatus(now = Date.now()): DualResearchRuntimeStatus {
  const fastStale = !fast || !Number.isSafeInteger(fast.sourceAsOf)
    || fast.sourceAsOf <= 0 || fast.sourceAsOf !== market.dexFetchedAt || now < fastCheckedAt
    || now < fast.sourceAsOf || now - fast.sourceAsOf > FAST_RESEARCH_MAX_AGE_MS;
  return {
    version: 'dual-runtime-v1', asOf: now, tradingAuthority: false, backgroundRunning: running,
    fast: { checkedAt: fastCheckedAt, stale: fastStale, result: fast && {
      ...fast, candidates: fast.candidates.map((candidate) => {
        const route = candidate.routeObservation;
        if (!route || (now >= route.observedAt && now < route.expiresAt)) return candidate;
        return { ...candidate, routeObservation: { ...route, status: 'STALE', quote: null } };
      }),
    }, launchIntake: fastIntake },
    deep: deepStatus(latestDeepSymbol, now),
    deepInstruments: FUTURES_RESEARCH_SYMBOLS.map((symbol) => ({
      instrumentId: futuresResearchInstrumentId(symbol), ...deepStatus(symbol, now),
    })),
  };
}

async function observeQuote(mintAddress: string, sourceAsOf: number,
  read: typeof fetchFastRoundTripQuote, now: () => number): Promise<FastRouteObservation> {
  const attemptedAt = now();
  const expiresAt = attemptedAt + FAST_ROUTE_QUOTE_MAX_AGE_MS;
  try {
    const quote = await read(mintAddress);
    if (!quote) return { observedAt: attemptedAt, expiresAt, status: 'NO_ROUTE', quote: null };
    if (quote.mintAddress === mintAddress && quote.checkedAt >= sourceAsOf && quote.completedAt >= quote.checkedAt &&
        quote.completedAt <= Date.now() && Date.now() - quote.checkedAt <= FAST_ROUTE_QUOTE_MAX_AGE_MS) {
      return { observedAt: quote.checkedAt, expiresAt: quote.checkedAt + FAST_ROUTE_QUOTE_MAX_AGE_MS, status: 'OBSERVED', quote };
    }
  } catch { /* Provider health records transport errors. The candidate retains its original restrictions. */ }
  return { observedAt: attemptedAt, expiresAt, status: 'UNAVAILABLE', quote: null };
}

async function observeSwaps(query: Parameters<typeof fetchFinalizedPumpSwapSample>[0], sourceAsOf: number,
  read: typeof fetchFinalizedPumpSwapSample): Promise<FastSwapObservation> {
  try {
    const sample = await read(query);
    if (sample.mintAddress === query.mintAddress && sample.poolAddress === query.poolAddress &&
        sample.quoteAddress === query.quoteAddress && sample.sampledAt >= sourceAsOf && sample.sampledAt <= Date.now()) {
      return { status: sample.status, sample };
    }
  } catch { /* Keep an unavailable observation instead of marking the cohort as empty. */ }
  return { status: 'UNAVAILABLE', sample: null };
}

function collectFastObservations(prepared: FlinPreparation, mints: ReadonlyMap<string, MintObservation>,
  readers: FastReaders, now: () => number): Promise<FlinPreparationEvidence> | undefined {
  const eligibleRoute = prepared.candidates.find(({ pair, safety, knownQuote }) =>
    knownQuote && safety.requiredDexEvidenceComplete && !safety.hardLaunchRisk &&
    mints.get(pair.baseAddress)?.status === 'MINT_CHECKS_PASSED');
  const pumpPool = prepared.candidates.find(({ pair }) => pair.dexId === 'pumpfun' && pair.quoteAddress === WRAPPED_SOL_MINT);
  if (!eligibleRoute && !pumpPool) return;
  return Promise.all([
    eligibleRoute && observeQuote(eligibleRoute.pair.baseAddress, prepared.sourceAsOf, readers.route ?? fetchFastRoundTripQuote, now),
    pumpPool && observeSwaps({ mintAddress: pumpPool.pair.baseAddress, poolAddress: pumpPool.pair.pairAddress, quoteAddress: WRAPPED_SOL_MINT },
      prepared.sourceAsOf, readers.swaps ?? fetchFinalizedPumpSwapSample),
  ]).then(([route, swaps]) => ({ mints,
    ...(eligibleRoute && route ? { route: { mintAddress: eligibleRoute.pair.baseAddress, observation: route } } : {}),
    ...(pumpPool && swaps ? { swaps: { candidateId: pumpPool.id, observation: swaps } } : {}),
  }));
}

/**
 * Invoked by MIA's existing background lane after the canonical provider refresh.
 * FAST uses already-fetched DEX data, DEEP rotates through at most one futures symbol
 * per five minutes. Provider failure never blocks risk, exits, or the scanner.
 */
export async function runDualResearchPass(
  reader: FuturesReader = fetchFuturesResearchSnapshot,
  requestedAt?: number,
  stillCurrent: () => boolean = () => true,
  mintReader = fetchFinalizedMintObservations,
  fastReaders: FastReaders = {},
  truthReader?: typeof sampleFuturesMarketTruth,
): Promise<DualResearchPass> {
  const startedAt = Date.now();
  const now = requestedAt ?? startedAt;
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error('INVALID_DUAL_RESEARCH_TIME');
  let directionForecastCaptures: DualResearchPass['directionForecastCaptures'] = [];
  if (running || process.env.MIA_DUAL_RESEARCH === '0' || !stillCurrent())
    return { ...dualResearchStatus(now), directionForecastCaptures };
  const observedNow = requestedAt === undefined ? Date.now : () => now + Math.max(0, Date.now() - startedAt);
  running = true;
  try {
    try {
      const sourceAsOf = market.dexFetchedAt;
      const sourceStale = sourceAsOf <= 0 || sourceAsOf > now || now - sourceAsOf > FAST_RESEARCH_MAX_AGE_MS;
      if (!fast || fast.sourceAsOf !== sourceAsOf || now < fastCheckedAt ||
          (fast.reason === 'DEX_SOURCE_STALE_OR_MISSING') !== sourceStale) {
        let prepared = prepareFlinDexSnapshot(market.dex, sourceAsOf, now);
        const batch = [...new Set(prepared.candidates.filter(({ knownQuote, safety }) =>
          knownQuote && safety.requiredDexEvidenceComplete && !safety.hardLaunchRisk)
          .map((row) => row.pair.baseAddress))].slice(0, MAX_FAST_MINTS_PER_PASS);
        let mintSourceStatus: FastResearchResult['mintSourceStatus'] = 'NOT_CHECKED';
        const mints = new Map<string, MintObservation>();
        if (batch.length) {
          try {
            for (const observation of await mintReader(batch)) {
              if (batch.includes(observation.mintAddress) && observation.checkedAt >= sourceAsOf && observation.checkedAt <= Date.now()) {
                mints.set(observation.mintAddress, observation);
              }
            }
            mintSourceStatus = mints.size ? 'OBSERVED' : 'UNAVAILABLE';
          } catch { mintSourceStatus = 'UNAVAILABLE'; }
        }
        if (stillCurrent() && market.dexFetchedAt === sourceAsOf) {
          let evidence: FlinPreparationEvidence = { mints };
          const observations = observedNow() <= prepared.expiresAt ? collectFastObservations(prepared, mints, fastReaders, observedNow) : undefined;
          if (observations) evidence = await observations;
          const finishedAt = observedNow();
          if (prepared.status === 'OK' && finishedAt > prepared.expiresAt) {
            prepared = prepareFlinDexSnapshot([], sourceAsOf, finishedAt);
            mints.clear();
            evidence = { mints };
            mintSourceStatus = 'NOT_CHECKED';
          }
          // The generation is checked again under the existing FLIN write lock.
          if (stillCurrent() && market.dexFetchedAt === sourceAsOf) {
            const isCurrent = () => stillCurrent() && market.dexFetchedAt === sourceAsOf;
            const intake = isDbOpen() ? persistFlinPreparation(prepared, evidence, isCurrent) : null;
            if (isCurrent()) {
              fastIntake = intake;
              fast = describeFastPreparation(prepared, evidence, mintSourceStatus);
              fastCheckedAt = now;
            }
          }
        }
      }
    } catch {
      // A failed evaluation cannot keep a previously valid FAST result.
      if (stillCurrent()) { fast = null; fastCheckedAt = now; fastIntake = null; }
    }
    if (stillCurrent() && (!deepAttemptAt || now - deepAttemptAt >= DEEP_POLL_MS || now < deepAttemptAt)) {
      const symbol = FUTURES_RESEARCH_SYMBOLS[nextSymbol];
      nextSymbol = (nextSymbol + 1) % FUTURES_RESEARCH_SYMBOLS.length;
      deepAttemptAt = now;
      const previous = deepReading(symbol);
      // Independent bounded public sample; never assign its newer timestamps to
      // the earlier closed-candle hypothesis. Failures do not stop REST research.
      const truth = truthReader ?? (!config.offline ? sampleFuturesMarketTruth : undefined);
      const sampling = truth ? Promise.resolve().then(() => truth(symbol, stillCurrent)).catch(() => null)
        : Promise.resolve(null);
      const reading = (async () => {
        try { return { ok: true as const, value: await reader(symbol, now - 2000) }; }
        catch (error) { return { ok: false as const, error }; }
      })();
      const [rest, sample] = await Promise.all([reading, sampling]);
      const finishedAt = observedNow();
      const marketTruth = sample && sample.symbol === symbol && sample.tradingAuthority === false &&
        sample.source === 'binance-usdm-public-stream-sample' && Number.isSafeInteger(sample.startedAt) &&
        Number.isSafeInteger(sample.observedAt) && sample.startedAt >= now &&
        sample.observedAt >= sample.startedAt && sample.observedAt <= finishedAt &&
        Number.isSafeInteger(sample.expiresAt) ? sample : null;
      let changed = false;
      try {
        if (!rest.ok) throw rest.error;
        const snapshot = rest.value;
        if (stillCurrent()) {
          // Reject a response from the wrong instrument or an impossible future snapshot.
          if (snapshot.symbol !== symbol || snapshot.asOf > now || snapshot.asOf <= 0)
            throw new Error('FUTURES_SNAPSHOT_IDENTITY_MISMATCH');
          // Freeze the locally visible prefix before fitting. The chart cutoff still selects only previously closed bars.
          const capturedAt = observedNow();
          const result = reconstructDeepFuturesResearch(snapshot, capturedAt);
          directionForecastCaptures = Object.values(result.directionForecasts).flatMap(forecast => {
            const inputLineage = captureObservedDirectionInput(forecast, snapshot.candles[forecast.horizon], snapshot.asOf);
            return inputLineage ? [{ forecast, inputLineage }] : [];
          });
          deepReadings.set(symbol, { result, attemptAt: now, successAt: now, error: null, consecutiveFailures: 0, marketTruth });
          latestDeepSymbol = symbol;
          changed = true;
        }
      } catch (error: unknown) {
        // A failed refresh invalidates only this instrument's current evidence.
        if (stillCurrent()) {
          deepReadings.set(symbol, { ...previous, attemptAt: now, result: null, marketTruth,
            error: String(error instanceof Error ? error.message : error).slice(0, 200),
            consecutiveFailures: previous.consecutiveFailures + 1,
          });
          latestDeepSymbol = symbol;
          changed = true;
        }
      }
      // S51 has a maximum three-second lifetime. Notify the existing health-topic
      // subscribers after the fenced state update, independently of the periodic
      // dashboard poll. This is an invalidation, not an observation or authority;
      // the authenticated read path still computes freshness at request time.
      if (changed && stillCurrent()) {
        try { bus.publish('health', { type: 'deep-research-refresh', instrumentId: futuresResearchInstrumentId(symbol), at: observedNow() }); }
        catch { console.error('DEEP research telemetry publication failed'); }
      }
    }
  } finally {
    running = false;
  }
  return { ...dualResearchStatus(observedNow()), directionForecastCaptures };
}

/** Test isolation only; not an API endpoint or a trading control. */
export function _resetDualResearchForTests() {
  fast = null; fastCheckedAt = 0; fastIntake = null;
  deepReadings.clear(); latestDeepSymbol = null; deepAttemptAt = 0; nextSymbol = 0; running = false;
}
