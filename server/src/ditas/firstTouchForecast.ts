/**
 * First-touch (triple-barrier) research forecast.
 *
 * Question: over the next FIRST_TOUCH_HORIZON_BARS closed bars, which is reached first: an upper barrier, a lower
 * barrier, or neither before the horizon ends? Barriers sit BARRIER_ATR_MULTIPLE prior ATRs (the canonical Wilder
 * ATR from features/indicators.ts, excluding the reference bar) above and below the reference close, so they are
 * fixed before anything after the reference bar is observed and scale with volatility.
 *
 * The model is an unconditional, Laplace-smoothed frequency of past first-touch outcomes on the same series. A
 * historical label only enters training once its whole path has closed, so the forecast never uses future bars.
 * The historical evaluation scores each past forecast with the counts that were knowable at that time, against a
 * uniform baseline. A bar that crosses both barriers is AMBIGUOUS: bar data cannot say which came first.
 *
 * Status is SHADOW or ABSTAIN only. QUALIFIED is reserved for a separate qualification gate that this module never
 * grants. The record carries no trading authority.
 */
import { validateCandles } from '../chart/analysis.js';
import { closedCandleMotion } from '../features/indicators.js';
import { INTERVAL_MS, type Candle, type Interval } from '../market/types.js';
import { assessMarketShock } from '../regime/shock.js';
import { scoreMulticlassForecast, type ScenarioOutcomeClass, type ScenarioProbabilities } from './calibration.js';

export const FIRST_TOUCH_MODEL_VERSION = 'empirical-first-touch-v1';
export const FIRST_TOUCH_FORECAST_TARGET = 'FIRST_TOUCH_ATR_BARRIER';
export const FIRST_TOUCH_HORIZON_BARS = 4;
export const BARRIER_ATR_MULTIPLE = 1;
/** Outcome provenance for first-touch settlements: the venue's own closed USD-M path for the claim. */
export const FIRST_TOUCH_FORECAST_SOURCE = 'BINANCE_USDM_CLOSED_PATH';
/**
 * A claim is committed only this soon after the reference bar closes. Later, part of the first path bar is already
 * observable and could reveal the outcome, so the forecast stays display-only evidence and no claim is made.
 */
export const FIRST_TOUCH_REGISTRATION_GRACE_MS = 60_000;
const MIN_TRAINING_LABELS = 24;
const MIN_EVALUATION_LABELS = 24;
const MAX_CANDLES = 400;
/** Abstain when more than this share of resolved historical paths was ambiguous. */
const MAX_AMBIGUOUS_RATE = 0.1;
/** Abstain when normalized entropy of the forecast is above this (close to a coin flip across three outcomes). */
const MAX_UNCERTAINTY = 0.98;

export type FirstTouchClass = 'UPSIDE_FIRST' | 'DOWNSIDE_FIRST' | 'NEITHER';
export type FirstTouchLabel = FirstTouchClass | 'AMBIGUOUS';
export type FirstTouchAbstainReason = 'MODEL_NOT_BETTER_THAN_UNIFORM' | 'AMBIGUOUS_RATE_HIGH' | 'HIGH_UNCERTAINTY'
  | 'MARKET_SHOCK_ON_REFERENCE_BAR';

export interface FirstTouchProbabilities { upsideFirst: number; downsideFirst: number; neither: number }
export interface FirstTouchBarriers { upper: number; lower: number; atr: number; atrMultiple: number }
interface Scores { brierScore: number; logLoss: number }

export interface FirstTouchForecast {
  modelVersion: typeof FIRST_TOUCH_MODEL_VERSION;
  target: typeof FIRST_TOUCH_FORECAST_TARGET;
  instrumentId: string;
  timeframe: Interval;
  horizonBars: number;
  asOf: number;
  /** Close time (exclusive) of the reference bar; the first path bar opens here. */
  referenceAt: number;
  /** Close time (exclusive) of the last path bar. */
  targetAt: number;
  referencePrice: number;
  barriers: FirstTouchBarriers;
  probabilities: FirstTouchProbabilities;
  /** Normalized Shannon entropy in [0, 1]; 1 is a uniform forecast. */
  uncertainty: number;
  sampleCount: number;
  ambiguousRate: number;
  historicalEvaluation: { sampleCount: number; model: Scores; uniform: Scores };
  status: 'SHADOW' | 'ABSTAIN';
  abstainReasons: FirstTouchAbstainReason[];
  calibrationStatus: 'MEASURED_NOT_CERTIFIED';
  tradingAuthority: false;
}

