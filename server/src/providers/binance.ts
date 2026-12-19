import { fetchProvider, ProviderError, registerProvider, setRateLimit } from './http.js';
import { INTERVAL_MS, validCandleValues, type Candle, type Interval } from '../market/types.js';

/** Binance public market-data mirror (data-api.binance.vision). Read-only, no key. */
const BASE = 'https://data-api.binance.vision/api/v3';
registerProvider({
  hosts: ['data-api.binance.vision'],
  id: 'binance', name: 'Binance Spot (public market-data mirror)', sourceClass: 'cex', markets: ['crypto'],
  license: 'Binance public market data API — subject to Binance Terms of Use; no redistribution.',
  realtime: 'NEAR_REALTIME', requiresCredentials: false,
});
setRateLimit('binance', 600); // well below the documented 6000 weight/min

export interface Ticker24 { symbol: string; lastPrice: number; priceChangePercent: number; quoteVolume: number; volume: number; highPrice: number; lowPrice: number; openPrice: number; count: number; closeTime: number; bidPrice: number; askPrice: number }
export interface SymbolRules { symbol: string; base: string; quote: string; status: string; tickSize: number; stepSize: number; minQty: number; minNotional: number; maxQty?: number }
/** Filter value as a number: undefined when absent, NaN when present but malformed (which fails closed downstream). */
const filterNum = (v: unknown): number | undefined => v === undefined || v === null ? undefined : typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'number' ? v : Number.NaN;
/**
 * Entry quantity rules for a paper MARKET order: LOT_SIZE combined with MARKET_LOT_SIZE (the stricter of each limit).
 * A missing LOT_SIZE step yields NaN so the risk gate refuses the instrument instead of skipping lot rounding.
 * NOTIONAL.maxNotional is not modeled; paper fills are capped by the risk gate's own notional limit.
 */
export function quantityRules(filters: Array<Record<string, unknown>>) {
  const f = (t: string) => filters.find((x) => x.filterType === t) ?? {};
  const lot = f('LOT_SIZE'), mkt = f('MARKET_LOT_SIZE');
  const lotStep = filterNum(lot.stepSize) ?? Number.NaN, mktStep = filterNum(mkt.stepSize);
  const stepSize = mktStep !== undefined && mktStep !== 0 ? Math.max(lotStep, mktStep) : lotStep;
  const minQty = Math.max(filterNum(lot.minQty) ?? 0, filterNum(mkt.minQty) ?? 0);
  // 0 means "no maximum" on Binance; any other non-positive or malformed value fails closed.
  const maxes = [filterNum(lot.maxQty), filterNum(mkt.maxQty)].filter((v): v is number => v !== undefined && v !== 0);
  const maxQty = maxes.length ? Math.min(...maxes) : undefined;
  return { stepSize, minQty, ...(maxQty === undefined ? {} : { maxQty }) };
}

// Binance's decimal wire fields can be numbers or decimal strings. In particular, null, false and ''
// are missing/malformed, NOT zero volume or zero change. Keep malformed values as NaN for ingress rejection.
const tickerDecimal = /^[+-]?\d+(?:\.\d+)?$/;
const tickerInteger = /^\d+$/;
function tickerNumber(value: unknown, integer = false): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' &&
    (integer ? tickerInteger : tickerDecimal).test(value) ? Number(value) : NaN;
  return Number.isFinite(parsed) && (!integer || Number.isSafeInteger(parsed)) ? parsed : NaN;
}

