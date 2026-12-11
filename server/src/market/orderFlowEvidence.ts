import { FUTURES_TRUTH_MAX_AGE_MS, type FuturesTruthObservation } from '../providers/binanceFuturesMarketTruth.js';
import { futuresResearchInstrumentId, type FuturesResearchSymbol } from '../providers/binanceFuturesResearch.js';
import { DEPTH_LEVEL_LIMIT, MAX_PRICE_TIME_LEVELS, MAX_SAMPLE_SECONDS, observedValueArea } from './orderFlow.js';

/**
 * SMC-08 evidence from a single bounded USD-M sample, not an execution book.
 * Absence of event-level history is unknown (null), never a confirmed negative
 * or a zero that could accidentally satisfy a strategy threshold.
 */
export interface SmcMicrostructureEvidence {
  scope: 'BOUNDED_USDM_RESEARCH_SAMPLE';
  book: {
    bestBidFp: string;
    bestAskFp: string;
    spreadMilliBps: number;
    depthSourceAgeMs: number;
    /** Age of the older of the depth transaction and trade print; not transport latency. */
    sourceAgeMs: number;
  };
  tape: {
    startMs: number;
    endMs: number;
    durationMs: number;
    aggregatePrints: number;
    buyBaseFp: string;
    sellBaseFp: string;
    deltaBaseFp: string;
    takerImbalanceBps: number;
  } | null;
  cvdDivergence: null;
  restingAbsorptionRatio: null;
  oiFlushPct: null;
  unavailableReasons: readonly string[];
}

export interface OrderFlowEvidence {
  skillId: 'S51';
  version: '1.0.0';
  instrumentId: string;
  venueId: 'binance-usdm';
  snapshotId: string | null;
  observedAt: number | null;
  expiresAt: number | null;
  status: 'READY' | 'WARMING_UP' | 'STALE' | 'GAP' | 'UNAVAILABLE';
  integrity: {
    sequenceVerified: boolean;
    sourceDigest: string | null;
    oldestSourceAt: number | null;
    coveredSeconds: number;
    finalizedSeconds: number;
    coverage: number;
  };
  features: {
    deltaBaseFp: string | null;
    sampleCvd: readonly { startMs: number; endMs: number; cumulativeDeltaFp: string }[] | null;
    imbalanceBps: number;
    micropriceFp: string;
    valueArea: ReturnType<typeof observedValueArea>;
  } | null;
  microstructure: SmcMicrostructureEvidence | null;
  stance: 'ABSTAIN';
  reasons: readonly string[];
  financialAuthority: false;
}

const GAP_REASONS = new Set(['DEPTH_SNAPSHOT_GAP', 'DEPTH_SEQUENCE_GAP', 'TRADE_SEQUENCE_GAP',
  'OVERLAPPING_RAW_TRADES', 'TRADE_BAR_REJECTED']);

// Canonical fixed-point values are decimal integers serialized by the sampler,
// not provider decimal prices or IEEE-754 floats. Bound the string before parsing.
function fixedPoint(value: string, signed = false): bigint {
  if (typeof value !== 'string' ||
      !(signed ? /^-?(0|[1-9]\d{0,63})$/ : /^(0|[1-9]\d{0,63})$/).test(value))
    throw new Error('INVALID_FIXED_POINT');
  return BigInt(value);
}

type ObservedSource = NonNullable<FuturesTruthObservation['evidence']>;

