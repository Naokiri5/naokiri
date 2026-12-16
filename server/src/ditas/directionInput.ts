import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { payloadHash } from '../fabric/contracts.js';
import type { Candle } from '../market/types.js';
import {
  buildDirectionForecast, DIRECTION_FORECAST_SOURCE, DIRECTION_MAX_CANDLES, DIRECTION_MIN_CANDLES,
  DIRECTION_MODEL_VERSION, DIRECTION_REGISTRATION_MAX_LAG_MS, type DirectionForecast,
} from './directionForecast.js';

const positiveTime = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const price = z.number().finite().positive();
const inputLineage = z.object({
  version: z.literal('direction-observed-prefix-v1'),
  source: z.literal(DIRECTION_FORECAST_SOURCE),
  modelVersion: z.literal(DIRECTION_MODEL_VERSION),
  instrumentId: z.string().min(1).max(100),
  horizon: z.enum(['15m', '1h', '4h']),
  closedBarCutoffAt: positiveTime,
  capturedAt: positiveTime,
  bars: z.array(z.tuple([positiveTime, price, price, price, price, z.number().finite().nonnegative(), positiveTime]))
    .min(DIRECTION_MIN_CANDLES).max(DIRECTION_MAX_CANDLES),
  inputHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type DirectionInputLineage = z.infer<typeof inputLineage>;

/** Freeze the model's normalized inputs when observed locally. This records no claim about earlier venue revisions. */
export function captureObservedDirectionInput(
  forecast: DirectionForecast, candles: readonly Candle[], closedBarCutoffAt: number,
): DirectionInputLineage | null {
  const bars: DirectionInputLineage['bars'] = [];
  for (const { t, o, h, l, c, v, closeTime } of candles) {
    if (closeTime == null) return null;
    bars.push([t, o, h, l, c, v, closeTime]);
  }
  const prefix: Omit<DirectionInputLineage, 'inputHash'> = {
    version: 'direction-observed-prefix-v1', source: DIRECTION_FORECAST_SOURCE,
    modelVersion: forecast.modelVersion, instrumentId: forecast.instrumentId, horizon: forecast.horizon,
    closedBarCutoffAt, capturedAt: forecast.asOf, bars,
  };
  return { ...prefix, inputHash: payloadHash(prefix) };
}

/** Decode the recorded prefix and reproduce the complete prediction with the versioned incumbent estimator. */
export function verifyObservedDirectionInput(forecast: DirectionForecast, input: unknown, registeredAt: number): boolean {
  const result = inputLineage.safeParse(input);
  if (!result.success) return false;
  const { inputHash, ...prefix } = result.data;
  if (prefix.capturedAt !== forecast.asOf || !Number.isSafeInteger(registeredAt) ||
      prefix.capturedAt > registeredAt || registeredAt >= forecast.targetAt ||
      registeredAt - prefix.closedBarCutoffAt > DIRECTION_REGISTRATION_MAX_LAG_MS || prefix.modelVersion !== forecast.modelVersion ||
      prefix.instrumentId !== forecast.instrumentId || prefix.horizon !== forecast.horizon || inputHash !== payloadHash(prefix)) return false;
  const candles = prefix.bars.map(([t, o, h, l, c, v, closeTime]) => ({ t, o, h, l, c, v, closeTime }));
  const rebuilt = buildDirectionForecast(prefix.instrumentId, prefix.horizon, candles, prefix.capturedAt, prefix.closedBarCutoffAt);
  return isDeepStrictEqual(rebuilt, forecast);
}
