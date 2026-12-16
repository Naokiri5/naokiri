import { createHash } from 'node:crypto';
import { TradeBarBuilder, type TradeBar, type TradeBarConfig } from '../market/tradeBars.js';
import { assessVolumeSpike, VOLUME_SPIKE_POLICY_V1, type VolumeSpikeAssessment, type VolumeSpikeVerdict } from '../market/volumeSpike.js';
import type { HistoricalEvent, HistoricalVenue } from './tape-reader.js';

type Book = Extract<HistoricalEvent, { type: 'BOOK_TICK' }>;
export interface ReplayProbe {
  side: 'buy' | 'sell'; qtyFp: bigint;
}
export interface ReplayOptions {
  venue: HistoricalVenue; symbol: string; latencyMs: number; maxWaitMs: number;
  /** Conservative additional cost beyond observed bid/ask. */
  feeBps: number; slippageBps: number;
}
export interface ReplayObservation {
  signalTsMs: number; dueTsMs: number; observedTsMs: number | null;
  side: ReplayProbe['side']; qtyFp: bigint; status: 'OBSERVED' | 'INSUFFICIENT_DEPTH' | 'EXPIRED' | 'END_OF_TAPE';
  priceFp: bigint | null; feeQuoteFp: bigint | null;
}
const SCALE = 1_000_000_000n, BPS = 10_000n;
const MAX_PENDING = 1024;
const encode = (v: unknown) => JSON.stringify(v, (_, value) => typeof value === 'bigint' ? value.toString() : value);
const safe = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

type ReplayStatus = ReplayObservation['status'] | 'PARTIALLY_OBSERVED';
type ScheduledProbe<P extends ReplayProbe> = {
  probe: P; signalTsMs: number; dueTsMs: number; decisionPriceFp: bigint;
};
type ProbeEvidence<P extends ReplayProbe> = ScheduledProbe<P> & {
  status: ReplayStatus; observedTsMs: number | null; filledQtyFp: bigint;
  arrivalPriceFp: bigint | null; priceFp: bigint | null; feeQuoteFp: bigint | null;
};

function validatedOptions(options: Readonly<ReplayOptions>): ReplayOptions {
  const o = { ...options };
  if (!['BINANCE_SPOT', 'BINANCE_FUTURES', 'SOLANA_JUPITER'].includes(o.venue) ||
      typeof o.symbol !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(o.symbol) ||
      !safe(o.latencyMs, 1, 86_400_000) || !safe(o.maxWaitMs, 0, 86_400_000) ||
      !safe(o.feeBps, 0, 10_000) || !safe(o.slippageBps, 0, 9_999))
    throw new Error('INVALID_REPLAY_OPTIONS');
  return o;
}

const MAX_FP = 10n ** 39n - 1n;
function validProbe(p: ReplayProbe): boolean {
  return p !== null && typeof p === 'object' && (p.side === 'buy' || p.side === 'sell') &&
    typeof p.qtyFp === 'bigint' && p.qtyFp > 0n && p.qtyFp <= MAX_FP;
}
function sidePrice(book: Book, side: ReplayProbe['side']): bigint {
  return side === 'buy' ? book.askFp : book.bidFp;
}

/** One causal execution-evidence kernel; both simple probes and bundles share observed-depth consumption,
 * virtual-clock expiry, price adjustment and fee arithmetic. No order or settlement authority.
 */
