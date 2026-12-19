import { checkOwnerSession, type OwnerSessionCheck } from '../security/privyWalletPreview.js';
import { klines } from '../providers/binance.js';
import { latestTokenPairs, search, type DexPair } from '../providers/dexscreener.js';
import { validCandleValues, type Candle } from '../market/types.js';

/**
 * Read-only public market data for the owner dashboard while the trading runtime is locked (ADR-INFRA-001).
 * Owner session required (same check as the research read). It never loads config or storage and has no order,
 * wallet or execution path. Upstream data is untrusted: values are validated and bounded, failures are generic.
 */
export const MARKET_INTERVALS = ['15m', '1h', '4h', '1d'] as const;
export type MarketInterval = typeof MARKET_INTERVALS[number];
const INTERVAL_MS: Record<MarketInterval, number> = { '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 };
export const MARKET_CACHE_TTL_MS = 20_000;
export const MARKET_CACHE_MAX = 64;
export const MARKET_UPSTREAM_TIMEOUT_MS = 12_000;
export const MARKET_DEX_MAX_PAIRS = 60;
const SYMBOL = /^[A-Z0-9]{2,20}$/;
const QUERY = /^[A-Za-z0-9 ._:$-]{1,64}$/;
const PUMP_DEX_IDS = new Set(['pumpfun', 'pumpswap']);
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex' } as const;

const reply = (body: object, status: number, headers?: Record<string, string>) =>
  Response.json(body, { status, headers: { ...HEADERS, ...headers } });

type Env = Record<string, string | undefined>;
export interface MarketDependencies {
  env?: Env;
  now?: () => number;
  checkOwner?: (request: Request) => Promise<OwnerSessionCheck>;
  fetchCandles?: (symbol: string, interval: MarketInterval, limit: number) => Promise<Candle[]>;
  fetchDex?: (query: string | null) => Promise<DexPair[]>;
}

const cache = new Map<string, { at: number; body: object }>();
export const clearMarketCache = () => cache.clear();
const MAX_CANDLES = 500;
const lastCandles = (body: object, limit: number) => {
  const full = body as { candles: unknown[] };
  return { ...full, candles: full.candles.slice(-limit) };
};

function cached(key: string, now: number): object | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (now - hit.at > MARKET_CACHE_TTL_MS || hit.at > now) { cache.delete(key); return null; }
  return hit.body;
}
function remember(key: string, now: number, body: object) {
  cache.delete(key);
  while (cache.size >= MARKET_CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, { at: now, body });
}

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), MARKET_UPSTREAM_TIMEOUT_MS); });
  try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer); }
}

