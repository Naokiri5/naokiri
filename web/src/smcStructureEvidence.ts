import { researchEvidenceRemainingMs } from './researchEvidenceTime';

/** Additive read model from DEEP research, not a strategy or execution contract. */
export interface SmcStructureSample {
  version: 'smc-structure-v1';
  instrument: string;
  asOf: number;
  expiresAt: number | null;
  tradingAuthority: false;
  stance: 'ABSTAIN';
  status: 'OBSERVED' | 'INCOMPLETE' | 'INVALID';
  reasons: readonly string[];
  bias: 'BULLISH' | 'BEARISH' | 'UNALIGNED';
  range: {
    low: number; high: number; equilibrium: number;
    zone: 'PREMIUM' | 'DISCOUNT' | 'EQUILIBRIUM' | 'OUTSIDE';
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

type DisplayStatus = SmcStructureSample['status'] | 'UNAVAILABLE' | 'EXPIRED';

export interface SmcStructurePresentation {
  status: DisplayStatus;
  remainingMs: number;
  evidence: SmcStructureSample | null;
}

// Observations expire at the next 15-minute close; do not extend that window in UI.
const SIGNAL_WINDOW_MS = 15 * 60_000;

const finite = (...values: unknown[]) => values.every(value => typeof value === 'number' && Number.isFinite(value));
const timestamp = (...values: unknown[]) => values.every(value => typeof value === 'number' && Number.isSafeInteger(value));

// Check the presentation contract, not the SMC calculation. Decisions and
// pattern validation stay in the server's canonical research engine.
function hasDisplayFields(sample: SmcStructureSample): boolean {
  const { range, sweep, displacement, bias } = sample;
  return (bias === 'BULLISH' || bias === 'BEARISH' || bias === 'UNALIGNED') &&
    (range === null || (!!range && finite(range.low, range.high, range.equilibrium, range.evaluatedPrice) &&
      timestamp(range.anchoredAt, range.evaluatedAt) &&
      ['PREMIUM', 'DISCOUNT', 'EQUILIBRIUM', 'OUTSIDE'].includes(range.zone))) &&
    (sweep === null || (!!sweep && finite(sweep.level, sweep.wick, sweep.relativeVolume) &&
      timestamp(sweep.sweptAt, sweep.reclaimedAt) && (sweep.side === 'LOW' || sweep.side === 'HIGH'))) &&
    (displacement === null || (!!displacement &&
      finite(displacement.rangeToPriorAtr, displacement.bodyFraction, displacement.gapLow, displacement.gapHigh) &&
      timestamp(displacement.detectedAt) && (displacement.direction === 'UP' || displacement.direction === 'DOWN')));
}

export function smcStructurePresentation(sample: SmcStructureSample | null | undefined,
  instrument: string | null, resultAsOf: number, serverAsOf: number | undefined, requestedAt: number | null,
  now: number, monotonicNow: number): SmcStructurePresentation {
  const hidden = (status: DisplayStatus): SmcStructurePresentation => ({ status, remainingMs: 0, evidence: null });
  if (!sample || !instrument || sample.instrument !== instrument || sample.version !== 'smc-structure-v1' ||
      sample.tradingAuthority !== false || sample.stance !== 'ABSTAIN' || sample.asOf !== resultAsOf ||
      !Number.isSafeInteger(sample.asOf) || !Array.isArray(sample.reasons) ||
      !sample.reasons.every(reason => typeof reason === 'string')) return hidden('UNAVAILABLE');
  if (sample.status !== 'OBSERVED' && sample.status !== 'INCOMPLETE' && sample.status !== 'INVALID')
    return hidden('UNAVAILABLE');
  if (sample.status === 'INVALID' ? sample.expiresAt !== null :
      !Number.isSafeInteger(sample.expiresAt) || !hasDisplayFields(sample)) return hidden('UNAVAILABLE');
  // Invalid reports have no evidence lifetime. Keep refusal reasons only, and
  // withdraw even those after one signal window; they never expose price levels.
  const expiresAt = sample.expiresAt ?? sample.asOf + SIGNAL_WINDOW_MS;
  const remainingMs = researchEvidenceRemainingMs(sample.asOf, expiresAt, SIGNAL_WINDOW_MS,
    serverAsOf, requestedAt, now, monotonicNow);
  if (remainingMs <= 0) return hidden('EXPIRED');
  const evidence = sample.status === 'INVALID' ? {
    ...sample, bias: 'UNALIGNED' as const, range: null, sweep: null, displacement: null,
  } : sample;
  return { status: sample.status, remainingMs, evidence };
}