async function observeBookProbes<P extends ReplayProbe>(
  events: AsyncIterable<HistoricalEvent> | Iterable<HistoricalEvent>,
  o: Readonly<ReplayOptions>,
  allowPartial: boolean,
  distinctTimestamp: boolean,
  onBook: (event: Readonly<Book>) => readonly P[],
  onEvent: (event: Readonly<HistoricalEvent>) => void,
  onObservation: (observation: Readonly<ProbeEvidence<P>>) => void,
) {
  let last = -1, lastBookTime = -1, eventsProcessed = 0, matchingBooks = 0, probes = 0;
  const pending: ScheduledProbe<P>[] = [];
  function finish(p: ScheduledProbe<P>, status: ReplayStatus, at: number | null,
    filledQtyFp = 0n, arrivalPriceFp: bigint | null = null, priceFp: bigint | null = null) {
    const feeQuoteFp = priceFp === null ? null : ceilDiv(priceFp * filledQtyFp * BigInt(o.feeBps), SCALE * BPS);
    onObservation(Object.freeze({ ...p, status, observedTsMs: at, filledQtyFp, arrivalPriceFp, priceFp, feeQuoteFp }));
  }
  for await (const event of events) {
    if (!safe(event.tsMs, 0, Number.MAX_SAFE_INTEGER) || event.tsMs < last) throw new Error('REPLAY_NON_MONOTONIC');
    last = event.tsMs; eventsProcessed++;
    onEvent(event);
    const relevant = event.type === 'BOOK_TICK' && event.venue === o.venue && event.symbol === o.symbol;
    if (relevant) {
      if (typeof event.bidFp !== 'bigint' || typeof event.askFp !== 'bigint' || typeof event.bidQtyFp !== 'bigint' ||
          typeof event.askQtyFp !== 'bigint' || event.bidFp <= 0n || event.askFp < event.bidFp ||
          event.bidQtyFp < 0n || event.askQtyFp < 0n || event.askFp > MAX_FP ||
          event.bidQtyFp > MAX_FP || event.askQtyFp > MAX_FP) throw new Error('REPLAY_INVALID_BOOK');
      matchingBooks++;
    }
    // A bundle run never replenishes displayed liquidity from repeated same-timestamp snapshots.
    const executable = relevant && (!distinctTimestamp || lastBookTime !== last);
    if (executable) lastBookTime = last;
    const available = executable ? { buy: event.askQtyFp, sell: event.bidQtyFp } : { buy: 0n, sell: 0n };
    while (pending.length && pending[0].dueTsMs <= last) {
      const p = pending[0];
      if (last - p.dueTsMs > o.maxWaitMs) { pending.shift(); finish(p, 'EXPIRED', null); continue; }
      if (!executable) break;
      pending.shift();
      const { qtyFp, side } = p.probe, depth = available[side], arrival = sidePrice(event, side);
      if (depth === 0n || (!allowPartial && qtyFp > depth)) {
        finish(p, 'INSUFFICIENT_DEPTH', last, 0n, arrival); continue;
      }
      const filled = qtyFp > depth ? depth : qtyFp;
      available[side] -= filled;
      const price = side === 'buy'
        ? ceilDiv(arrival * (BPS + BigInt(o.slippageBps)), BPS)
        : arrival * (BPS - BigInt(o.slippageBps)) / BPS;
      if (price <= 0n) throw new Error('REPLAY_INVALID_EXECUTION_PRICE');
      finish(p, filled === qtyFp ? 'OBSERVED' : 'PARTIALLY_OBSERVED', last, filled, arrival, price);
    }
    if (!executable) continue;
    for (const probe of onBook(Object.freeze({ ...event }))) {
      if (!validProbe(probe) || !Number.isSafeInteger(last + o.latencyMs)) throw new Error('INVALID_REPLAY_PROBE');
      if (pending.length >= MAX_PENDING) throw new Error('REPLAY_QUEUE_LIMIT');
      pending.push({ probe: Object.freeze({ ...probe }), signalTsMs: last, dueTsMs: last + o.latencyMs,
        decisionPriceFp: sidePrice(event, probe.side) });
      probes++;
    }
  }
  for (const p of pending) finish(p, 'END_OF_TAPE', null);
  return { eventsProcessed, matchingBooks, probes };
}