export async function tickers24h(): Promise<Ticker24[]> {
  const raw: unknown = await fetchProvider('binance', `${BASE}/ticker/24hr`, { timeoutMs: 15_000 });
  if (!Array.isArray(raw)) throw new ProviderError('binance', 'invalid ticker response envelope');
  return raw.map((value: unknown) => {
    const t: Record<string, unknown> = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    return {
      symbol: typeof t.symbol === 'string' ? t.symbol : '',
      lastPrice: tickerNumber(t.lastPrice), priceChangePercent: tickerNumber(t.priceChangePercent), quoteVolume: tickerNumber(t.quoteVolume),
      volume: tickerNumber(t.volume), highPrice: tickerNumber(t.highPrice), lowPrice: tickerNumber(t.lowPrice), openPrice: tickerNumber(t.openPrice),
      count: tickerNumber(t.count, true), closeTime: tickerNumber(t.closeTime, true), bidPrice: tickerNumber(t.bidPrice), askPrice: tickerNumber(t.askPrice),
    };
  });
}
export async function exchangeInfo(): Promise<SymbolRules[]> {
  const raw = await fetchProvider('binance', `${BASE}/exchangeInfo?permissions=SPOT`, { timeoutMs: 20_000 });
  return raw.symbols.map((s: any) => {
    const f = (t: string) => s.filters.find((x: any) => x.filterType === t) ?? {};
    return {
      symbol: s.symbol, base: s.baseAsset, quote: s.quoteAsset, status: s.status,
      tickSize: +(f('PRICE_FILTER').tickSize ?? 0), ...quantityRules(s.filters),
      minNotional: +(f('NOTIONAL').minNotional ?? f('MIN_NOTIONAL').minNotional ?? 0),
    };
  });
}
const UNSIGNED_DECIMAL = /^\d+(?:\.\d+)?$/;

function binanceDecimal(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value !== 'string' || !UNSIGNED_DECIMAL.test(value)) return NaN;
  const parsed = Number(value);
  // Only an observed decimal zero may decode as zero, even for out-of-range values.
  return Number.isFinite(parsed) && (parsed !== 0 || !/[1-9]/.test(value)) ? parsed : NaN;
}

function decodeKline(row: readonly unknown[]): Candle {
  const [t, o, h, l, c, v, closeTime] = row;
  return { t: typeof t === 'number' && Number.isSafeInteger(t) ? t : NaN,
    o: binanceDecimal(o), h: binanceDecimal(h), l: binanceDecimal(l), c: binanceDecimal(c), v: binanceDecimal(v),
    closeTime: typeof closeTime === 'number' && Number.isSafeInteger(closeTime) ? closeTime : NaN };
}

export async function klines(symbol: string, interval: string, limit = 300, endTime?: number): Promise<Candle[]> {
  const end = endTime === undefined ? '' : `&endTime=${endTime}`;
  const raw: unknown = await fetchProvider('binance',
    `${BASE}/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}${end}`,
    // A kline row is ~200 bytes; bound the body so a misbehaving upstream cannot exhaust memory.
    { maxJsonBytes: 1_024 + Math.max(1, limit) * 512, rejectRedirects: true });
  if (!Array.isArray(raw)) {
    if (endTime !== undefined) throw new ProviderError('binance', 'invalid historical kline response envelope');
    return [];
  }
  // Keep invalid rows in place so the fabric invalidates the batch before updating indicators.
  return raw.map((value: unknown) => {
    const row: readonly unknown[] = Array.isArray(value) ? value : [];
    return { ...decodeKline(row), qv: binanceDecimal(row[7]), n: binanceDecimal(row[8]), tbv: binanceDecimal(row[9]) };
  });
}
/** ts is stamped when the request STARTS (age is never understated by latency); lastUpdateId orders snapshots. */
export interface Book { bids: [number, number][]; asks: [number, number][]; ts: number; lastUpdateId?: number }

const MAX_DEPTH_LIMIT = 5_000;
// Room for the snapshot envelope and two decimal strings per level, including JSON syntax.
const DEPTH_ENVELOPE_BYTES = 1_024;
const DEPTH_LEVEL_BYTES = 128;
function parseDepthSide(rows: unknown, limit: number): Book['bids'] {
  if (!Array.isArray(rows) || rows.length > limit) return [];
  const levels: Book['bids'] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 ||
        !row.every((value) => typeof value === 'string' && UNSIGNED_DECIMAL.test(value))) return [];
    const price = Number(row[0]), quantity = Number(row[1]);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(quantity) || quantity <= 0) return [];
    levels.push([price, quantity]);
  }
  return levels;
}

