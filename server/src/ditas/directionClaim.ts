import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { sha256 } from '../core/util.js';
import { get, J } from '../db/db.js';
import { INTERVAL_MS } from '../market/types.js';
import { futuresResearchSymbol } from '../providers/binanceFuturesResearch.js';
import { scoreMulticlassForecast } from './calibration.js';
import {
  DIRECTION_DEADBAND_BPS, DIRECTION_FORECAST_TARGET, DIRECTION_MAX_CANDLES, DIRECTION_MIN_CANDLES,
  DIRECTION_MODEL_VERSION, DIRECTION_REGISTRATION_MAX_LAG_MS, type DirectionForecast,
} from './directionForecast.js';
import { verifyObservedDirectionInput } from './directionInput.js';
import { memoryEventContentHash, type MemoryEventContent } from './memoryEvidence.js';

const probabilities = z.strictObject({
  BULLISH: z.number().min(0).max(1),
  SIDEWAYS: z.number().min(0).max(1),
  BEARISH: z.number().min(0).max(1),
});
const time = z.int().positive();
const historicalScore = z.object({ brierScore: z.number().min(0).max(2), logLoss: z.number().nonnegative() });
const forecastRecord = z.object({
  modelVersion: z.literal(DIRECTION_MODEL_VERSION),
  instrumentId: z.string().min(1).max(64),
  horizon: z.enum(['15m', '1h', '4h']),
  asOf: time,
  referenceAt: time,
  targetAt: time,
  referencePrice: z.number().positive(),
  deadbandBps: z.int().positive(),
  sampleCount: z.int().min(DIRECTION_MIN_CANDLES - 1).max(DIRECTION_MAX_CANDLES - 1),
  probabilities,
  empiricalPriceRange: z.object({
    lower: z.number().positive(), upper: z.number().positive(),
    lowerQuantile: z.literal(0.1), upperQuantile: z.literal(0.9),
  }),
  historicalEvaluation: z.object({ sampleCount: z.int().positive(), model: historicalScore, uniform: historicalScore }),
  calibrationStatus: z.literal('MEASURED_NOT_CERTIFIED'),
  tradingAuthority: z.literal(false),
}) satisfies z.ZodType<DirectionForecast>;
const eventRecord = z.object({ reason: z.literal('PROSPECTIVE_RESEARCH_FORECAST'), forecast: forecastRecord });
const projectionRecord = forecastRecord.pick({
  referenceAt: true, referencePrice: true, modelVersion: true, instrumentId: true, deadbandBps: true, probabilities: true,
}).extend({
  target: z.literal(DIRECTION_FORECAST_TARGET),
  timeframe: forecastRecord.shape.horizon,
  provenance: z.literal('ENGINE_DIRECTION_RESEARCH'),
  binaryProjection: z.literal('BULLISH'),
});

export interface StoredDirectionForecastRow {
  id: string; dedupe_key: string; event_id: string; created_at: number; target_at: number;
  probability: number; cohort: string; payload: string;
}

/** Common identity for the immutable market claim and its calibration cohort. */
export function directionClaimIdentity(
  forecast: Pick<DirectionForecast, 'instrumentId' | 'modelVersion' | 'horizon' | 'deadbandBps' | 'targetAt'>,
  createdAt: number,
) {
  const { instrumentId, modelVersion, horizon, deadbandBps, targetAt } = forecast;
  const scope = [DIRECTION_FORECAST_TARGET, instrumentId, modelVersion, horizon, deadbandBps];
  const leadQuarterBars = Math.ceil((targetAt - createdAt) / (INTERVAL_MS[horizon] / 4));
  return { dedupeKey: sha256(J([...scope, targetAt])), cohort: J([...scope, leadQuarterBars]) };
}

/** Verify the original event bytes and the exact fields copied into the forecast index. */
export function readVerifiedDirectionClaim(row: StoredDirectionForecastRow) {
  const event = get<MemoryEventContent & { hash: string }>('SELECT * FROM ditas_events WHERE id=?', row.event_id);
  if (!event || event.id !== row.event_id || event.kind !== 'DIRECTION_FORECAST' ||
      event.created_at !== row.created_at || event.strategy !== null || event.decision_id !== null ||
      event.parent_event_id !== null || event.hash !== memoryEventContentHash(event)) return null;

  let eventPayload: unknown, projectionPayload: unknown;
  try {
    eventPayload = JSON.parse(event.payload);
    projectionPayload = JSON.parse(row.payload);
  } catch { return null; }
  const original = eventRecord.safeParse(eventPayload), projection = projectionRecord.safeParse(projectionPayload);
  if (!original.success || !projection.success) return null;

  const { forecast } = original.data;
  const symbol = futuresResearchSymbol(forecast.instrumentId);
  const width = INTERVAL_MS[forecast.horizon];
  const { dedupeKey, cohort } = directionClaimIdentity(forecast, row.created_at);
  if (!symbol || event.instrument !== forecast.instrumentId || event.dedupe_key !== 'direction:' + dedupeKey ||
      row.dedupe_key !== dedupeKey || row.cohort !== cohort || row.target_at !== forecast.targetAt ||
      forecast.targetAt % width !== 0 || forecast.referenceAt !== forecast.targetAt - width ||
      forecast.asOf < forecast.referenceAt || !Number.isSafeInteger(row.created_at) || row.created_at < forecast.asOf ||
      row.created_at >= forecast.targetAt || row.created_at - forecast.asOf > DIRECTION_REGISTRATION_MAX_LAG_MS ||
      forecast.deadbandBps !== DIRECTION_DEADBAND_BPS[forecast.horizon] ||
      forecast.empiricalPriceRange.lower > forecast.empiricalPriceRange.upper ||
      forecast.historicalEvaluation.sampleCount > forecast.sampleCount ||
      row.probability !== forecast.probabilities.BULLISH) return null;
  const { referenceAt, referencePrice, modelVersion, instrumentId, deadbandBps, probabilities } = forecast;
  if (!isDeepStrictEqual(projection.data, {
    target: DIRECTION_FORECAST_TARGET, referenceAt, referencePrice, modelVersion, instrumentId, timeframe: forecast.horizon,
    deadbandBps, probabilities, provenance: 'ENGINE_DIRECTION_RESEARCH', binaryProjection: 'BULLISH',
  })) return null;

  try { scoreMulticlassForecast(forecast.probabilities, 'BULLISH'); }
  catch { return null; }
  // The parser above verifies the original shape. Inspect the hashed raw event
  // for the optional input lineage without silently treating invalid lineage as legacy.
  const observedInput = eventPayload !== null && typeof eventPayload === 'object' && Object.hasOwn(eventPayload, 'inputLineage');
  if (observedInput && !verifyObservedDirectionInput(forecast, (eventPayload as { inputLineage: unknown }).inputLineage,
    row.created_at)) return null;
  return { forecast, symbol, eventHash: event.hash, observedInput };
}