/** Deterministic execution-cost research, NOT a second OMS or a portfolio backtest.
 * A probe observes only a later book at or after its due time. No fill is invented
 * between observations or after EOF. Funding/launch events are evidence only.
 * Run a single venue/instrument at a time; no cross-asset aggregation.
 * Trusted, fresh research callback per run; no sandbox for arbitrary JS.
 */
export async function replayBookProbes(
  events: AsyncIterable<HistoricalEvent> | Iterable<HistoricalEvent>,
  options: Readonly<ReplayOptions>,
  onBook: (event: Readonly<Book>) => ReplayProbe | null,
  onObservation: (observation: Readonly<ReplayObservation>) => void = () => {},
) {
  const o = validatedOptions(options);
  const digest = createHash('sha256');
  digest.update(encode({ version: 1, ...o }) + '\n');
  let observed = 0, insufficient = 0, expired = 0, endOfTape = 0;
  const counts = await observeBookProbes(events, o, false, false, event => {
    const p = onBook(event);
    return p === null ? [] : [p];
  }, event => digest.update(encode(event) + '\n'), p => {
    if (p.status === 'PARTIALLY_OBSERVED') throw new Error('REPLAY_UNEXPECTED_PARTIAL');
    const row = Object.freeze({
      signalTsMs: p.signalTsMs, dueTsMs: p.dueTsMs, side: p.probe.side, qtyFp: p.probe.qtyFp,
      status: p.status, observedTsMs: p.observedTsMs, priceFp: p.priceFp, feeQuoteFp: p.feeQuoteFp,
    });
    digest.update(encode(row) + '\n');
    if (row.status === 'OBSERVED') observed++;
    else if (row.status === 'INSUFFICIENT_DEPTH') insufficient++;
    else if (row.status === 'EXPIRED') expired++;
    else endOfTape++;
    onObservation(row);
  });
  return {
    version: 1, evidence: 'RESEARCH_UNVERIFIED_TAPE' as const, tradingAuthority: false as const,
    ...counts, observed, insufficient, expired, endOfTape, determinismHash: digest.digest('hex'),
  };
}

export interface BundleReplayPlan {
  bundleId: string;
  /** The decision must correspond to an actual matching book on the tape. No nearest/future fill fallback. */
  decisionTsMs: number;
  /** Execution order matters; legs are attempted sequentially against one observed depth budget per side. */
  legs: readonly (ReplayProbe & { legId: string })[];
}
export interface BundleReplayOptions extends ReplayOptions {
  /** Models an individual leg's observed capacity, NOT venue atomicity or real partial fills. */
  allowPartial: boolean;
}
type BundleStatus = ReplayStatus | 'DECISION_BOOK_MISSING';
export interface BundleLegEvidence {
  bundleId: string;
  legId: string;
  side: ReplayProbe['side'];
  requestedQtyFp: bigint;
  filledQtyFp: bigint;
  remainingQtyFp: bigint;
  decisionTsMs: number;
  dueTsMs: number;
  observedTsMs: number | null;
  decisionPriceFp: bigint | null;
  arrivalPriceFp: bigint | null;
  simulatedPriceFp: bigint | null;
  status: BundleStatus;
  /** Positive is adverse to the order direction; favorable price moves may be negative. Quote units use 1e9. */
  marketMoveQuoteFp: bigint | null;
  slippageQuoteFp: bigint | null;
  feeQuoteFp: bigint | null;
  shortfallQuoteFp: bigint | null;
}
interface BundleProbe extends ReplayProbe {
  bundleId: string; legId: string; order: number;
}
function signedCeilDiv(a: bigint, b: bigint) {
  return a > 0n ? ceilDiv(a, b) : a / b; // BigInt truncation toward zero is ceiling for negative values.
}
function bundleLegEvidence(p: ProbeEvidence<BundleProbe>): BundleLegEvidence {
  const sign = p.probe.side === 'buy' ? 1n : -1n;
  // Market movement and execution slippage use the actually observed quantity only. No valuation of unobserved amounts.
  const marketMoveQuoteFp = p.priceFp === null || p.arrivalPriceFp === null ? null :
    signedCeilDiv(sign * (p.arrivalPriceFp - p.decisionPriceFp) * p.filledQtyFp, SCALE);
  const slippageQuoteFp = p.priceFp === null || p.arrivalPriceFp === null ? null :
    signedCeilDiv(sign * (p.priceFp - p.arrivalPriceFp) * p.filledQtyFp, SCALE);
  const shortfallQuoteFp = marketMoveQuoteFp === null || slippageQuoteFp === null || p.feeQuoteFp === null
    ? null : marketMoveQuoteFp + slippageQuoteFp + p.feeQuoteFp;
  return {
    bundleId: p.probe.bundleId, legId: p.probe.legId, side: p.probe.side,
    decisionTsMs: p.signalTsMs, dueTsMs: p.dueTsMs, observedTsMs: p.observedTsMs,
    requestedQtyFp: p.probe.qtyFp, filledQtyFp: p.filledQtyFp, remainingQtyFp: p.probe.qtyFp - p.filledQtyFp,
    decisionPriceFp: p.decisionPriceFp, arrivalPriceFp: p.arrivalPriceFp, simulatedPriceFp: p.priceFp,
    status: p.status, marketMoveQuoteFp, slippageQuoteFp, feeQuoteFp: p.feeQuoteFp, shortfallQuoteFp,
  };
}