export async function depth(symbol: string, limit = 100): Promise<Book> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DEPTH_LIMIT) {
    throw new ProviderError('binance', 'invalid depth request limit');
  }
  const ts = Date.now();
  const raw: { bids?: unknown; asks?: unknown; lastUpdateId?: unknown } | null =
    await fetchProvider('binance', `${BASE}/depth?symbol=${encodeURIComponent(symbol)}&limit=${limit}`, {
      maxJsonBytes: DEPTH_ENVELOPE_BYTES + 2 * limit * DEPTH_LEVEL_BYTES,
    });
  const lastUpdateId = raw?.lastUpdateId;
  if (typeof lastUpdateId !== 'number' || !Number.isSafeInteger(lastUpdateId) || lastUpdateId < 0) {
    throw new ProviderError('binance', 'invalid depth snapshot sequence');
  }
  // An empty side makes the entire snapshot non-executable. Keep the snapshot's ordering metadata so a
  // malformed response cannot create an executable partial book or be replaced by an older in-flight response.
  return { bids: parseDepthSide(raw?.bids, limit), asks: parseDepthSide(raw?.asks, limit), ts, lastUpdateId };
}
export interface AggTrade { id: number; price: number; qty: number; ts: number; buyerIsMaker: boolean }
export async function aggTrades(symbol: string, limit = 500): Promise<AggTrade[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
    throw new ProviderError('binance', 'invalid aggregate trade request limit');
  }
  const raw: unknown = await fetchProvider('binance', `${BASE}/aggTrades?symbol=${encodeURIComponent(symbol)}&limit=${limit}`, {
    maxJsonBytes: 1_024 + limit * 256, rejectRedirects: true,
  });
  if (!Array.isArray(raw) || raw.length > limit) {
    throw new ProviderError('binance', 'invalid aggregate trade response envelope');
  }
  const trades = new Map<number, AggTrade | null>();
  for (const row of raw) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue;
    const { a: id, p, q, T: ts, m: buyerIsMaker } = row as Record<string, unknown>;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 ||
        typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0 ||
        typeof buyerIsMaker !== 'boolean' || typeof p !== 'string' || typeof q !== 'string') continue;
    const price = binanceDecimal(p), qty = binanceDecimal(q);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty <= 0) continue;
    const previous = trades.get(id);
    if (previous === undefined) trades.set(id, { id, price, qty, ts, buyerIsMaker });
    else if (previous && (previous.price !== price || previous.qty !== qty || previous.ts !== ts || previous.buyerIsMaker !== buyerIsMaker)) {
      trades.set(id, null);
    }
  }
  return [...trades.values()].filter((trade): trade is AggTrade => trade !== null).sort((a, b) => a.id - b.id);
}

/** Exact historical bar from the same public provider; never substitute a latest quote. */
export async function closedKlineAt(symbol: string, interval: Interval, targetAt: number): Promise<Candle | null> {
  const width = INTERVAL_MS[interval];
  if (!/^[A-Z0-9]{2,30}$/.test(symbol) || !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(targetAt) || targetAt < width || targetAt % width !== 0 ||
      targetAt > Date.now() - 2_000) return null;
  const start = targetAt - width;
  const raw: unknown = await fetchProvider('binance',
    `${BASE}/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&startTime=${start}&endTime=${targetAt-1}&limit=1`,
    { timeoutMs: 5_000 });
  if (!Array.isArray(raw) || raw.length !== 1 || !Array.isArray(raw[0])) return null;
  const row: readonly unknown[] = raw[0];
  if (![1, 2, 3, 4, 5].every(i => typeof row[i] === 'string')) return null;
  const candle = decodeKline(row);
  return candle.t === start && candle.closeTime === targetAt - 1 && validCandleValues(candle) ? candle : null;
}
