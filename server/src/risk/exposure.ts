import { market } from '../market/store.js';
import { bookAge, QUALITY_LIMITS } from '../market/quality.js';
import type { PositionRow } from '../portfolio/ledger.js';

/** Marked gross notional of an open long position, using the exact mark selected by accountState.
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
 * For cap R in [0,1], existing equity E and exposure X, the post-entry inequality is
 * X + (1-R)*newMarkValue + R*(actualEntryCostIncludingFee) <= R*E.
 * Charging the greater of decision mark and worst executable price, plus fee, is a conservative
 * upper bound on both terms. The result is expressed in worst-entry notional, the canonical OMS sizing unit.
 * Unconfigured limits are omitted by the callers; no new balance or reservation table is created. */
export function exposureNotionalLimit(pct: number, equity: number, existingNotional: number,
  worstEntry: number, decisionMark: number, feeRate: number) {
  if (![pct,equity,existingNotional,worstEntry,decisionMark,feeRate].every(Number.isFinite) ||
      pct < 1 || pct > 100 || existingNotional < 0 || worstEntry <= 0 || decisionMark <= 0 || feeRate < 0)
    throw new Error('INVALID_EXPOSURE_EVIDENCE');
  const limit = Math.max(0,equity) * (pct / 100);
  const headroom = Math.max(0,limit - existingNotional);
  const costMultiplier = Math.max(1,decisionMark / worstEntry) * (1 + feeRate);
  const maxNotional = headroom / costMultiplier;
  if (![limit,headroom,costMultiplier,maxNotional].every(Number.isFinite))
    throw new Error('INVALID_EXPOSURE_EVIDENCE');
  return { limit, headroom, maxNotional };
}
