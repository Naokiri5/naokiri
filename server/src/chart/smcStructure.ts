import { closedCandleMotion } from '../features/indicators.js';
import { INTERVAL_MS, type Candle, type Interval } from '../market/types.js';
import { analyzeChart, validateCandles, type ChartReport } from './analysis.js';

type Bias = 'BULLISH' | 'BEARISH' | 'UNALIGNED';
type RangeZone = 'PREMIUM' | 'DISCOUNT' | 'EQUILIBRIUM' | 'OUTSIDE';
export interface SmcStructureEvidence {
  version: 'smc-structure-v1';
  instrument: string;
  asOf: number;
  expiresAt: number | null;
  tradingAuthority: false;
  stance: 'ABSTAIN';
  status: 'OBSERVED' | 'INCOMPLETE' | 'INVALID';
  reasons: string[];
  bias: Bias;
  range: {
    low: number; high: number; equilibrium: number; zone: RangeZone;
    anchoredAt: number; evaluatedAt: number; evaluatedPrice: number;
  } | null;
  sweep: {
    side: 'LOW' | 'HIGH'; level: number; wick: number;
    sweptAt: number; reclaimedAt: number; relativeVolume: number;
  } | null;
  displacement: {
    direction: 'UP' | 'DOWN'; rangeToPriorAtr: number; bodyFraction: number;
    detectedAt: number; gapLow: number; gapHigh: number;
  } | null;
}

const FRAMES: readonly Interval[] = ['15m', '1h', '4h'];
const SIGNAL_FRAME = '15m';
const MAX_BARS = 400;
const VOLUME_WINDOW = 20;
const MAX_RECLAIM_BARS = 3;
const MAX_POST_RECLAIM_BARS = 3;
const MIN_SWEEP_VOLUME_RATIO = 1.8;
const MIN_DISPLACEMENT_ATR = 1.5;
const MIN_DISPLACEMENT_BODY_FRACTION = 0.6;
const barEnd = (candle: Candle, frame: Interval) => candle.t + INTERVAL_MS[frame];

function biasOf(h4: ChartReport, h1: ChartReport): Bias {
  if (h4.status !== 'VALID' || h1.status !== 'VALID' || h4.trend !== h1.trend) return 'UNALIGNED';
  return h4.trend === 'BULLISH' || h4.trend === 'BEARISH' ? h4.trend : 'UNALIGNED';
}

/** Use the same confirmed pivots as Chart Intelligence; no independent pivot engine. */
function dealingRange(chart: ChartReport, price: number, evaluatedAt: number): SmcStructureEvidence['range'] {
  const pivots = chart.detections.find(d => d.kind === 'SWING_STRUCTURE');
  if (!pivots) return null;
  const { low, high } = pivots.boundaries;
  const span = high - low;
  if (!Number.isFinite(span) || !(span > 0)) return null;
  const location = (price - low) / span;
  const zone = price < low || price > high ? 'OUTSIDE' : location < 0.45 ? 'DISCOUNT' : location > 0.55 ? 'PREMIUM' : 'EQUILIBRIUM';
  return { low, high, equilibrium: low + span / 2, zone,
    anchoredAt: chart.asOf, evaluatedAt, evaluatedPrice: price };
}

/** Historical HTF reports may only see candles already closed when the sweep opened. */
function chartAt(instrument: string, frame: Interval, history: readonly Candle[], cutoff: number): ChartReport {
  const prefix = history.filter(c => barEnd(c, frame) <= cutoff);
  return analyzeChart(instrument, frame, prefix, cutoff);
}

/** Composes bounded, deterministic OHLCV research evidence; it is neither a
 * persistent setup/mitigation registry nor a strategy, probability or order intent.
 * Hidden liquidity, order-block identity and actual fillability are not inferred.
 * All calculations reuse canonical candle validation, chart pivots and prior-only ATR.
 */
