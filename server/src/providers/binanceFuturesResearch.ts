import { fetchProvider, registerProvider, setRateLimit } from './http.js';
import { validateCandles } from '../chart/analysis.js';
import { INTERVAL_MS, type Candle, type Interval } from '../market/types.js';

/** Public USD-M perpetual market observations. */
const BASE = 'https://fapi.binance.com/fapi/v1';
export const FUTURES_RESEARCH_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const;
export type FuturesResearchSymbol = typeof FUTURES_RESEARCH_SYMBOLS[number];
export const futuresResearchInstrumentId = (symbol: FuturesResearchSymbol) => `futures:binance-usdm:${symbol}` as const;
export const futuresResearchSymbol = (instrumentId: string) =>
  FUTURES_RESEARCH_SYMBOLS.find(symbol => futuresResearchInstrumentId(symbol) === instrumentId);
type Frame = '15m' | '1h' | '4h';
export const FUTURES_CONTEXT_MAX_AGE_MS = 5 * 60_000;
const PREMIUM_INDEX_SOURCE = 'binance-usdm-premium-index';
interface FuturesPremiumSourceObservation {
  symbol: FuturesResearchSymbol;
  source: typeof PREMIUM_INDEX_SOURCE;
  /** Venue clock, with a conservative local equivalent for freshness. */
  at: number;
  localAt: number;
  /** Local availability after the response and exchange-clock check. */
  receivedAt: number;
  expiresAt: number;
}
interface FuturesPremiumEvidence {
  markIndex?: FuturesPremiumSourceObservation & {
    formulaId: 'F31'; formulaVersion: '1'; markPrice: number; indexPrice: number; premiumBps: number;
  };
  fundingSchedule?: FuturesPremiumSourceObservation & { nextFundingTime: number };
}
export interface FuturesMarketContext extends FuturesPremiumEvidence {
  funding: { rate: number; markPrice: number; at: number; localAt: number } | null;
  openInterest: { quantity: number; at: number; localAt: number } | null;
}
export interface FuturesResearchSnapshot {
  symbol: FuturesResearchSymbol;
  market: 'CRYPTO_PERPETUAL_FUTURES';
  source: 'binance-usdm-public-klines';
  asOf: number;
  candles: Record<Frame, Candle[]>;
  context?: FuturesMarketContext;
}

registerProvider({
  hosts: ['fapi.binance.com'],
  id: 'binance-usdm-research',
  name: 'Binance USD-M Perpetual (public research only)',
  sourceClass: 'cex',
  markets: ['crypto-futures'],
  license: 'Binance Futures public market data — subject to Binance Terms of Use; no redistribution.',
  realtime: 'NEAR_REALTIME',
  requiresCredentials: false,
  note: 'Public candles, mark price, funding and open interest for research.',
});
setRateLimit('binance-usdm-research', 30);

/** Reject malformed, future, out-of-order and stale data; never repair a provider history silently. */
export function parseFuturesResearchCandles(raw: unknown, interval: Interval, cutoff: number): Candle[] {
  if (!Array.isArray(raw) || raw.length > 90 || !Number.isSafeInteger(cutoff)) throw new Error('INVALID_FUTURES_PAYLOAD');
  const parsed: Candle[] = raw.map((item: unknown) => {
    const row = decodeFuturesKline(item, INTERVAL_MS[interval]);
    if (!row) throw new Error('INVALID_FUTURES_ROW');
    return row;
  });
  if (parsed.some((c, i) => i > 0 && c.t - parsed[i - 1].t !== INTERVAL_MS[interval])) throw new Error('FUTURES_GAP_OR_REPLAY');
  const closed = parsed.filter((c) => c.t + INTERVAL_MS[interval] <= cutoff);
  const issues = validateCandles(closed, interval, cutoff);
  if (issues.length || closed.length < 22) throw new Error('UNUSABLE_FUTURES_CANDLES: ' + (issues.join('|') || 'LESS_THAN_22'));
  return closed;
}

function observation(raw: unknown, symbol: FuturesResearchSymbol, receivedAt: number, exchangeTime: number) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const at = row.time;
  if (row.symbol !== symbol || typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) return null;
  const age = exchangeTime - at;
  if (age < 0 || age > FUTURES_CONTEXT_MAX_AGE_MS) return null;
  return { row, at, localAt: receivedAt - age };
}

const decimal = (value: unknown) =>
  typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) ? Number(value) : NaN;

function decodeFuturesKline(item: unknown, width: number): Candle | null {
  if (!Array.isArray(item) || item.length < 7 || typeof item[0] !== 'number' || typeof item[6] !== 'number') return null;
  const t = item[0], closeTime = item[6];
  const [o, h, l, c, v] = item.slice(1, 6).map(decimal);
  if (!Number.isSafeInteger(t) || !Number.isSafeInteger(closeTime) || closeTime !== t + width - 1 ||
      ![o, h, l, c, v].every(Number.isFinite)) return null;
  return { t, o, h, l, c, v, closeTime };
}

