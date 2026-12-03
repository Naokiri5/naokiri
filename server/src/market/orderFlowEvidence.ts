import { FUTURES_TRUTH_MAX_AGE_MS, type FuturesTruthObservation } from '../providers/binanceFuturesMarketTruth.js';
import { futuresResearchInstrumentId, type FuturesResearchSymbol } from '../providers/binanceFuturesResearch.js';
import { observedValueArea } from './orderFlow.js';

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
  stance: 'ABSTAIN';
  reasons: readonly string[];
  financialAuthority: false;
}

const GAP_REASONS = new Set(['DEPTH_SNAPSHOT_GAP', 'DEPTH_SEQUENCE_GAP', 'TRADE_SEQUENCE_GAP',
  'OVERLAPPING_RAW_TRADES', 'TRADE_BAR_REJECTED']);

/** Project the canonical in-process sample onto the DEEP research status contract. */
export function projectOrderFlowEvidence(symbol: FuturesResearchSymbol, sample: FuturesTruthObservation | null,
  now: number): OrderFlowEvidence {
  const base = {
    skillId: 'S51', version: '1.0.0', instrumentId: futuresResearchInstrumentId(symbol), venueId: 'binance-usdm',
    snapshotId: null, observedAt: null, expiresAt: null, stance: 'ABSTAIN', financialAuthority: false,
  } as const;
  const unavailable = (status: OrderFlowEvidence['status'], reason: string): OrderFlowEvidence => ({
    ...base, status, reasons: [reason], features: null,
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
      oldestSourceAt < sample.startedAt || Math.max(source.tradeAt, source.depthAt) > sample.observedAt ||
      sample.expiresAt !== oldestSourceAt + FUTURES_TRUTH_MAX_AGE_MS)
    return unavailable('UNAVAILABLE', 'INVALID_SOURCE_CLOCK');

  const flow = source.flow;
  if (flow?.profileStatus === 'BAR_MISMATCH') return unavailable('UNAVAILABLE', 'BAR_MISMATCH');
  const finalizedSeconds = source.finalizedSeconds;
  const coveredSeconds = source.bars.length;
  if (!Number.isSafeInteger(finalizedSeconds) || finalizedSeconds < coveredSeconds ||
      (flow?.coveredSeconds ?? 0) !== coveredSeconds)
    return unavailable('UNAVAILABLE', 'INVALID_SAMPLE_COVERAGE');
  const coverage = finalizedSeconds > 0 ? coveredSeconds / finalizedSeconds : 0;
  const ready = coverage === 1 && flow?.profileStatus === 'OBSERVED';
  let sampleCvd: NonNullable<OrderFlowEvidence['features']>['sampleCvd'];
  let valueArea: ReturnType<typeof observedValueArea>;
  try {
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
  };
}
