import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { validateCandles } from '../chart/analysis.js';
import { sha256 } from '../core/util.js';
import { J } from '../db/db.js';
import { INTERVAL_MS, type Candle, type Interval } from '../market/types.js';
import type { FuturesResearchSymbol } from '../providers/binanceFuturesResearch.js';
import { scoreMulticlassForecast } from './calibration.js';
import { DIRECTION_FORECAST_SOURCE, DIRECTION_FORECAST_TARGET, directionOutcome, type DirectionForecast } from './directionForecast.js';

export function directionOutcomeSourceReference(symbol: FuturesResearchSymbol, timeframe: Interval, openAt: number) {
  return `binance:usdm:klines:${symbol}:${timeframe}:${openAt}`;
}

export function deriveDirectionOutcomeEvidence(forecast: DirectionForecast, bar: Candle) {
  if (bar.t !== forecast.targetAt - INTERVAL_MS[forecast.horizon] || bar.closeTime !== forecast.targetAt - 1 ||
      validateCandles([bar], forecast.horizon, forecast.targetAt).length) return null;
  const realizedClass = directionOutcome(bar.c / forecast.referencePrice, forecast.deadbandBps);
  if (!realizedClass) return null;
  const outcome: 0 | 1 = realizedClass === 'BULLISH' ? 1 : 0;
  return { outcome, realizedClass, score: scoreMulticlassForecast(forecast.probabilities, realizedClass) };
}

const storedOutcome = z.object({
  observedPrice: z.number().positive(), observedAt: z.int().positive(), receivedAt: z.int().positive(),
  sourceReference: z.string().max(160), provenance: z.literal(DIRECTION_FORECAST_SOURCE),
  target: z.literal(DIRECTION_FORECAST_TARGET), bar: z.looseObject({
    t: z.int().positive(), o: z.number().positive(), h: z.number().positive(), l: z.number().positive(),
    c: z.number().positive(), v: z.number().nonnegative(), closeTime: z.int().positive(),
  }),
  barHash: z.string().regex(/^[a-f0-9]{64}$/), realizedClass: z.enum(['BULLISH', 'SIDEWAYS', 'BEARISH']), score: z.unknown(),
});

/** Read provider-backed outcome evidence without treating stored scores as independent measurements. */
export function verifyStoredDirectionOutcome(
  forecast: DirectionForecast, symbol: FuturesResearchSymbol, outcomeRow: { createdAt: number; outcome: number; payload: string },
  reviewedAt: number,
) {
  let raw: unknown;
  try { raw = JSON.parse(outcomeRow.payload); } catch { return null; }
  const decoded = storedOutcome.safeParse(raw);
  if (!decoded.success) return null;
  const p = decoded.data;
  // Preserve the original bar field order used by the settlement writer's hash.
  if (p.observedAt !== forecast.targetAt || p.receivedAt !== outcomeRow.createdAt ||
      p.receivedAt < forecast.targetAt || p.receivedAt > reviewedAt ||
      p.observedPrice !== p.bar.c || p.sourceReference !== directionOutcomeSourceReference(symbol, forecast.horizon, p.bar.t) ||
      p.barHash !== sha256(J((raw as { bar: unknown }).bar))) return null;
  const derived = deriveDirectionOutcomeEvidence(forecast, p.bar);
  if (!derived || derived.outcome !== outcomeRow.outcome || derived.realizedClass !== p.realizedClass ||
      !isDeepStrictEqual(derived.score, p.score)) return null;
  return derived;
}