/** An independent observation of the exact settlement bar on the same symbol and venue. */
export async function closedFuturesKlineAt(symbol: FuturesResearchSymbol, interval: Interval, targetAt: number): Promise<Candle | null> {
  const width = INTERVAL_MS[interval];
  if (!FUTURES_RESEARCH_SYMBOLS.includes(symbol) || !Number.isSafeInteger(width) || !Number.isSafeInteger(targetAt) ||
      targetAt < width || targetAt % width !== 0 || targetAt > Date.now() - 2000) return null;
  const start = targetAt - width;
  const raw: unknown = await fetchProvider('binance-usdm-research',
    `${BASE}/klines?symbol=${symbol}&interval=${interval}&startTime=${start}&endTime=${targetAt - 1}&limit=1`,
    { timeoutMs: 5000, maxJsonBytes: 16_384, rejectRedirects: true });
  if (!Array.isArray(raw) || raw.length !== 1) return null;
  const bar = decodeFuturesKline(raw[0], width);
  return bar?.t === start && !validateCandles([bar], interval, targetAt).length ? bar : null;
}

export const MAX_KLINE_PATH_BARS = 8;

/**
 * Independent observation of every closed bar from startAt (an open time) to endAt (an exclusive close time), as
 * one contiguous path for settling a multi-bar research forecast. Null unless the venue returns exactly that path.
 */
export async function closedFuturesKlinePath(symbol: FuturesResearchSymbol, interval: Interval, startAt: number, endAt: number): Promise<Candle[] | null> {
  const width = INTERVAL_MS[interval];
  if (!FUTURES_RESEARCH_SYMBOLS.includes(symbol) || !Number.isSafeInteger(width) || !Number.isSafeInteger(startAt) ||
      !Number.isSafeInteger(endAt) || startAt % width !== 0 || endAt % width !== 0 || endAt <= startAt ||
      endAt > Date.now() - 2000) return null;
  const bars = (endAt - startAt) / width;
  if (bars > MAX_KLINE_PATH_BARS) return null;
  const raw: unknown = await fetchProvider('binance-usdm-research',
    `${BASE}/klines?symbol=${symbol}&interval=${interval}&startTime=${startAt}&endTime=${endAt - 1}&limit=${bars}`,
    { timeoutMs: 5000, maxJsonBytes: 16_384 * MAX_KLINE_PATH_BARS, rejectRedirects: true });
  if (!Array.isArray(raw) || raw.length !== bars) return null;
  const path = raw.map((item) => decodeFuturesKline(item, width));
  if (path.some((bar, i) => !bar || bar.t !== startAt + i * width)) return null;
  return validateCandles(path as Candle[], interval, endAt).length ? null : path as Candle[];
}

export function parseFuturesMarketContext(symbol: FuturesResearchSymbol, premium: unknown, interest: unknown,
  receivedAt: number, serverTime?: unknown, premiumEventCeiling?: unknown): FuturesMarketContext {
  if (!FUTURES_RESEARCH_SYMBOLS.includes(symbol) || !Number.isSafeInteger(receivedAt) || receivedAt <= 0 ||
      (serverTime !== undefined && (typeof serverTime !== 'number' || !Number.isSafeInteger(serverTime) ||
        serverTime <= 0 || Math.abs(serverTime - receivedAt) > 30_000))) return { funding: null, openInterest: null };
  // The omitted clock is retained for deterministic local/replay callers. Actual
  // provider failures pass an explicit invalid clock and cannot refresh evidence.
  const exchangeTime = typeof serverTime === 'number' ? serverTime : receivedAt;
  const mark = observation(premium, symbol, receivedAt, exchangeTime);
  const oi = observation(interest, symbol, receivedAt, exchangeTime);
  const markPrice = decimal(mark?.row.markPrice), rate = decimal(mark?.row.lastFundingRate);
  const quantity = decimal(oi?.row.openInterest);
  const context: FuturesMarketContext = {
    funding: mark && Number.isFinite(markPrice) && markPrice > 0 && Number.isFinite(rate)
      ? { rate, markPrice, at: mark.at, localAt: mark.localAt } : null,
    openInterest: oi && Number.isFinite(quantity) && quantity >= 0 ? { quantity, at: oi.at, localAt: oi.localAt } : null,
  };
  const eventCeiling = premiumEventCeiling === undefined ? exchangeTime : premiumEventCeiling;
  if (!mark || mark.localAt <= 0 || typeof eventCeiling !== 'number' || !Number.isSafeInteger(eventCeiling) ||
      eventCeiling <= 0 || eventCeiling > exchangeTime || mark.at > eventCeiling) return context;
  const expiresAt = mark.localAt + FUTURES_CONTEXT_MAX_AGE_MS;
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= receivedAt) return context;
  const source = { symbol, source: PREMIUM_INDEX_SOURCE, at: mark.at, localAt: mark.localAt, receivedAt, expiresAt } as const;
  const indexPrice = decimal(mark.row.indexPrice);
  if (Number.isFinite(markPrice) && markPrice > 0 && Number.isFinite(indexPrice) && indexPrice > 0) {
    const premiumBps = (markPrice - indexPrice) / indexPrice * 10_000;
    if (Number.isFinite(premiumBps)) context.markIndex = { ...source, formulaId: 'F31', formulaVersion: '1', markPrice, indexPrice, premiumBps };
  }
  const nextFundingTime = mark.row.nextFundingTime;
  if (typeof nextFundingTime === 'number' && Number.isSafeInteger(nextFundingTime) &&
      Number.isFinite(new Date(nextFundingTime).getTime()) && nextFundingTime > exchangeTime) {
    // The projected local deadline uses the same conservative exchange-clock estimate as the observation.
    const scheduleLifetime = Math.min(nextFundingTime - exchangeTime, expiresAt - receivedAt);
    context.fundingSchedule = { ...source, nextFundingTime, expiresAt: receivedAt + scheduleLifetime };
  }
  return context;
}

