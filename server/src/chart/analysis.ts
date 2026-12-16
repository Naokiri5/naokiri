import { closedCandleMotion, type ChartAtrSlope, type ChartEmaObservation } from '../features/indicators.js';
import { INTERVAL_MS, validCandleValues, type Candle, type Interval } from '../market/types.js';

export interface Detection {
  instrument: string; timeframe: Interval; detectedAt: number; kind: string;
  boundaries: { low: number; high: number }; method: string; evidence: string[];
  confidence: number; calibration: 'NOT_CALIBRATED'; expiresAt: number; invalidation: string;
}
interface ChartSwing { kind: 'HIGH' | 'LOW'; price: number; t: number }
interface ConfirmedPivot extends ChartSwing {
  formulaId: 'F17';
  formulaVersion: '1';
  confirmedAt: number;
  knownAt: number;
  inputBars: number[];
}
export interface ChartReport {
  instrument: string; timeframe: Interval; asOf: number; status: 'VALID' | 'INVALID' | 'INSUFFICIENT_DATA';
  issues: string[]; trend: 'BULLISH' | 'BEARISH' | 'RANGING' | 'UNKNOWN';
  support: number | null; resistance: number | null; detections: Detection[];
  confirmedPivots?: ConfirmedPivot[];
  atrSlope?: ChartAtrSlope;
  decision: 'NO TRADE'; note: string;
}
interface ChartEvidence {
  observations: readonly Pick<ChartEmaObservation, 't' | 'knownAt'>[];
  integrityIssues?: readonly string[];
  atrSlope?: ChartAtrSlope | null;
}

/** Strict point-in-time validation. Never sort, deduplicate or fill gaps silently. */
export function validateCandles(candles: readonly Candle[], timeframe: Interval, asOf: number): string[] {
  const issues = new Set<string>(); const duration = INTERVAL_MS[timeframe];
  if (!Object.hasOwn(INTERVAL_MS, timeframe) || !Number.isSafeInteger(asOf) || asOf < 0) return ['invalid timeframe or analysis timestamp'];
  if (!candles.length) issues.add('no closed candles');
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c || !validCandleValues(c)) { issues.add('invalid OHLCV'); continue; }
    if (!Number.isSafeInteger(c.t) || !Number.isSafeInteger(c.t + duration)
        || (c.closeTime != null && (!Number.isSafeInteger(c.closeTime)
          || c.closeTime !== c.t + duration - 1))) issues.add('inconsistent candle timestamps');
    if (c.t + duration > asOf || (c.closeTime != null && (!Number.isFinite(c.closeTime) || c.closeTime >= asOf))) issues.add('future or forming candle');
    if (i && (!candles[i - 1] || c.t - candles[i - 1].t !== duration)) issues.add('duplicate, unordered or missing candles');
  }
  if (candles.at(-1) && asOf - (candles.at(-1)!.t + duration) > 2 * duration) issues.add('stale candle history');
  return [...issues];
}