export function analyzeSmcStructure(instrument: string, candles: Record<Interval, readonly Candle[]>, asOf: number): SmcStructureEvidence {
  const base: SmcStructureEvidence = {
    version: 'smc-structure-v1', instrument, asOf, expiresAt: null, tradingAuthority: false,
    stance: 'ABSTAIN', status: 'INVALID', reasons: [], bias: 'UNALIGNED',
    range: null, sweep: null, displacement: null,
  };
  const invalid = (reason: string): SmcStructureEvidence => ({ ...base, reasons: [reason] });
  if (typeof instrument !== 'string' || !instrument.trim() || instrument.length > 256
      || !Number.isSafeInteger(asOf) || asOf < 0 || !Number.isSafeInteger(asOf + INTERVAL_MS['4h']))
    return invalid('INVALID_SCOPE_OR_CLOCK');

  const reports = {} as Record<Interval, ChartReport>;
  let expiresAt = Infinity;
  for (const frame of FRAMES) {
    const history = candles?.[frame];
    if (!Array.isArray(history) || history.length > MAX_BARS)
      return invalid('INVALID_CANDLE_WINDOW:' + frame);
    const issues = validateCandles(history, frame, asOf);
    if (issues.length) return invalid('INVALID_CLOSED_CANDLES:' + frame + ':' + issues.join('|'));
    if (history.some(c => c.t % INTERVAL_MS[frame] !== 0)) return invalid('INVALID_CANDLE_CLOCK_PHASE:' + frame);
    const lastEnd = barEnd(history[history.length - 1], frame);
    // A missed entire candle makes even a structurally valid prefix non-current.
    if (asOf >= lastEnd + INTERVAL_MS[frame]) return invalid('STALE_CLOSED_CANDLES:' + frame);
    expiresAt = Math.min(expiresAt, lastEnd + INTERVAL_MS[frame]);
    reports[frame] = analyzeChart(instrument, frame, history, asOf);
  }

  const lower = candles[SIGNAL_FRAME];
  const end = barEnd(lower[lower.length - 1], SIGNAL_FRAME);
  const result: SmcStructureEvidence = { ...base, status: 'INCOMPLETE',
    expiresAt, bias: biasOf(reports['4h'], reports['1h']) };
  const incomplete = (reason: string): SmcStructureEvidence => ({ ...result, reasons: [reason] });
  if (Object.values(reports).some(r => r.status !== 'VALID')) return incomplete('INSUFFICIENT_CLOSED_HISTORY');

  result.range = dealingRange(reports['4h'], lower[lower.length - 1].c, end);
  if (result.bias === 'UNALIGNED') return incomplete('HTF_BIAS_UNALIGNED');

  // Reconstruct only the small recent trigger window, newest breach first.
  // The latest bar can already show a sweep awaiting future reclaim/displacement.
  const side = result.bias === 'BULLISH' ? 'LOW' : 'HIGH';
  const last = lower.length - 1;
  for (let i = last; i >= Math.max(21, last - MAX_RECLAIM_BARS - MAX_POST_RECLAIM_BARS); i--) {
    const swept = lower[i];
    const at = barEnd(swept, SIGNAL_FRAME);
    const priorReport = analyzeChart(instrument, SIGNAL_FRAME, lower.slice(0, i + 1), at);
    const level = side === 'LOW' ? priorReport.support : priorReport.resistance;
    const opposite = side === 'LOW' ? priorReport.resistance : priorReport.support;
    if (level === null || opposite === null) continue;
    if (side === 'LOW' ? swept.l >= level : swept.h <= level) continue;
    // An outside candle crossing both sides provides ambiguous sweep ordering.
    if (side === 'LOW' ? swept.h > opposite : swept.l < opposite) return incomplete('AMBIGUOUS_TWO_SIDED_SWEEP');

    const priorVol = lower.slice(i - VOLUME_WINDOW, i).reduce((sum, c) => sum + c.v / VOLUME_WINDOW, 0);
    const relativeVolume = swept.v / priorVol;
    if (!(priorVol > 0) || !Number.isFinite(relativeVolume) || relativeVolume < MIN_SWEEP_VOLUME_RATIO)
      return incomplete('SWEEP_VOLUME_NOT_CONFIRMED');

    const priorH4 = chartAt(instrument, '4h', candles['4h'], swept.t);
    const priorH1 = chartAt(instrument, '1h', candles['1h'], swept.t);
    if (biasOf(priorH4, priorH1) !== result.bias) return incomplete('HTF_BIAS_NOT_ALIGNED_AT_SWEEP');
    // A bias flip followed by re-alignment must not retroactively preserve the
    // setup. Check every finalized HTF update since the original breach.
    const htfCloses = new Set((['1h', '4h'] as const).flatMap(frame => candles[frame]
      .map(c => barEnd(c, frame)).filter(t => t > swept.t)));
    for (const cutoff of htfCloses) {
      if (biasOf(chartAt(instrument, '4h', candles['4h'], cutoff),
        chartAt(instrument, '1h', candles['1h'], cutoff)) !== result.bias)
        return incomplete('HTF_BIAS_CHANGED_AFTER_SWEEP');
    }

    const reclaim = lower.findIndex((c, index) => index >= i && index <= i + MAX_RECLAIM_BARS
      && (side === 'LOW' ? c.c > level : c.c < level));
    if (reclaim < 0)
      return incomplete(last >= i + MAX_RECLAIM_BARS ? 'SWEEP_RECLAIM_EXPIRED' : 'AWAITING_SWEEP_RECLAIM');

    const wick = side === 'LOW' ? Math.min(...lower.slice(i, reclaim + 1).map(c => c.l))
      : Math.max(...lower.slice(i, reclaim + 1).map(c => c.h));
    const reclaimedAt = barEnd(lower[reclaim], SIGNAL_FRAME);
    result.range = dealingRange(priorH4, lower[reclaim].c, reclaimedAt);
    result.sweep = { side, level, wick, sweptAt: at, reclaimedAt, relativeVolume };
    if (!result.range) return incomplete('MISSING_CONFIRMED_DEALING_RANGE');
    const correctZone = side === 'LOW' ? 'DISCOUNT' : 'PREMIUM';
    if (result.range.zone !== correctZone)
      return incomplete(result.range.zone === 'EQUILIBRIUM' ? 'EQUILIBRIUM_CHOP' : 'COUNTER_RANGE_LOCATION');

    // No later price breach beyond the swept wick may preserve a reclaimed setup.
    if (lower.slice(reclaim + 1).some(c => side === 'LOW' ? c.l < wick : c.h > wick))
      return incomplete('RECLAIM_INVALIDATED');
    if (last - reclaim > MAX_POST_RECLAIM_BARS) return incomplete('DISPLACEMENT_WINDOW_EXPIRED');
    if (last - reclaim < 2) return incomplete('AWAITING_DISPLACEMENT_FVG');

    // FVG is confirmed on the third candle; the middle candle must occur
    // strictly after reclaim and must expand relative to its own prior ATR.
    const direction = side === 'LOW' ? 'UP' : 'DOWN';
    const expectedGap = direction === 'UP' ? 'BULLISH_FVG_HYPOTHESIS' : 'BEARISH_FVG_HYPOTHESIS';
    const gap = reports[SIGNAL_FRAME].detections.find(d => d.kind === expectedGap);
    const middleMotion = closedCandleMotion(lower.slice(0, last));
    if (!gap || middleMotion?.direction !== direction || middleMotion.rangeToPriorAtr === null
        || middleMotion.rangeToPriorAtr === undefined || middleMotion.rangeToPriorAtr < MIN_DISPLACEMENT_ATR
        || middleMotion.bodyFraction < MIN_DISPLACEMENT_BODY_FRACTION)
      return incomplete('DISPLACEMENT_FVG_NOT_CONFIRMED');
    result.displacement = { direction, rangeToPriorAtr: middleMotion.rangeToPriorAtr,
      bodyFraction: middleMotion.bodyFraction, detectedAt: end,
      gapLow: gap.boundaries.low, gapHigh: gap.boundaries.high };
    return { ...result, status: 'OBSERVED', reasons: ['ALIGNED_CLOSED_CANDLE_STRUCTURE', 'UNQUALIFIED_RESEARCH_ONLY'] };
  }

  return incomplete('NO_RECENT_DIRECTIONAL_SWEEP');
}