/** Fixed-cohort bundle execution backtest over the existing historical book kernel.
 * One venue/instrument (one quote unit) per run; bounded cohort, at most five legs per bundle.
 * An observed leg is hypothetical evidence, NOT a settled venue order. No atomicity, replacement,
 * unobserved fills, fees on unobserved quantity, or portfolio/strategy PnL is inferred.
 * Decision plans are inputs from an external, causally prepared strategy; this replay cannot prove that source's causality.
 */
export async function replayBundleExecution(
  events: AsyncIterable<HistoricalEvent> | Iterable<HistoricalEvent>,
  options: Readonly<BundleReplayOptions>,
  cohort: readonly BundleReplayPlan[],
) {
  const o = validatedOptions({
    venue: options.venue, symbol: options.symbol, latencyMs: options.latencyMs,
    maxWaitMs: options.maxWaitMs, feeBps: options.feeBps, slippageBps: options.slippageBps,
  });
  if (typeof options.allowPartial !== 'boolean' || !Array.isArray(cohort) || cohort.length === 0 || cohort.length > MAX_PENDING)
    throw new Error('INVALID_BUNDLE_REPLAY_COHORT');
  // Copy the policy and cohort before any await. Identity order is explicit and cannot mutate mid-replay.
  const allowPartial = options.allowPartial, id = /^[A-Za-z0-9_.:-]{1,128}$/;
  const bundleIds = new Set<string>(), plansByTime = new Map<number, BundleProbe[]>();
  const canonical: Array<{ decisionTsMs: number; probe: BundleProbe }> = [];
  for (const bundle of cohort) {
    if (!bundle || typeof bundle.bundleId !== 'string' || !id.test(bundle.bundleId) || bundleIds.has(bundle.bundleId) ||
        !safe(bundle.decisionTsMs, 0, Number.MAX_SAFE_INTEGER - o.latencyMs) ||
        !Array.isArray(bundle.legs) || bundle.legs.length === 0 || bundle.legs.length > 5)
      throw new Error('INVALID_BUNDLE_REPLAY_PLAN');
    bundleIds.add(bundle.bundleId);
    const legIds = new Set<string>(), at = plansByTime.get(bundle.decisionTsMs) ?? [];
    for (const leg of bundle.legs) {
      if (!validProbe(leg) || typeof leg.legId !== 'string' || !id.test(leg.legId) || legIds.has(leg.legId))
        throw new Error('INVALID_BUNDLE_REPLAY_LEG');
      if (canonical.length >= MAX_PENDING) throw new Error('BUNDLE_REPLAY_COHORT_LIMIT');
      legIds.add(leg.legId);
      const probe = { bundleId: bundle.bundleId, legId: leg.legId, side: leg.side, qtyFp: leg.qtyFp, order: canonical.length };
      canonical.push({ decisionTsMs: bundle.decisionTsMs, probe });
      at.push(probe);
    }
    plansByTime.set(bundle.decisionTsMs, at);
  }
  const cohortHash = createHash('sha256').update(encode({
    version: 1, venue: o.venue, symbol: o.symbol, legs: canonical,
  })).digest('hex');
  const tape = createHash('sha256'), digest = createHash('sha256');
  digest.update(encode({ version: 1, cohortHash, ...o, allowPartial }) + '\n');
  const outcomes = new Map<number, BundleLegEvidence>();
  const counts = await observeBookProbes(events, o, allowPartial, true, event => {
    const plans = plansByTime.get(event.tsMs) ?? [];
    plansByTime.delete(event.tsMs);
    return plans;
  }, event => {
    const row = encode(event) + '\n';
    tape.update(row);
    digest.update(row);
  }, p => outcomes.set(p.probe.order, bundleLegEvidence(p)));
  const legs = canonical.map(({ decisionTsMs, probe }): BundleLegEvidence => outcomes.get(probe.order) ?? ({
    bundleId: probe.bundleId, legId: probe.legId, side: probe.side,
    decisionTsMs, dueTsMs: decisionTsMs + o.latencyMs, observedTsMs: null,
    requestedQtyFp: probe.qtyFp, filledQtyFp: 0n, remainingQtyFp: probe.qtyFp,
    decisionPriceFp: null, arrivalPriceFp: null, simulatedPriceFp: null, status: 'DECISION_BOOK_MISSING',
    marketMoveQuoteFp: null, slippageQuoteFp: null, feeQuoteFp: null, shortfallQuoteFp: null,
  }));
  const statuses: Record<BundleStatus, number> = {
    OBSERVED: 0, PARTIALLY_OBSERVED: 0, INSUFFICIENT_DEPTH: 0, EXPIRED: 0, END_OF_TAPE: 0, DECISION_BOOK_MISSING: 0,
  };
  const bundleStates = new Map<string, { allObserved: boolean; anyObserved: boolean }>();
  let observedShortfallQuoteFp = 0n, observedFeesQuoteFp = 0n;
  for (const row of legs) {
    statuses[row.status]++;
    observedShortfallQuoteFp += row.shortfallQuoteFp ?? 0n;
    observedFeesQuoteFp += row.feeQuoteFp ?? 0n;
    const state = bundleStates.get(row.bundleId) ?? { allObserved: true, anyObserved: false };
    state.allObserved &&= row.status === 'OBSERVED';
    state.anyObserved ||= row.filledQtyFp > 0n;
    bundleStates.set(row.bundleId, state);
    digest.update(encode(row) + '\n');
  }
  const bundles = { fullyObserved: 0, partiallyObserved: 0, noneObserved: 0 };
  for (const state of bundleStates.values()) {
    if (state.allObserved) bundles.fullyObserved++;
    else if (state.anyObserved) bundles.partiallyObserved++;
    else bundles.noneObserved++;
  }
  return Object.freeze({
    version: 1 as const, evidence: 'RESEARCH_UNVERIFIED_TAPE' as const, tradingAuthority: false as const,
    options: Object.freeze({ ...o, allowPartial }), cohortHash, tapeHash: tape.digest('hex'),
    determinismHash: digest.digest('hex'), ...counts,
    statuses: Object.freeze(statuses), bundles: Object.freeze(bundles),
    legs: Object.freeze(legs.map(leg => Object.freeze(leg))),
    // Expiry/EOF is an unresolved research observation, not proof of a failed or submitted external order.
    unresolvedLegs: statuses.EXPIRED + statuses.END_OF_TAPE,
    rejectedLegs: statuses.INSUFFICIENT_DEPTH + statuses.DECISION_BOOK_MISSING,
    observedShortfallQuoteFp, observedFeesQuoteFp,
  });
}
export type BundleReplayReport = Awaited<ReturnType<typeof replayBundleExecution>>;