function projectMicrostructure(sample: FuturesTruthObservation, source: ObservedSource, now: number,
  completeTape: boolean): SmcMicrostructureEvidence {
  const bestBid = fixedPoint(source.bestBidFp);
  const bestAsk = fixedPoint(source.bestAskFp);
  if (bestBid <= 0n || bestAsk <= bestBid) throw new Error('INVALID_BOOK');
  const spread = Number((bestAsk - bestBid) * 20_000_000n / (bestAsk + bestBid));
  const depth = source.depth;
  const bidQty = fixedPoint(depth.bidBaseFp), askQty = fixedPoint(depth.askBaseFp);
  const microprice = fixedPoint(depth.micropriceFp);
  if (spread !== depth.spreadMilliBps || bidQty <= 0n || askQty <= 0n ||
      microprice < bestBid || microprice > bestAsk ||
      depth.imbalanceBps !== Number((bidQty - askQty) * 10_000n / (bidQty + askQty)) ||
      !Number.isSafeInteger(depth.bidLevels) || depth.bidLevels <= 0 ||
      depth.levelLimit !== DEPTH_LEVEL_LIMIT ||
      depth.bidLevels !== depth.askLevels || depth.bidLevels > depth.levelLimit ||
      !Number.isSafeInteger(depth.trackedBidLevels) || depth.trackedBidLevels < depth.bidLevels ||
      !Number.isSafeInteger(depth.trackedAskLevels) || depth.trackedAskLevels < depth.askLevels ||
      depth.bidLevels !== Math.min(DEPTH_LEVEL_LIMIT, depth.trackedBidLevels, depth.trackedAskLevels))
    throw new Error('INVALID_BOOK_PROJECTION');

  // Reject inconsistent finalized bars, even on a warming-up sample. Never turn
  // missing seconds, duplicate intervals or mismatched totals into book evidence.
  let buy = 0n, sell = 0n, prints = 0;
  let previousEnd: number | null = null;
  for (const bar of source.bars) {
    if (!Number.isSafeInteger(bar.startMs) || !Number.isSafeInteger(bar.endMs) ||
        bar.startMs % 1_000 !== 0 || bar.endMs - bar.startMs !== 1_000 ||
        bar.startMs < sample.startedAt || bar.endMs > source.tradeAt ||
        bar.endMs > sample.observedAt ||
        (previousEnd !== null && (bar.startMs < previousEnd || (completeTape && bar.startMs !== previousEnd))) ||
        !Number.isSafeInteger(bar.trades) || bar.trades <= 0)
      throw new Error('INVALID_FINALIZED_BAR');
    const bought = fixedPoint(bar.buyBaseFp), sold = fixedPoint(bar.sellBaseFp);
    const low = fixedPoint(bar.lowFp), high = fixedPoint(bar.highFp);
    if (low <= 0n || high < low || [bar.openFp, bar.closeFp, bar.vwapFp]
        .map(price => fixedPoint(price)).some(price => price < low || price > high) ||
        bought + sold <= 0n || bought - sold !== fixedPoint(bar.deltaBaseFp, true))
      throw new Error('INVALID_BAR_TOTALS');
    buy += bought; sell += sold; prints += bar.trades;
    previousEnd = bar.endMs;
  }
  if (!Number.isSafeInteger(prints) || prints > source.tradeEvents)
    throw new Error('INVALID_AGGREGATE_COUNT');
  const first = source.bars[0], last = source.bars.at(-1), flow = source.flow;
  if (source.bars.length > 0) {
    if (!flow || !first || !last || flow.barCount !== source.bars.length ||
        flow.firstBarStartMs !== first.startMs || flow.lastBarEndMs !== last.endMs ||
        flow.aggregatePrints !== prints || fixedPoint(flow.buyBaseFp) !== buy ||
        fixedPoint(flow.sellBaseFp) !== sell || fixedPoint(flow.deltaBaseFp, true) !== buy - sell)
      throw new Error('FLOW_TOTALS_MISMATCH');
    if (flow.profileStatus === 'OBSERVED') {
      const levels = flow.levels;
      if (!Array.isArray(levels) || levels.length === 0 || levels.length > MAX_PRICE_TIME_LEVELS)
        throw new Error('INVALID_PROFILE');
      let profileBuy = 0n, profileSell = 0n, profilePrints = 0, prevPrice = 0n;
      let poc = 0n, maxVolume = 0n;
      for (const level of levels) {
        const price = fixedPoint(level.priceFp);
        const bought = fixedPoint(level.buyBaseFp), sold = fixedPoint(level.sellBaseFp);
        if (price <= prevPrice || bought + sold <= 0n ||
            fixedPoint(level.deltaBaseFp, true) !== bought - sold ||
            !Number.isSafeInteger(level.aggregatePrints) || level.aggregatePrints <= 0)
          throw new Error('INVALID_PROFILE_LEVEL');
        if (bought + sold > maxVolume) { poc = price; maxVolume = bought + sold; }
        profileBuy += bought; profileSell += sold; profilePrints += level.aggregatePrints;
        prevPrice = price;
      }
      if (profileBuy !== buy || profileSell !== sell || profilePrints !== prints ||
          flow.pointOfControlPriceFp !== poc.toString())
        throw new Error('PROFILE_TOTALS_MISMATCH');
    } else if (flow.profileStatus !== 'LEVEL_LIMIT' || flow.levels !== null ||
        flow.pointOfControlPriceFp !== null) {
      throw new Error('INVALID_PROFILE_STATUS');
    }
  } else if (flow !== null) {
    throw new Error('UNANCHORED_FLOW');
  }

  const tape = completeTape && first && last ? {
    startMs: first.startMs,
    endMs: last.endMs,
    durationMs: last.endMs - first.startMs,
    aggregatePrints: prints,
    buyBaseFp: buy.toString(),
    sellBaseFp: sell.toString(),
    deltaBaseFp: (buy - sell).toString(),
    takerImbalanceBps: Number((buy - sell) * 10_000n / (buy + sell)),
  } : null;
  return {
    scope: 'BOUNDED_USDM_RESEARCH_SAMPLE',
    book: { bestBidFp: source.bestBidFp, bestAskFp: source.bestAskFp,
      spreadMilliBps: spread, depthSourceAgeMs: now - source.depthAt,
      sourceAgeMs: now - Math.min(source.depthAt, source.tradeAt) },
    tape,
    cvdDivergence: null,
    restingAbsorptionRatio: null,
    oiFlushPct: null,
    unavailableReasons: [
      ...(tape === null ? ['INCOMPLETE_FINALIZED_TAPE'] : []),
      'CVD_DIVERGENCE_REQUIRES_CONTINUOUS_TRADE_EXTREMA',
      'ABSORPTION_REQUIRES_MATCHED_DEPTH_CHANGES_AND_TRADES',
      'OI_FLUSH_REQUIRES_CONTINUOUS_OPEN_INTEREST_HISTORY',
    ],
  };
}

