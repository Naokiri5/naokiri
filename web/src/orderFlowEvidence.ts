/** Projection of the existing DEEP research status contract, never an executable book. */
export interface OrderFlowSample {
  symbol: string;
  source: 'binance-usdm-public-stream-sample';
  status: 'OBSERVED' | 'UNAVAILABLE' | 'INVALID' | 'OFFLINE' | 'STALE';
  tradingAuthority: false;
  observedAt: number;
  expiresAt: number;
  evidence: null | {
    sourceDigest?: string;
    depth: { levelLimit: number; bidLevels: number; askLevels: number; trackedBidLevels: number; trackedAskLevels: number;
      bidBaseFp: string; askBaseFp: string; imbalanceBps: number; spreadMilliBps: number; micropriceFp: string };
    flow: null | {
      barCount: number; coveredSeconds: number; firstBarStartMs: number; lastBarEndMs: number;
      aggregatePrints: number; buyBaseFp: string; sellBaseFp: string; deltaBaseFp: string;
      profileStatus: 'OBSERVED' | 'LEVEL_LIMIT' | 'BAR_MISMATCH'; pointOfControlPriceFp: string | null;
      levels: null | { priceFp: string; buyBaseFp: string; sellBaseFp: string; deltaBaseFp: string; aggregatePrints: number }[];
    };
  };
}

export interface OrderFlowSkill {
  skillId: 'S51';
  instrumentId: string;
  expiresAt: number | null;
  status: 'READY' | 'WARMING_UP' | 'STALE' | 'GAP' | 'UNAVAILABLE';
  stance: 'ABSTAIN';
  reasons: readonly string[];
  financialAuthority: false;
  integrity: { sourceDigest: string | null; coveredSeconds: number; finalizedSeconds: number };
  features: {
    sampleCvd: readonly { startMs: number; endMs: number; cumulativeDeltaFp: string }[] | null;
    valueArea: { lowPriceFp: string; highPriceFp: string } | null;
  } | null;
}

/** Conservative expiry from server clock and monotonic time since request was sent.
 * Network latency can shorten but never extend the server-reported validity. */
export function orderFlowRemainingMs(sample: OrderFlowSample | null | undefined,
  symbol: string | null | undefined, serverAsOf: number | undefined, requestedAt: number | null,
  now: number, monotonicNow: number): number {
  if (!sample || sample.symbol !== symbol || sample.status !== 'OBSERVED' ||
      sample.source !== 'binance-usdm-public-stream-sample' || sample.tradingAuthority !== false ||
      !sample.evidence || !sample.evidence.depth || !Number.isSafeInteger(sample.observedAt) ||
      !Number.isSafeInteger(sample.expiresAt) || !Number.isSafeInteger(serverAsOf) ||
      serverAsOf === undefined || serverAsOf < sample.observedAt || requestedAt === null ||
      !Number.isFinite(requestedAt) || !Number.isFinite(monotonicNow) || monotonicNow < requestedAt ||
      !Number.isSafeInteger(now) || now < sample.observedAt || sample.expiresAt - sample.observedAt > 3_000)
    return 0;
  return Math.max(0, Math.min(sample.expiresAt - now,
    sample.expiresAt - serverAsOf - (monotonicNow - requestedAt)));
}

/** Render the exact 1e9 fixed-point wire values without IEEE-754 coercion. */
export function formatFlowFixed(value: string | null): string {
  if (typeof value !== 'string' || !/^-?\d{1,64}$/.test(value)) return '—';
  const negative = value.startsWith('-');
  const digits = (negative ? value.slice(1) : value).padStart(10, '0');
  const whole = digits.slice(0, -9).replace(/^0+(?=\d)/, '');
  const part = digits.slice(-9).replace(/0+$/, '');
  return (negative && /[1-9]/.test(digits) ? '-' : '') + whole + (part ? '.' + part : '');
}
