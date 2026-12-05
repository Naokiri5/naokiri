import type { TradeBar, TradeEvent } from './tradeBars.js';

/**
 * Bounded research projections over the existing accepted market events and finalized
 * bars. Not a second bar builder, executable depth, trading signal, or risk authority.
 * Inspired by Order Flow Tracker's footprint/DOM analytics (reference in traceability).
 * All volume/price values use the incumbent 1e9 fixed-point market format.
 */
export const MAX_PRICE_TIME_LEVELS = 256;
// At most eight one-second buckets intersect a 6.5s sample generation.
export const MAX_SAMPLE_SECONDS = 8;
export const DEPTH_LEVEL_LIMIT = 10;
type Level = { buy: bigint; sell: bigint; prints: number };
const emptyLevel = (): Level => ({ buy: 0n, sell: 0n, prints: 0 });
const sum = (a: Level, b: Level) => { a.buy += b.buy; a.sell += b.sell; a.prints += b.prints; };
const sortedPrices = (prices: Iterable<bigint>, descending = false) =>
  [...prices].sort((a, b) => a === b ? 0 : (a < b ? -1 : 1) * (descending ? -1 : 1));

export interface ObservedFootprintLevel {
  priceFp: string;
  buyBaseFp: string;
  sellBaseFp: string;
  deltaBaseFp: string;
  aggregatePrints: number;
}

export interface ObservedFlow {
  /** Totals cover only the finalized nonempty seconds returned by the canonical builder. */
  barCount: number;
  coveredSeconds: number;
  firstBarStartMs: number;
  lastBarEndMs: number;
  aggregatePrints: number;
  buyBaseFp: string;
  sellBaseFp: string;
  deltaBaseFp: string;
  profileStatus: 'OBSERVED' | 'LEVEL_LIMIT' | 'BAR_MISMATCH';
  pointOfControlPriceFp: string | null;
  levels: ObservedFootprintLevel[] | null;
}

export class ObservedFlowProfile {
  private readonly seconds = new Map<number, Map<bigint, Level> | null>();
  private windowOverflow = false;

  /** Called only after the canonical builder accepts this event. */
  accept(trade: TradeEvent) {
    if (this.windowOverflow) return;
    const start = Math.floor(trade.eventTimeMs / 1_000) * 1_000;
    let levels = this.seconds.get(start);
    if (levels === null) return;
    if (!levels) {
      if (this.seconds.size === MAX_SAMPLE_SECONDS) {
        this.windowOverflow = true; this.seconds.clear(); return;
      }
      levels = new Map(); this.seconds.set(start, levels);
    }
    let level = levels.get(trade.priceFp);
    if (!level) {
      if (levels.size === MAX_PRICE_TIME_LEVELS) {
        this.seconds.set(start, null); return;
      }
      level = emptyLevel(); levels.set(trade.priceFp, level);
    }
    if (trade.aggressor === 'buy') level.buy += trade.baseQtyFp;
    else level.sell += trade.baseQtyFp;
    level.prints++;
  }

  /** No partial/overflowed profile is ever represented as a complete footprint. */
  project(bars: readonly TradeBar[]): ObservedFlow | null {
    if (!bars.length || bars.some((bar, i) => bar.intervalMs !== 1_000 || bar.status !== 'FINAL' ||
        bar.endMs !== bar.startMs + 1_000 || bar.trades <= 0 ||
        bar.buyBaseFp < 0n || bar.baseVolumeFp < bar.buyBaseFp || bar.baseVolumeFp <= 0n ||
        bar.quality.feedGap || bar.quality.invalidated || bar.quality.provisionalTrades !== 0 ||
        (i > 0 && bar.startMs < bars[i - 1].endMs))) return null;
    const total = emptyLevel();
    for (const bar of bars) sum(total, { buy: bar.buyBaseFp,
      sell: bar.baseVolumeFp - bar.buyBaseFp, prints: bar.trades });
    const summary = {
      barCount: bars.length, coveredSeconds: bars.length, firstBarStartMs: bars[0].startMs,
      lastBarEndMs: bars[bars.length - 1].endMs, aggregatePrints: total.prints,
      buyBaseFp: total.buy.toString(), sellBaseFp: total.sell.toString(), deltaBaseFp: (total.buy - total.sell).toString(),
    };
    const unavailable = (profileStatus: 'LEVEL_LIMIT' | 'BAR_MISMATCH'): ObservedFlow =>
      ({ ...summary, profileStatus, pointOfControlPriceFp: null, levels: null });
    if (this.windowOverflow) return unavailable('LEVEL_LIMIT');
    const combined = new Map<bigint, Level>();
    let publishedCells = 0;
    for (const bar of bars) {
      const observed = this.seconds.get(bar.startMs);
      if (observed === undefined) return unavailable('BAR_MISMATCH');
      if (observed === null || (publishedCells += observed.size) > MAX_PRICE_TIME_LEVELS)
        return unavailable('LEVEL_LIMIT');
      const check = emptyLevel();
      for (const [price, level] of observed) {
        sum(check, level);
        const existing = combined.get(price);
        if (existing) sum(existing, level);
        else combined.set(price, { ...level });
      }
      if (check.buy !== bar.buyBaseFp || check.sell !== bar.baseVolumeFp - bar.buyBaseFp ||
          check.prints !== bar.trades) return unavailable('BAR_MISMATCH');
    }
    let poc: bigint | null = null, maxVolume = -1n;
    const levels = sortedPrices(combined.keys()).map(price => {
      const level = combined.get(price)!;
      if (level.buy + level.sell > maxVolume) { poc = price; maxVolume = level.buy + level.sell; }
      return { priceFp: price.toString(), buyBaseFp: level.buy.toString(), sellBaseFp: level.sell.toString(),
        deltaBaseFp: (level.buy - level.sell).toString(), aggregatePrints: level.prints };
    });
    return { ...summary, profileStatus: 'OBSERVED', pointOfControlPriceFp: poc === null ? null : String(poc), levels };
  }
}