/** Project the canonical in-process sample onto the DEEP research status contract.
 * The digest identifies that sampler's accepted records; it is not an attestation. */
export function projectOrderFlowEvidence(symbol: FuturesResearchSymbol, sample: FuturesTruthObservation | null,
  now: number): OrderFlowEvidence {
  const base = {
    skillId: 'S51', version: '1.0.0', instrumentId: futuresResearchInstrumentId(symbol), venueId: 'binance-usdm',
    snapshotId: null, observedAt: null, expiresAt: null, stance: 'ABSTAIN', financialAuthority: false,
  } as const;
  const unavailable = (status: OrderFlowEvidence['status'], reason: string): OrderFlowEvidence => ({
    ...base, status, reasons: [reason], features: null, microstructure: null,
    integrity: { sequenceVerified: false, sourceDigest: null, oldestSourceAt: null,
      coverage: 0, coveredSeconds: 0, finalizedSeconds: 0 },
  });

  if (!sample || sample.symbol !== symbol || sample.source !== 'binance-usdm-public-stream-sample' ||
      sample.tradingAuthority !== false) return unavailable('UNAVAILABLE', 'NO_MATCHING_SAMPLE');
  if (sample.status !== 'OBSERVED') {
    const reason = sample.reason ?? 'SOURCE_UNAVAILABLE';
    const status = sample.status === 'STALE' ? 'STALE' : GAP_REASONS.has(reason) ? 'GAP' : 'UNAVAILABLE';
    return unavailable(status, reason);
  }
  if (!Number.isSafeInteger(now) || now < sample.observedAt || now >= sample.expiresAt)
    return unavailable('STALE', 'SAMPLE_OUTSIDE_VALIDITY_WINDOW');

  const source = sample.evidence;
  if (!source || !/^[a-f0-9]{64}$/.test(source.sourceDigest)) return unavailable('UNAVAILABLE', 'MISSING_PROVENANCE');
  const oldestSourceAt = Math.min(source.tradeAt, source.depthAt);
  if (![source.tradeAt, source.depthAt, sample.startedAt, sample.observedAt, sample.expiresAt].every(Number.isSafeInteger) ||
      sample.startedAt <= 0 ||
      sample.observedAt - sample.startedAt > MAX_SAMPLE_SECONDS * 1_000 ||
      oldestSourceAt < sample.startedAt || Math.max(source.tradeAt, source.depthAt) > sample.observedAt ||
      sample.expiresAt !== oldestSourceAt + FUTURES_TRUTH_MAX_AGE_MS)
    return unavailable('UNAVAILABLE', 'INVALID_SOURCE_CLOCK');

  const flow = source.flow;
  if (flow?.profileStatus === 'BAR_MISMATCH') return unavailable('UNAVAILABLE', 'BAR_MISMATCH');
  const finalizedSeconds = source.finalizedSeconds;
  if (!Array.isArray(source.bars) || source.bars.length > MAX_SAMPLE_SECONDS ||
      !Number.isSafeInteger(source.tradeEvents) || source.tradeEvents < 2 ||
      !Number.isSafeInteger(source.depthEvents) || source.depthEvents < 2 ||
      !Number.isSafeInteger(source.lastUpdateId) || source.lastUpdateId < 0)
    return unavailable('UNAVAILABLE', 'INVALID_SAMPLE_COVERAGE');
  const coveredSeconds = source.bars.length;
  if (!Number.isSafeInteger(finalizedSeconds) || finalizedSeconds < coveredSeconds ||
      finalizedSeconds > MAX_SAMPLE_SECONDS ||
      (flow?.coveredSeconds ?? 0) !== coveredSeconds)
    return unavailable('UNAVAILABLE', 'INVALID_SAMPLE_COVERAGE');
  const coverage = finalizedSeconds > 0 ? coveredSeconds / finalizedSeconds : 0;
  const ready = coverage === 1 && flow?.profileStatus === 'OBSERVED';
  let sampleCvd: NonNullable<OrderFlowEvidence['features']>['sampleCvd'];
  let valueArea: ReturnType<typeof observedValueArea>;
  let microstructure: SmcMicrostructureEvidence;
  try {
    microstructure = projectMicrostructure(sample, source, now, ready);
    let cumulative = 0n;
    sampleCvd = ready ? source.bars.map((bar) => {
      cumulative += BigInt(bar.deltaBaseFp);
      return { startMs: bar.startMs, endMs: bar.endMs, cumulativeDeltaFp: cumulative.toString() };
    }) : null;
    valueArea = ready ? observedValueArea(flow) : null;
  } catch {
    // A malformed fixed-point field must not escape into the DEEP loop; publish no derived features.
    return unavailable('UNAVAILABLE', 'PROJECTION_ERROR');
  }
  return {
    ...base,
    snapshotId: `${source.sourceDigest}:${sample.observedAt}`,
    observedAt: sample.observedAt,
    expiresAt: sample.expiresAt,
    status: ready ? 'READY' : 'WARMING_UP',
    reasons: ready ? ['BOUNDED_RESEARCH_SAMPLE'] : [flow?.profileStatus === 'LEVEL_LIMIT' ? 'LEVEL_LIMIT' : 'INCOMPLETE_FINALIZED_COVERAGE'],
    integrity: { sequenceVerified: true, sourceDigest: source.sourceDigest, oldestSourceAt,
      coverage, coveredSeconds, finalizedSeconds },
    features: {
      deltaBaseFp: flow?.deltaBaseFp ?? null,
      sampleCvd,
      imbalanceBps: source.depth.imbalanceBps,
      micropriceFp: source.depth.micropriceFp,
      valueArea,
    },
    microstructure,
  };
}