/** Only identical decision cohorts and tapes can be compared. Cost deltas use matched fully observed legs,
 * explicitly disclosing all excluded partial/non-observed legs, so faster/cheaper rejection cannot masquerade as savings.
 */
export function compareBundleReplayReports(baseline: BundleReplayReport, candidate: BundleReplayReport) {
  if (baseline.version !== candidate.version || baseline.cohortHash !== candidate.cohortHash ||
      baseline.tapeHash !== candidate.tapeHash || baseline.legs.length === 0 || baseline.legs.length !== candidate.legs.length)
    throw new Error('INCOMPARABLE_BUNDLE_REPLAY_COHORT');
  let matched = 0, baselineQuoteFp = 0n, candidateQuoteFp = 0n;
  for (let i = 0; i < baseline.legs.length; i++) {
    const a = baseline.legs[i], b = candidate.legs[i];
    if (a.bundleId !== b.bundleId || a.legId !== b.legId || a.side !== b.side ||
        a.requestedQtyFp !== b.requestedQtyFp || a.decisionTsMs !== b.decisionTsMs ||
        a.decisionPriceFp !== b.decisionPriceFp)
      throw new Error('INCOMPARABLE_BUNDLE_REPLAY_COHORT');
    if (a.status !== 'OBSERVED' || b.status !== 'OBSERVED' ||
        a.filledQtyFp !== a.requestedQtyFp || b.filledQtyFp !== b.requestedQtyFp ||
        a.shortfallQuoteFp === null || b.shortfallQuoteFp === null) continue;
    matched++;
    baselineQuoteFp += a.shortfallQuoteFp;
    candidateQuoteFp += b.shortfallQuoteFp;
  }
  return {
    evidence: 'MATCHED_RESEARCH_EXECUTION_COST_ONLY' as const, tradingAuthority: false as const,
    matchedFullyObservedLegs: matched, excludedLegs: baseline.legs.length - matched,
    entireCohortObserved: matched === baseline.legs.length,
    baselineStatuses: { ...baseline.statuses }, candidateStatuses: { ...candidate.statuses },
    baselineShortfallQuoteFp: matched ? baselineQuoteFp : null,
    candidateShortfallQuoteFp: matched ? candidateQuoteFp : null,
    shortfallDeltaQuoteFp: matched ? candidateQuoteFp - baselineQuoteFp : null,
  };
}

