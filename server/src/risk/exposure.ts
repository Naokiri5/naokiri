import { market } from '../market/store.js';
import { bookAge, QUALITY_LIMITS } from '../market/quality.js';
import type { PositionRow } from '../portfolio/ledger.js';

export function positionCapacityDenials(positions: readonly { instrument: string }[], instrumentId: string,
  maxConcurrentPositions: number): string[] {
  const denials: string[] = [];
  if (positions.length >= maxConcurrentPositions) denials.push(`MAX_CONCURRENT_POSITIONS ${positions.length}`);
  if (positions.some(position => position.instrument === instrumentId)) denials.push('DUPLICATE_INSTRUMENT_POSITION');
  return denials;
}

export function entryLossPerUnit(entryPrice: number, conservativeStopFill: number, feeRate: number): number {
  return entryPrice - conservativeStopFill + feeRate * (entryPrice + conservativeStopFill);
}

export function aggregateOpenRisk(equity: number, currentOpenRisk: number, prospectiveLoss: number,
  maxOpenRiskPct: number): { remaining: number; denial: string | null } {
  const remaining = equity * (maxOpenRiskPct / 100) - currentOpenRisk;
  const denial = prospectiveLoss > remaining + 1e-9
    ? `AGGREGATE_OPEN_RISK ${(((currentOpenRisk + prospectiveLoss) / equity) * 100).toFixed(2)}% > ${maxOpenRiskPct}%`
    : null;
  return { remaining, denial };
}

/** Marked gross notional of an open long position. The gate separately verifies executable liquidation depth.
 * A fresh receipt cannot make an old provider quote usable. Missing/invalid evidence cannot free headroom. */
export function markedExposure(position: PositionRow, nowTs: number): number | null {
  const instrument = market.instruments.get(position.instrument);
  const mark = market.price(position.instrument);
  if (!instrument || !mark || !Number.isFinite(position.qty) || position.qty <= 0 || position.direction !== 'LONG' ||
      ![mark.price, mark.bid, mark.ask].every(x => Number.isFinite(x) && x > 0) || mark.bid > mark.ask ||
      !Number.isSafeInteger(mark.ts) || mark.ts <= 0 || mark.ts > nowTs ||
      nowTs - mark.ts > QUALITY_LIMITS.maxQuoteAgeMs) return null;
  const ticker = market.tickers.get(position.instrument);
  if (ticker && mark.ts === ticker.receivedAt) {
    // market.price() selected the ticker. Its exchange event must also be fresh and scoped.
    if (ticker.instrumentId !== instrument.id || ticker.symbol !== instrument.symbol || ticker.source !== instrument.venue ||
        !Number.isSafeInteger(ticker.providerTs) || ticker.providerTs <= 0 ||
        ticker.providerTs > mark.ts + QUALITY_LIMITS.clockSkewMs ||
        ticker.providerTs > nowTs + QUALITY_LIMITS.clockSkewMs ||
        nowTs - ticker.providerTs > QUALITY_LIMITS.maxQuoteAgeMs) return null;
  } else {
    // market.price() selected the book midpoint. Neither invalid nor future local books are valid marks.
    const age = bookAge(market.deep.get(position.instrument)?.book, nowTs);
    if (age === null || age > QUALITY_LIMITS.maxQuoteAgeMs) return null;
  }
  const value = position.qty * mark.price;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Bound a new entry's maximum fill notional while it consumes one portfolio exposure budget.
 * For cap R, existing equity E and exposure X, the post-entry inequality is
 * X + grossMark + R*(entryCostWithFee - liquidationValue) <= R*E.
 * Keep the previous mark-based charge as a lower bound and account for any larger equity drop indicated by bid depth.
 * Unconfigured limits are omitted by the callers; no new balance or reservation table is created. */
export function exposureNotionalLimit(pct: number, equity: number, existingNotional: number,
  worstEntry: number, decisionMark: number, feeRate: number, liquidationFloor = decisionMark) {
  if (![pct, equity, existingNotional, worstEntry, decisionMark, feeRate, liquidationFloor].every(Number.isFinite) ||
      pct < 1 || pct > 100 || existingNotional < 0 || worstEntry <= 0 || decisionMark <= 0 || feeRate < 0 || liquidationFloor < 0)
    throw new Error('INVALID_EXPOSURE_EVIDENCE');
  const ratio = pct / 100;
  const limit = Math.max(0, equity) * ratio;
  const headroom = Math.max(0, limit - existingNotional);
  const equityLossPerUnit = Math.max(0, worstEntry * (1 + feeRate) - liquidationFloor);
  const costMultiplier = Math.max(Math.max(1, decisionMark / worstEntry) * (1 + feeRate),
    (decisionMark + ratio * equityLossPerUnit) / worstEntry);
  const maxNotional = headroom / costMultiplier;
  if (![limit,headroom,costMultiplier,maxNotional].every(Number.isFinite))
    throw new Error('INVALID_EXPOSURE_EVIDENCE');
  return { limit, headroom, maxNotional };
}