/** Conservative OHLCV heuristics. Scores describe rule strength, never win probability. */
export function analyzeChart(instrument: string, timeframe: Interval, candles: readonly Candle[], asOf: number,
  evidence?: ChartEvidence): ChartReport {
  const issues = [...new Set([...validateCandles(candles, timeframe, asOf), ...evidence?.integrityIssues ?? []])];
  const report: ChartReport = { instrument, timeframe, asOf, status: issues.length ? 'INVALID' : candles.length < 22 ? 'INSUFFICIENT_DATA' : 'VALID', issues, trend: 'UNKNOWN', support: null, resistance: null, detections: [], decision: 'NO TRADE', note: 'Chart evidence only; existing QCI, decision and risk engines retain trading authority. Confidence is not calibrated.' };
  const slope = evidence?.atrSlope;
  if (!issues.length && slope && slope.t === candles.at(-1)?.t && slope.windowStart === candles.at(-slope.lookbackBars)?.t && slope.knownAt <= asOf) {
    report.atrSlope = slope;
  }
  if (report.status !== 'VALID') return report;
  const duration = INTERVAL_MS[timeframe], last = candles[candles.length - 1], prev = candles[candles.length - 2];
  const add = (kind: string, low: number, high: number, method: string, evidence: string[], invalidation: string, confidence = 0.6) => report.detections.push({ instrument, timeframe, detectedAt: asOf, kind, boundaries: { low, high }, method, evidence, confidence, calibration: 'NOT_CALIBRATED', expiresAt: asOf + duration, invalidation });
  const prior = candles.slice(-21, -1);
  report.support = Math.min(...prior.map(c => c.l)); report.resistance = Math.max(...prior.map(c => c.h));
  add('SUPPORT_RESISTANCE', report.support, report.resistance, 'Prior 20 closed-bar extrema; excludes signal candle', [`support=${report.support}`, `resistance=${report.resistance}`], 'Recalculate after next candle close');
  const swings: ChartSwing[] = [];
  const receipts = evidence && new Map(evidence.observations.map(({ t, knownAt }) => [t, knownAt]));
  const confirmedPivots: ConfirmedPivot[] = [];
  function recordSwing(swing: ChartSwing, index: number) {
    if (!receipts) { swings.push(swing); return; }
    const inputBars = candles.slice(index - 2, index + 3).map(bar => bar.t);
    let knownAt = 0;
    for (const t of inputBars) {
      const receivedAt = receipts.get(t);
      if (receivedAt == null || !Number.isSafeInteger(receivedAt) || receivedAt < t + duration || receivedAt > asOf) return;
      knownAt = Math.max(knownAt, receivedAt);
    }
    swings.push(swing);
    confirmedPivots.push({ ...swing, formulaId: 'F17', formulaVersion: '1',
      inputBars, confirmedAt: inputBars[4] + duration, knownAt });
    if (confirmedPivots.length > 16) confirmedPivots.shift();
  }
  // Two bars on each side; a pivot is visible only after both right-side bars close.
  for (let i = 2; i < candles.length - 2; i++) {
    const c = candles[i], neighbors = [candles[i - 2], candles[i - 1], candles[i + 1], candles[i + 2]];
    if (neighbors.every(x => c.h > x.h)) recordSwing({ kind: 'HIGH', price: c.h, t: c.t }, i);
    if (neighbors.every(x => c.l < x.l)) recordSwing({ kind: 'LOW', price: c.l, t: c.t }, i);
  }
  if (receipts) report.confirmedPivots = confirmedPivots;
  const highs = swings.filter(s => s.kind === 'HIGH').slice(-2), lows = swings.filter(s => s.kind === 'LOW').slice(-2);
  if (highs.length === 2 && lows.length === 2) {
    report.trend = highs[1].price > highs[0].price && lows[1].price > lows[0].price ? 'BULLISH' : highs[1].price < highs[0].price && lows[1].price < lows[0].price ? 'BEARISH' : 'RANGING';
    add('SWING_STRUCTURE', Math.min(...lows.map(s => s.price)), Math.max(...highs.map(s => s.price)), 'Strict two-left/two-right confirmed pivots', [...highs, ...lows].map(s => `${s.kind} at ${s.t}: ${s.price}`), 'A newly confirmed pivot changes the sequence');
  }
  const motion = closedCandleMotion(candles);
  if (motion?.rangeToPriorAtr != null && motion.rangeToPriorAtr >= 2.5) {
    add('CANDLE_RANGE_EXPANSION', last.l, last.h,
      'True range >= 2.5 × prior-only Wilder ATR14; supplied closed prefix',
      [`true range/previous ATR=${motion.rangeToPriorAtr}`, `body direction=${motion.direction}`,
        `body fraction=${motion.bodyFraction}`],
      'Reassess after next finalized bar; expansion alone does not establish trend');
  }
  const range = last.h - last.l, bodyFraction = motion?.bodyFraction;
  if (range > 0 && bodyFraction != null && bodyFraction <= 0.1) add('DOJI', last.l, last.h, 'Body <= 10% of candle range', [`body/range=${bodyFraction}`], 'Context changes after next close');
  if (prev.c < prev.o && last.c > last.o && last.o <= prev.c && last.c >= prev.o) add('BULLISH_ENGULFING', last.l, last.h, 'Opposite-direction real-body engulfing', [`prior body=${prev.c}..${prev.o}`, `current body=${last.o}..${last.c}`], `Close below ${last.l}`);
  if (prev.c > prev.o && last.c < last.o && last.o >= prev.c && last.c <= prev.o) add('BEARISH_ENGULFING', last.l, last.h, 'Opposite-direction real-body engulfing', [`prior body=${prev.o}..${prev.c}`, `current body=${last.c}..${last.o}`], `Close above ${last.h}`);
  if (last.h < prev.h && last.l > prev.l) add('INSIDE_BAR', last.l, last.h, 'Strictly inside prior high/low', [`mother range=${prev.l}..${prev.h}`], 'Break of mother-bar range');
  if (range > 0 && bodyFraction != null && bodyFraction <= 0.35) {
    if (Math.min(last.o, last.c) - last.l >= 0.6 * range) add('BULLISH_PIN_BAR', last.l, last.h, 'Lower wick >=60%, body <=35% of range', ['Long lower wick; reversal hypothesis only'], `Close below ${last.l}`);
    if (last.h - Math.max(last.o, last.c) >= 0.6 * range) add('BEARISH_PIN_BAR', last.l, last.h, 'Upper wick >=60%, body <=35% of range', ['Long upper wick; reversal hypothesis only'], `Close above ${last.h}`);
  }
  if (last.c > report.resistance) add('BREAKOUT_UP', report.resistance, last.c, 'Close exceeds prior 20-bar high', [`close=${last.c}`], `Close back below ${report.resistance}`);
  if (last.c < report.support) add('BREAKOUT_DOWN', last.c, report.support, 'Close below prior 20-bar low', [`close=${last.c}`], `Close back above ${report.support}`);
  if (last.h > report.resistance && last.c <= report.resistance) add('UPPER_LIQUIDITY_SWEEP_HYPOTHESIS', report.resistance, last.h, 'Wick above prior range, close back inside', ['Observed OHLCV only; hidden stops and institutional orders unknown'], `Close above ${last.h}`);
  if (last.l < report.support && last.c >= report.support) add('LOWER_LIQUIDITY_SWEEP_HYPOTHESIS', last.l, report.support, 'Wick below prior range, close back inside', ['Observed OHLCV only; hidden stops and institutional orders unknown'], `Close below ${last.l}`);
  const a = candles[candles.length - 3];
  if (last.l > a.h) add('BULLISH_FVG_HYPOTHESIS', a.h, last.l, 'Three-bar non-overlap: latest low > first high', ['Price imbalance hypothesis; no order-flow inference'], `Price fills gap to ${a.h}`);
  if (last.h < a.l) add('BEARISH_FVG_HYPOTHESIS', last.h, a.l, 'Three-bar non-overlap: latest high < first low', ['Price imbalance hypothesis; no order-flow inference'], `Price fills gap to ${a.l}`);
  return report;
}
