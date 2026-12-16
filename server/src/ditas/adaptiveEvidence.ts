/**
 * Adaptive market evidence for one closed-bar interval: what is happening (shock), what state a sharp decline is in
 * (falling knife) and which barrier is likely to be touched first (first-touch forecast, or an explicit abstention).
 *
 * Composition only; each part lives in its owning module. Shadow research evidence: no order, risk or strategy
 * authority, and nothing here is read by the decision engine, risk gate or OMS.
 */
import type { Candle, Interval } from '../market/types.js';
import { assessMarketShock, type MarketShockAssessment } from '../regime/shock.js';
import { assessFallingKnife, type FallingKnifeAssessment } from '../regime/fallingKnife.js';
import { buildFirstTouchForecast, type FirstTouchForecast } from './firstTouchForecast.js';

export interface AdaptiveIntervalEvidence {
  shock: MarketShockAssessment | null;
  fallingKnife: FallingKnifeAssessment | null;
  firstTouch: FirstTouchForecast | null;
  tradingAuthority: false;
}

export function assessAdaptiveInterval(instrumentId: string, interval: Interval, candles: readonly Candle[], asOf: number): AdaptiveIntervalEvidence {
  return {
    shock: assessMarketShock(candles),
    fallingKnife: assessFallingKnife(candles),
    firstTouch: buildFirstTouchForecast(instrumentId, interval, candles, asOf),
    tradingAuthority: false,
  };
}