/** Shared gate: method, environment and owner session. Returns a refusal Response, or null when allowed. */
async function gate(request: Request, deps: MarketDependencies): Promise<Response | null> {
  const { env = process.env, checkOwner = checkOwnerSession } = deps;
  if (request.method !== 'GET') return reply({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
  if (env.VERCEL_ENV !== 'production') return reply({ error: 'market_data_unavailable' }, 503);
  // Authorization is decided per request and is never cached.
  const owner = await checkOwner(request);
  if (owner === 'rate_limited') return reply({ error: 'rate_limited' }, 429, { 'retry-after': '2' });
  if (owner === 'unavailable') return reply({ error: 'market_data_unavailable' }, 503, { 'retry-after': '5' });
  if (owner !== 'authenticated') return reply({ error: 'owner_session_required' }, 401);
  return null;
}

const defaultCandles = (symbol: string, interval: MarketInterval, limit: number) => klines(symbol, interval, limit);
const defaultDex = (query: string | null) => query ? search(query) : latestTokenPairs(30);

export async function handleMarketCandles(request: Request, deps: MarketDependencies = {}): Promise<Response> {
  const { now = Date.now, fetchCandles = defaultCandles } = deps;
  const refused = await gate(request, deps);
  if (refused) return refused;
  const params = new URL(request.url).searchParams;
  const symbol = params.get('symbol') ?? '';
  const interval = params.get('interval') ?? '1h';
  const limitText = params.get('limit') ?? '300';
  const limit = /^\d{1,3}$/.test(limitText) ? Number(limitText) : 0;
  if (!SYMBOL.test(symbol)) return reply({ error: 'invalid_symbol' }, 400);
  if (!(MARKET_INTERVALS as readonly string[]).includes(interval)) return reply({ error: 'invalid_interval' }, 400);
  if (limit < 1 || limit > 500) return reply({ error: 'invalid_limit' }, 400);
  const at = now();
  // One cache entry per chart: always fetch the maximum and return the last `limit` candles, so varying `limit`
  // cannot multiply upstream calls.
  const key = `c:${symbol}:${interval}`;
  const hit = cached(key, at);
  if (hit) return reply(lastCandles(hit, limit), 200);
  try {
    const rows = await withTimeout(fetchCandles(symbol, interval as MarketInterval, MAX_CANDLES));
    // Fail closed: one malformed or out-of-order row invalidates the batch rather than drawing a guessed chart.
    let previous = -1;
    for (const row of rows) {
      if (!validCandleValues(row) || row.t <= previous) throw new Error('invalid_candles');
      previous = row.t;
    }
    if (!rows.length) throw new Error('empty_candles');
    const span = INTERVAL_MS[interval as MarketInterval];
    const candles = rows.map((row, index) => ({
      t: row.t, o: row.o, h: row.h, l: row.l, c: row.c, v: row.v,
      ...(index === rows.length - 1 && row.t + span > at ? { forming: true } : {}),
    }));
    const body = { schemaVersion: 'mia.market-candles.v1', source: 'binance-spot-public', symbol, interval, asOf: at, readOnly: true, candles };
    remember(key, at, body);
    return reply(lastCandles(body, limit), 200);
  } catch {
    return reply({ error: 'market_data_unavailable' }, 502);
  }
}

const dexRow = (pair: DexPair) => ({
  chainId: pair.chainId, dexId: pair.dexId, pump: PUMP_DEX_IDS.has(pair.dexId.toLowerCase()), pairAddress: pair.pairAddress, url: pair.url,
  baseSymbol: pair.baseSymbol, baseName: pair.baseName, quoteSymbol: pair.quoteSymbol,
  priceUsd: pair.priceUsd, liquidityUsd: pair.liquidityUsd, volume24h: pair.volume24h, change1h: pair.change1h, change24h: pair.change24h,
  buys24h: pair.buys24h, sells24h: pair.sells24h, pairCreatedAt: pair.pairCreatedAt,
});

export async function handleMarketDex(request: Request, deps: MarketDependencies = {}): Promise<Response> {
  const { now = Date.now, fetchDex = defaultDex } = deps;
  const refused = await gate(request, deps);
  if (refused) return refused;
  const raw = new URL(request.url).searchParams.get('q');
  const query = raw === null || raw === '' ? null : raw;
  if (query !== null && !QUERY.test(query)) return reply({ error: 'invalid_query' }, 400);
  const at = now();
  const key = `d:${query?.toLowerCase() ?? ''}`;
  const hit = cached(key, at);
  if (hit) return reply(hit, 200);
  try {
    const pairs = await withTimeout(fetchDex(query));
    // Solana focus (includes pump.fun and PumpSwap); most active first.
    const rows = pairs.filter(pair => pair.chainId === 'solana')
      .sort((a, b) => (b.volume24h ?? -1) - (a.volume24h ?? -1))
      .slice(0, MARKET_DEX_MAX_PAIRS).map(dexRow);
    const body = { schemaVersion: 'mia.market-dex.v1', source: 'dexscreener-public', asOf: at, readOnly: true, query, pairs: rows };
    remember(key, at, body);
    return reply(body, 200);
  } catch {
    return reply({ error: 'market_data_unavailable' }, 502);
  }
}
