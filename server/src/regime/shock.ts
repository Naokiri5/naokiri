/**
 * Market shock (change-point) detector over closed candles.
 *
 * It flags the latest closed bar when its log return is extreme against a robust (median/MAD) baseline of the
 * preceding returns, or when an unusually wide bar coincides with unusual volume. The signal bar is never part of
 * its own baseline, so a closed prefix gives the same answer no matter what follows it.
 *
 * This is evidence only. It has no order, risk or strategy authority. Callers may use it to abstain or to restrict
 * entries; it never loosens a limit and never touches exits or protection.
 */
import { closedCandleMotion } from '../features/indicators.js';
import { quantile } from '../core/util.js';
import type { Candle } from '../market/types.js';

export const SHOCK_POLICY_VERSION = 'robust-shock-v1';
export const SHOCK_BASELINE_BARS = 48;
/** |robust z| of the latest log return that alone marks a shock. */
export const SHOCK_RETURN_Z = 4;
/** A bar at least this many prior ATRs wide is a shock when volume is also unusual. */
export const SHOCK_RANGE_ATR = 2.5;
export const SHOCK_VOLUME_Z = 3;
/** Floor on the MAD scale so a perfectly flat baseline cannot turn tiny moves into infinite z-scores. */
const MIN_RETURN_SCALE = 1e-5;
const MIN_VOLUME_SCALE = 1e-9;
const MAD_TO_SIGMA = 1.4826;

export type ShockDirection = 'UP' | 'DOWN';

export interface MarketShockAssessment {
  policyVersion: typeof SHOCK_POLICY_VERSION;
  /** Open time of the assessed (latest) closed bar. */
  barTime: number;
  shock: boolean;
  direction: ShockDirection | null;
  returnZ: number;
  volumeZ: number | null;
  rangeToPriorAtr: number | null;
  reasons: ('EXTREME_RETURN' | 'RANGE_AND_VOLUME_EXPANSION')[];
  tradingAuthority: false;
}

function robustZ(value: number, baseline: readonly number[], minScale: number) {
  const sorted = [...baseline].sort((a, b) => a - b);
  const median = quantile(sorted, 0.5);
  const deviations = sorted.map((x) => Math.abs(x - median)).sort((a, b) => a - b);
  const scale = Math.max(MAD_TO_SIGMA * quantile(deviations, 0.5), minScale);
  return (value - median) / scale;
}

/**
 * Assess the latest bar of a contiguous, already validated closed-candle series.
 * Returns null when there is not enough history or a price is not positive (fail closed: unknown is not "no shock").
 */
export function assessMarketShock(candles: readonly Candle[]): MarketShockAssessment | null {
  if (!Array.isArray(candles) || candles.length < SHOCK_BASELINE_BARS + 2) return null;
  const window = candles.slice(-(SHOCK_BASELINE_BARS + 2));
  if (window.some((bar) => !(bar.c > 0) || !(bar.o > 0) || !(bar.h >= bar.l))) return null;
  const returns = window.slice(1).map((bar, i) => Math.log(bar.c / window[i].c));
  const latestReturn = returns.at(-1)!;
  const returnZ = robustZ(latestReturn, returns.slice(0, -1), MIN_RETURN_SCALE);

  const volumes = window.map((bar) => bar.v);
  const volumeZ = volumes.every((v) => Number.isFinite(v) && v >= 0)
    ? robustZ(volumes.at(-1)!, volumes.slice(1, -1), MIN_VOLUME_SCALE) : null;
  const rangeToPriorAtr = closedCandleMotion(candles)?.rangeToPriorAtr ?? null;

  const reasons: MarketShockAssessment['reasons'] = [];
  if (Math.abs(returnZ) >= SHOCK_RETURN_Z) reasons.push('EXTREME_RETURN');
  if (rangeToPriorAtr !== null && rangeToPriorAtr >= SHOCK_RANGE_ATR && volumeZ !== null && volumeZ >= SHOCK_VOLUME_Z) {
    reasons.push('RANGE_AND_VOLUME_EXPANSION');
  }
  // Direction is the close-to-close move, so a gap that partly recovers inside the bar still reads as a drop.
  const shock = reasons.length > 0 && latestReturn !== 0;
  return {
    policyVersion: SHOCK_POLICY_VERSION, barTime: window.at(-1)!.t, shock,
    direction: shock ? (latestReturn > 0 ? 'UP' : 'DOWN') : null,
    returnZ, volumeZ, rangeToPriorAtr, reasons: shock ? reasons : [], tradingAuthority: false,
  };
}