export interface TradeEvidenceOptions {
  venue: HistoricalVenue; symbol: string;
  bars: Omit<TradeBarConfig, 'instrumentId'>;
  /** Intervals assessed together for persistence, finest first; each must be a configured bar interval. */
  detectorIntervalsMs: readonly number[];
  /** Launch time for launch-age confidence, when known. */
  launchTsMs?: number;
}
export interface TradeEvidenceAssessment { atMs: number; barStartMs: number; assessment: VolumeSpikeAssessment }

/**
 * Deterministic replay of trade-built bars and FAST volume assessments through the SAME `TradeBarBuilder` and
 * `assessVolumeSpike` used for live evidence. The tape's event time is used as the receive clock, so finalization and
 * duplicate handling match live, but feed delay is not modelled: late and future-dated quarantine paths are not
 * exercised by replay. Evidence only: no orders, capital or promotion.
 */
export async function replayTradeEvidence(
  events: AsyncIterable<HistoricalEvent> | Iterable<HistoricalEvent>,
  options: Readonly<TradeEvidenceOptions>,
  onAssessment: (row: Readonly<TradeEvidenceAssessment>) => void = () => {},
) {
  const finest = options.detectorIntervalsMs[0];
  if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(options.symbol) || options.detectorIntervalsMs.length === 0 ||
      // Finest first, strictly ascending: the first entry is the assessment cadence, so an unsorted list would skip bars.
      options.detectorIntervalsMs.some((v, i, a) => i > 0 && !(v > a[i - 1])) ||
      !options.detectorIntervalsMs.every((i) => options.bars.intervalsMs.includes(i)) ||
      (options.launchTsMs !== undefined && !safe(options.launchTsMs, 0, Number.MAX_SAFE_INTEGER)))
    throw new Error('INVALID_TRADE_REPLAY_OPTIONS');
  // Every symbol the tape admits (up to 128 characters) must replay: a venue-prefixed id over the builder's 128-character
  // limit is replaced by a deterministic hash of the symbol.
  const fullId = `${options.venue}:${options.symbol}`.replace(/\//g, '.');
  const instrumentId = fullId.length <= 128 ? fullId : `${options.venue}:sha256_${createHash('sha256').update(options.symbol).digest('hex')}`;
  const builder = new TradeBarBuilder({ ...options.bars, instrumentId });
  const digest = createHash('sha256');
  digest.update(encode({ version: 1, policy: VOLUME_SPIKE_POLICY_V1.version, ...options }) + '\n');
  const verdicts: Record<VolumeSpikeVerdict, number> = { AUTHENTIC_SPIKE: 0, SUSPECT_SPIKE: 0, NO_SPIKE: 0, INSUFFICIENT_EVIDENCE: 0 };
  const statuses: Record<string, number> = {};
  let last = -1, eventsProcessed = 0, trades = 0;
  // Assess once per clock advance, labelled with the newest finest bar: the rings hold the state after all finalizations.
  function assess(finalized: TradeBar[], atMs: number) {
    const bar = finalized.filter((b) => b.intervalMs === finest).at(-1);
    if (!bar) return;
    const assessment = assessVolumeSpike({
      windows: options.detectorIntervalsMs.map((intervalMs) => ({ intervalMs, bars: builder.finalBars(intervalMs) })),
      nowMs: atMs, launchAgeMs: options.launchTsMs === undefined ? null : atMs - options.launchTsMs,
    });
    verdicts[assessment.verdict]++;
    const row = Object.freeze({ atMs, barStartMs: bar.startMs, assessment });
    digest.update(encode(row) + '\n');
    onAssessment(row);
  }
  for await (const event of events) {
    if (!safe(event.tsMs, 0, Number.MAX_SAFE_INTEGER) || event.tsMs < last) throw new Error('REPLAY_NON_MONOTONIC');
    last = event.tsMs; eventsProcessed++;
    if (event.type === 'TRADE_TICK' && event.venue === options.venue && event.symbol === options.symbol) {
      trades++;
      const { status, finalized } = builder.ingest({
        instrumentId: builder.config.instrumentId, eventId: event.eventId, eventTimeMs: event.tsMs,
        priceFp: event.priceFp, baseQtyFp: event.baseQtyFp, aggressor: event.aggressor,
        participant: event.participant, finality: event.finality,
      }, event.tsMs);
      statuses[status] = (statuses[status] ?? 0) + 1;
      assess(finalized, event.tsMs);
    } else {
      // The virtual clock advances on every event, so bars finalize even while this instrument is quiet.
      assess(builder.advance(event.tsMs), event.tsMs);
    }
  }
  const barsDigest = builder.digest();
  digest.update(barsDigest + '\n');
  return {
    version: 1, evidence: 'RESEARCH_UNVERIFIED_TAPE' as const, tradingAuthority: false as const,
    policyVersion: VOLUME_SPIKE_POLICY_V1.version, eventsProcessed, trades, ingest: statuses, verdicts,
    quality: builder.quality(), barsDigest, determinismHash: digest.digest('hex'),
  };
}
