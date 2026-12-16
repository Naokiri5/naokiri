import { aggTrades } from '../providers/binance.js';
import { market } from '../market/store.js';
import { bus } from '../core/bus.js';

/**
 * Part 4 (CEX scope): large-print detection from public aggregated trades. These are exchange
 * trades above a liquidity-scaled threshold — NOT identified wallets. Wallet-level whale tracking
 * and copy trading require an on-chain provider (pending credentials) and are not simulated.
 */
export interface LargePrint { instrumentId: string; symbol: string; sourceTradeId: number; ts: number; receivedAt: number; price: number; qty: number; notional: number; side: 'BUY' | 'SELL'; threshold: number }
const PRINT_TTL_MS = 6 * 3600_000;
const prints: LargePrint[] = [];
const lastId = new Map<string, number>();
export const printThreshold = (quoteVol24h: number) => Math.max(100_000, quoteVol24h * 0.0004);

export async function scanPrints(ids = market.universe.slice(0, 12)) {
  let found = 0;
  for (const id of ids) {
    const ticker = market.tickers.get(id);
    const instrument = market.instruments.get(id);
    if (instrument?.venue !== 'binance' || ticker?.source !== 'binance' || ticker.symbol !== instrument.symbol ||
        !Number.isFinite(ticker.quoteVolume) || ticker.quoteVolume < 0) continue;
    const threshold = printThreshold(ticker.quoteVolume);
    let trades;
    try { trades = await aggTrades(ticker.symbol, 1000); } catch { continue; }
    const receivedAt = Date.now();
    let cursor = lastId.get(id) ?? -1;
    for (const a of trades) {
      if (a.id <= cursor || a.ts > receivedAt || a.ts <= receivedAt - PRINT_TTL_MS) continue;
      const notional = a.price * a.qty;
      if (!Number.isFinite(notional) || notional <= 0) continue;
      cursor = a.id;
      if (notional < threshold) continue;
      prints.push(Object.freeze({ instrumentId: id, symbol: ticker.symbol, sourceTradeId: a.id, ts: a.ts, receivedAt,
        price: a.price, qty: a.qty, notional, side: a.buyerIsMaker ? 'SELL' : 'BUY', threshold }));
      found++;
    }
    if (cursor >= 0) lastId.set(id, cursor);
  }
  prints.sort((a, b) => a.ts - b.ts);
  const cutoff = Date.now() - PRINT_TTL_MS;
  while (prints.length && prints[0].ts <= cutoff) prints.shift();
  if (found) bus.publish('whale', { found });
  return found;
}

function visibleAt(print: LargePrint, asOf: number, windowMs: number): boolean {
  return print.receivedAt <= asOf && print.ts > asOf - Math.min(windowMs, PRINT_TTL_MS);
}

export const recentPrints = (limit = 200, nowTs = Date.now()) => prints
  .filter((print) => visibleAt(print, nowTs, PRINT_TTL_MS)).slice(-limit).reverse();

export function printContext(id: string, windowMs = 3600_000, nowTs = Date.now()) {
  let buyNotional = 0, sellNotional = 0, count = 0;
  for (const print of prints) {
    if (print.instrumentId !== id || !visibleAt(print, nowTs, windowMs)) continue;
    if (print.side === 'BUY') buyNotional += print.notional;
    else sellNotional += print.notional;
    count++;
  }
  if (!Number.isFinite(buyNotional + sellNotional)) return { buyNotional: 0, sellNotional: 0, count: 0 };
  return { buyNotional, sellNotional, count };
}