const UNIFORM: FirstTouchProbabilities = { upsideFirst: 1 / 3, downsideFirst: 1 / 3, neither: 1 / 3 };

/** Reuse the canonical three-class scoring; the class order maps upside/neither/downside to bullish/sideways/bearish. */
export function toScenarioProbabilities(p: FirstTouchProbabilities): ScenarioProbabilities {
  return { BULLISH: p.upsideFirst, SIDEWAYS: p.neither, BEARISH: p.downsideFirst };
}
export function toScenarioClass(label: FirstTouchClass): ScenarioOutcomeClass {
  return label === 'UPSIDE_FIRST' ? 'BULLISH' : label === 'DOWNSIDE_FIRST' ? 'BEARISH' : 'SIDEWAYS';
}

/** Barriers for a reference close and the ATR of the bars before it. Null when either input is unusable. */
export function firstTouchBarriers(referencePrice: number, atr: number | null): FirstTouchBarriers | null {
  if (!(referencePrice > 0) || atr === null || !(atr > 0) || !Number.isFinite(atr)) return null;
  const lower = referencePrice - BARRIER_ATR_MULTIPLE * atr;
  if (!(lower > 0)) return null;
  return { upper: referencePrice + BARRIER_ATR_MULTIPLE * atr, lower, atr, atrMultiple: BARRIER_ATR_MULTIPLE };
}

/**
 * Label one closed path. Touching is inclusive (high >= upper, low <= lower). A bar that touches both is AMBIGUOUS.
 * Returns null when a bar is malformed, so a bad path is never silently labeled NEITHER.
 */
export function labelFirstTouch(path: readonly Candle[], barriers: FirstTouchBarriers): FirstTouchLabel | null {
  if (!Array.isArray(path) || !path.length) return null;
  for (const bar of path) {
    if (!bar || !Number.isFinite(bar.h) || !Number.isFinite(bar.l) || bar.h < bar.l) return null;
    const up = bar.h >= barriers.upper, down = bar.l <= barriers.lower;
    if (up && down) return 'AMBIGUOUS';
    if (up) return 'UPSIDE_FIRST';
    if (down) return 'DOWNSIDE_FIRST';
  }
  return 'NEITHER';
}

type Counts = Record<FirstTouchClass, number>;
function distribution(counts: Counts): FirstTouchProbabilities {
  const n = counts.UPSIDE_FIRST + counts.DOWNSIDE_FIRST + counts.NEITHER;
  return { upsideFirst: (counts.UPSIDE_FIRST + 1) / (n + 3), downsideFirst: (counts.DOWNSIDE_FIRST + 1) / (n + 3),
    neither: (counts.NEITHER + 1) / (n + 3) };
}
function normalizedEntropy(p: FirstTouchProbabilities) {
  return -[p.upsideFirst, p.downsideFirst, p.neither].reduce((sum, x) => sum + (x > 0 ? x * Math.log(x) : 0), 0) / Math.log(3);
}

/**
 * Build a forecast from one instrument's contiguous closed bars ending at the reference bar.
 * Returns null on invalid input (fail closed). Valid input with weak evidence returns status ABSTAIN with reasons.
 */
