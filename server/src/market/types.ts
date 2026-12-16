export interface Candle { t: number; o: number; h: number; l: number; c: number; v: number; qv?: number; n?: number; tbv?: number; closeTime?: number }
/** Structural candle validation shared by charts and incremental features.
 * Timeframe continuity/closed-bar freshness belong to the caller. */
export function validCandleValues(c: Candle): boolean {
  return [c.t, c.o, c.h, c.l, c.c, c.v].every(Number.isFinite) && c.t >= 0 &&
    Math.min(c.o, c.h, c.l, c.c) > 0 && c.v >= 0 &&
    c.l <= Math.min(c.o, c.c) && c.h >= Math.max(c.o, c.c) && c.h >= c.l &&
    (c.tbv === undefined || (Number.isFinite(c.tbv) && c.tbv >= 0 && c.tbv <= c.v)) &&
    (c.qv === undefined || (Number.isFinite(c.qv) && c.qv >= 0)) &&
    (c.n === undefined || (Number.isSafeInteger(c.n) && c.n >= 0)) &&
    (c.closeTime === undefined || (Number.isFinite(c.closeTime) && c.closeTime >= c.t));
}
export type Market = 'crypto' | 'crypto-dex' | 'forex' | 'stocks' | 'commodities';
export interface Instrument {
  id: string; // canonical: crypto:binance:BTCUSDT
  symbol: string; base: string; quote: string; market: Market; venue: string;
  tickSize: number; stepSize: number; minQty: number; minNotional: number;
  /** Venue maximum entry quantity when known (Binance LOT_SIZE / MARKET_LOT_SIZE). */
  maxQty?: number;
}
export type Interval = '15m' | '1h' | '4h';
export const INTERVAL_MS: Record<Interval, number> = { '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000 };