/** Availability depends on receipt and a source-specific expiry, independently of the broader candle snapshot. */
export function currentFuturesPremiumEvidence(evidence: FuturesPremiumEvidence, symbol: FuturesResearchSymbol, asOf: number): FuturesPremiumEvidence {
  if (!Number.isSafeInteger(asOf)) return {};
  const isCurrent = (item: FuturesPremiumSourceObservation | undefined) =>
    item?.symbol === symbol && item.source === PREMIUM_INDEX_SOURCE && item.receivedAt <= asOf && asOf < item.expiresAt;
  return {
    ...(isCurrent(evidence.markIndex) ? { markIndex: evidence.markIndex } : {}),
    ...(isCurrent(evidence.fundingSchedule) ? { fundingSchedule: evidence.fundingSchedule } : {}),
  };
}

async function fetchMarketContext(symbol: FuturesResearchSymbol): Promise<FuturesMarketContext> {
  const [premium, interest] = await Promise.allSettled(['premiumIndex', 'openInterest'].map((path) =>
    fetchProvider('binance-usdm-research', `${BASE}/${path}?symbol=${symbol}`,
      { timeoutMs: 8000, maxJsonBytes: 16_384, rejectRedirects: true })));
  const clockStartedAt = Date.now();
  const monotonicStart = performance.now();
  const clock = await fetchProvider('binance-usdm-research', `${BASE}/time`,
    { timeoutMs: 2500, maxJsonBytes: 4096, rejectRedirects: true }).catch(() => null);
  const receivedAt = Date.now();
  const elapsed = Math.ceil(performance.now() - monotonicStart);
  const wallElapsed = receivedAt - clockStartedAt;
  // Use the full clock request latency to bound age, and the raw later venue
  // clock to establish the premium response's ordering. Reject clock jumps.
  const serverTime = clock?.serverTime;
  const upperClock = typeof serverTime === 'number' && Number.isSafeInteger(serverTime) && serverTime > 0 &&
      elapsed >= 0 && elapsed <= 2500 && wallElapsed >= 0 && Math.abs(wallElapsed - elapsed) <= 100 &&
      Math.abs(serverTime - receivedAt) <= 30_000 ? serverTime + elapsed : null;
  return parseFuturesMarketContext(symbol, premium.status === 'fulfilled' ? premium.value : null,
    interest.status === 'fulfilled' ? interest.value : null, receivedAt, upperClock, serverTime);
}

/** A single candle cutoff avoids mixing forming bars. Current context carries its own source timestamps. */
export async function fetchFuturesResearchSnapshot(symbol: FuturesResearchSymbol, cutoff = Date.now() - 2000): Promise<FuturesResearchSnapshot> {
  if (!FUTURES_RESEARCH_SYMBOLS.includes(symbol) || !Number.isSafeInteger(cutoff) || cutoff <= 0 || cutoff > Date.now())
    throw new Error('UNSUPPORTED_FUTURES_RESEARCH_REQUEST');
  const timeframes = ['15m', '1h', '4h'] as const;
  const bars = Promise.all(timeframes.map(async (interval) => {
    const raw: unknown = await fetchProvider('binance-usdm-research',
      BASE + '/klines?symbol=' + symbol + '&interval=' + interval + '&endTime=' + (cutoff - 1) + '&limit=80',
      { timeoutMs: 8000, maxJsonBytes: 128_000, rejectRedirects: true });
    return parseFuturesResearchCandles(raw, interval, cutoff);
  }));
  // A historical candle request can never attach today's funding or open interest.
  const [results, context] = await Promise.all([bars,
    Date.now() - cutoff <= 30_000 ? fetchMarketContext(symbol) : undefined,
  ]);
  return { symbol, market: 'CRYPTO_PERPETUAL_FUTURES', source: 'binance-usdm-public-klines',
    asOf: cutoff, candles: { '15m': results[0], '1h': results[1], '4h': results[2] }, context };
}