export function buildFirstTouchForecast(
  instrumentId: string, timeframe: Interval, candles: readonly Candle[], asOf: number,
): FirstTouchForecast | null {
  if (typeof instrumentId !== 'string' || !instrumentId.trim() || !Object.hasOwn(INTERVAL_MS, timeframe)
      || !Number.isSafeInteger(asOf) || asOf <= 0 || !Array.isArray(candles) || candles.length > MAX_CANDLES) return null;
  const width = INTERVAL_MS[timeframe];
  for (const bar of candles) {
    if (!bar || !Number.isSafeInteger(bar.t) || (bar.closeTime != null &&
        (!Number.isSafeInteger(bar.closeTime) || bar.closeTime < bar.t || bar.closeTime > bar.t + width))) return null;
  }
  if (validateCandles(candles, timeframe, asOf).length) return null;

  const H = FIRST_TOUCH_HORIZON_BARS;
  // Label every reference index whose barriers exist and whose full path is inside the window.
  const labels: (FirstTouchLabel | null)[] = candles.map((bar, i) => {
    if (i + H >= candles.length) return null;
    const barriers = firstTouchBarriers(bar.c, closedCandleMotion(candles.slice(0, i + 1))?.priorAtr14 ?? null);
    return barriers ? labelFirstTouch(candles.slice(i + 1, i + 1 + H), barriers) : null;
  });

  const counts: Counts = { UPSIDE_FIRST: 0, DOWNSIDE_FIRST: 0, NEITHER: 0 };
  let ambiguous = 0, resolved = 0, evaluated = 0;
  const model = { brierScore: 0, logLoss: 0 }, uniform = { brierScore: 0, logLoss: 0 };
  for (let i = 0; i < candles.length; i++) {
    // At the close of bar i, the label that started at i - H has just completed and becomes knowable.
    const done = i - H >= 0 ? labels[i - H] : null;
    if (done) { resolved++; if (done === 'AMBIGUOUS') ambiguous++; else counts[done]++; }
    const label = labels[i];
    if (!label || label === 'AMBIGUOUS') continue;
    if (counts.UPSIDE_FIRST + counts.DOWNSIDE_FIRST + counts.NEITHER >= MIN_TRAINING_LABELS) {
      const realized = toScenarioClass(label);
      const candidate = scoreMulticlassForecast(toScenarioProbabilities(distribution(counts)), realized);
      const baseline = scoreMulticlassForecast(toScenarioProbabilities(UNIFORM), realized);
      model.brierScore += candidate.brierScore; model.logLoss += candidate.logLoss;
      uniform.brierScore += baseline.brierScore; uniform.logLoss += baseline.logLoss;
      evaluated++;
    }
  }
  const sampleCount = counts.UPSIDE_FIRST + counts.DOWNSIDE_FIRST + counts.NEITHER;
  if (sampleCount < MIN_TRAINING_LABELS || evaluated < MIN_EVALUATION_LABELS) return null;

  const reference = candles[candles.length - 1];
  const barriers = firstTouchBarriers(reference.c, closedCandleMotion(candles)?.priorAtr14 ?? null);
  if (!barriers) return null;
  const referenceAt = reference.t + width;
  const targetAt = referenceAt + H * width;
  if (!Number.isSafeInteger(targetAt) || asOf >= referenceAt + width) return null;

  const probabilities = distribution(counts);
  const uncertainty = normalizedEntropy(probabilities);
  const ambiguousRate = resolved ? ambiguous / resolved : 0;
  const historicalEvaluation = {
    sampleCount: evaluated,
    model: { brierScore: model.brierScore / evaluated, logLoss: model.logLoss / evaluated },
    uniform: { brierScore: uniform.brierScore / evaluated, logLoss: uniform.logLoss / evaluated },
  };
  const abstainReasons: FirstTouchAbstainReason[] = [];
  if (historicalEvaluation.model.brierScore >= historicalEvaluation.uniform.brierScore) abstainReasons.push('MODEL_NOT_BETTER_THAN_UNIFORM');
  if (ambiguousRate > MAX_AMBIGUOUS_RATE) abstainReasons.push('AMBIGUOUS_RATE_HIGH');
  if (uncertainty > MAX_UNCERTAINTY) abstainReasons.push('HIGH_UNCERTAINTY');
  // A shock on the reference bar is a change point: the unconditional history no longer describes the next bars.
  if (assessMarketShock(candles)?.shock) abstainReasons.push('MARKET_SHOCK_ON_REFERENCE_BAR');

  return {
    modelVersion: FIRST_TOUCH_MODEL_VERSION, target: FIRST_TOUCH_FORECAST_TARGET, instrumentId, timeframe,
    horizonBars: H, asOf, referenceAt, targetAt, referencePrice: reference.c, barriers, probabilities, uncertainty,
    sampleCount, ambiguousRate, historicalEvaluation, status: abstainReasons.length ? 'ABSTAIN' : 'SHADOW',
    abstainReasons, calibrationStatus: 'MEASURED_NOT_CERTIFIED', tradingAuthority: false,
  };
}