/** Expand from POC toward the higher-volume adjacent price; lower price wins ties. */
export function observedValueArea(flow: ObservedFlow | null) {
  if (flow?.profileStatus !== 'OBSERVED' || !flow.levels) return null;
  const prices = flow.levels.map(level => level.priceFp);
  const volumes = flow.levels.map(level => BigInt(level.buyBaseFp) + BigInt(level.sellBaseFp));
  const poc = prices.indexOf(flow.pointOfControlPriceFp ?? '');
  if (poc < 0) return null;
  const total = volumes.reduce((sum, volume) => sum + volume, 0n);
  let low = poc, high = poc, included = volumes[poc];
  while (included * 10n < total * 7n) {
    if (low > 0 && (high === volumes.length - 1 || volumes[low - 1] >= volumes[high + 1]))
      included += volumes[--low];
    else included += volumes[++high];
  }
  return { lowPriceFp: prices[low], highPriceFp: prices[high] };
}

export interface ObservedDepth {
  /** Closest tracked levels only; not proof of complete venue or executable depth. */
  levelLimit: number;
  bidLevels: number;
  askLevels: number;
  trackedBidLevels: number;
  trackedAskLevels: number;
  bidBaseFp: string;
  askBaseFp: string;
  /** Signed (bid-ask)/(bid+ask) in integer bps, truncating toward zero. */
  imbalanceBps: number;
  /** Spread in thousandths of a basis point; integer truncation. */
  spreadMilliBps: number;
  /** Opposite-price weighted by the displayed quantity at the two best tracked prices. */
  micropriceFp: string;
}

/** Called with the already validated, bridged, uncrossed single-venue depth at sample end. */
export function observedDepth(bids: ReadonlyMap<bigint, bigint>, asks: ReadonlyMap<bigint, bigint>): ObservedDepth {
  // Compare the same number of tracked levels per side; never compare a thin
  // one-level subset against ten levels on the other side.
  const count = Math.min(DEPTH_LEVEL_LIMIT, bids.size, asks.size);
  if (count === 0) throw new Error('EMPTY_BOOK');
  const bidPrices = sortedPrices(bids.keys(), true).slice(0, count);
  const askPrices = sortedPrices(asks.keys()).slice(0, count);
  const bid = bidPrices[0], ask = askPrices[0];
  const bidSize = bids.get(bid)!, askSize = asks.get(ask)!;
  const bidSum = bidPrices.reduce((total, price) => total + bids.get(price)!, 0n);
  const askSum = askPrices.reduce((total, price) => total + asks.get(price)!, 0n);
  return {
    levelLimit: DEPTH_LEVEL_LIMIT, bidLevels: bidPrices.length, askLevels: askPrices.length,
    trackedBidLevels: bids.size, trackedAskLevels: asks.size,
    bidBaseFp: bidSum.toString(), askBaseFp: askSum.toString(),
    imbalanceBps: Number((bidSum - askSum) * 10_000n / (bidSum + askSum)),
    spreadMilliBps: Number((ask - bid) * 20_000_000n / (ask + bid)),
    micropriceFp: ((ask * bidSize + bid * askSize) / (bidSize + askSize)).toString(),
  };
}
