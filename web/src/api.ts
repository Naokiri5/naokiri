import { useCallback, useEffect, useRef, useState } from 'react';
import { createEventCoalescer, type EventCoalescer } from './runtime/photon/eventCoalescer';

/** Auth mode is fetched from MIA's existing server-owned session endpoint. */
export const authInfo: { mode: 'privy' | 'passphrase' } = { mode: 'privy' };

export class ApiError extends Error {
  constructor(public status: number, msg: string, public retryAfterSeconds?: number, public code?: string) { super(msg); }
}
/** Shared JSON boundary. A deployment proxy/SPA can return HTTP 200 with HTML or no body; that is not a successful API response. */
async function readJsonResponse<T>(res: Response, signal?: AbortSignal): Promise<T> {
  let data: unknown;
  let parsed = false;
  try { data = await res.json(); parsed = true; } catch { /* preserve the real HTTP status on error responses */ }
  signal?.throwIfAborted(); // cancel even if abort interrupted the response body after headers
  if (res.status === 401) window.dispatchEvent(new Event('mia:unauthorized'));
  if (!res.ok) {
    const retryAfter = res.headers.get('retry-after');
    const retryAfterSeconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined;
    const message = data !== null && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
      ? data.error : `HTTP ${res.status}`;
    const code = data !== null && typeof data === 'object' && 'code' in data && typeof data.code === 'string' ? data.code : undefined;
    throw new ApiError(res.status, message, retryAfterSeconds, code);
  }
  // 502 is a client-side classification of the unusable upstream representation, not a reported HTTP status.
  if (!parsed) throw new ApiError(502, 'MIA API returned an invalid JSON response. Check the deployment and try again.');
  return data as T;
}
export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; signal?: AbortSignal; cache?: RequestCache } = {}): Promise<T> {
  const res = await fetch(path, { method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', 'x-mia-csrf': '1' }, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined, credentials: 'same-origin', signal: opts.signal, cache: opts.cache });
  return readJsonResponse<T>(res, opts.signal);
}
/** Raw file upload (Academy documents). Same auth/CSRF/error contract as `api`; bytes are sent unmodified. */
export async function uploadFile<T = any>(path: string, file: File): Promise<T> {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-mia-csrf': '1', 'x-filename': encodeURIComponent(file.name) }, body: file, credentials: 'same-origin' });
  return readJsonResponse<T>(res);
}

/** Live event stream (SSE). Components subscribe to topics to trigger refetches. */
type Handler = (topic: string, payload: any) => void;
const handlers = new Set<Handler>(); let es: EventSource | null = null;
export const streamState = { connected: false, lastEventAt: 0 };
const TOPICS = ['ticker', 'candle', 'scan', 'consensus', 'decision', 'order', 'position', 'risk', 'alert', 'news', 'whale', 'bot', 'health', 'mode', 'notification', 'knowledge', 'cognitive'];
export function connectStream() {
  if (es) return; es = new EventSource('/api/stream');
  es.onopen = () => { streamState.connected = true; };
  es.onerror = () => { streamState.connected = false; };
  for (const t of TOPICS) es.addEventListener(t, (ev) => { streamState.lastEventAt = Date.now(); let p: any = null; try { p = JSON.parse((ev as MessageEvent).data); } catch { /* */ } handlers.forEach((h) => h(t, p)); });
  // The browser resends the last event id on reconnect and the server replays what was missed. When it cannot
  // (server restarted or the gap is too old) it sends `resync`: every live view refetches its authoritative state.
  es.addEventListener('resync', () => { streamState.lastEventAt = Date.now(); for (const t of TOPICS) handlers.forEach((h) => h(t, null)); });
}
export function disconnectStream() { es?.close(); es = null; streamState.connected = false; }
export function useStream(fn: Handler, enabled = true) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled) return;
    const handler: Handler = (topic, payload) => ref.current(topic, payload);
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  }, [enabled]);
}

/** A serial poll must recover from a stalled request rather than suppress all future refreshes. */
const SERIAL_API_TIMEOUT_MS = 15_000;

interface PendingRefresh {
  done: Promise<void>;
  explicit: boolean;
  stream: EventCoalescer | null;
}

/** Fetch + auto-refresh on listed stream topics (bounded coalescing) and optional interval. */
export function useApi<T = any>(path: string | null, opts: { topics?: string[]; every?: number; isolatePath?: boolean; nonOverlapping?: boolean } = {}) {
  const [data, setData] = useState<T | null>(null); const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(false);
  const [dataPath, setDataPath] = useState<string | null>(null); const [errorPath, setErrorPath] = useState<string | null>(null);
  /** Monotonic (performance.now()) time the newest successful request was SENT; conservative for freshness checks. */
  const [requestedAt, setRequestedAt] = useState<number | null>(null);
  const coalescer = useRef<EventCoalescer | null>(null); const seq = useRef(0); const scope = useRef(0);
  const effectPath = useRef<{ path: string | null } | null>(null);
  const controllers = useRef(new Map<AbortController, number | null>());
  const active = useRef<{ path: string; done: Promise<void>; followup?: PendingRefresh } | null>(null);
  const listenForRefresh = !!path && !!opts.topics?.length;
  const load = useCallback((trigger: 'auto' | 'stream' | 'manual'): Promise<void> => {
    // A retained mutation callback must not restart a request after unmount or scope change.
    if (!effectPath.current || effectPath.current.path !== path) return Promise.resolve();
    if (!path) { setLoading(false); return Promise.resolve(); }
    const current = active.current;
    if (opts.nonOverlapping && current?.path === path) {
      if (trigger === 'auto') return current.done;
      // Invalidation or an explicit refresh needs a read started after the
      // event. Share one trailing read while this request is in flight.
      if (!current.followup) {
        const source = scope.current;
        const followup: PendingRefresh = {
          explicit: false,
          stream: null,
          done: current.done.then(() => {
            if (scope.current === source &&
                (followup.explicit || (followup.stream && followup.stream === coalescer.current))) return load('auto');
          }),
        };
        current.followup = followup;
      }
      if (trigger === 'manual') current.followup.explicit = true;
      else current.followup.stream = coalescer.current;
      return current.followup.done;
    }
    // A fresh request covers preceding stream events. Explicit refresh and
    // polling retain their normal behavior on non-serial routes.
    coalescer.current?.cancel();
    const controller = new AbortController();
    setLoading(true);
    const n = ++seq.current; const sent = performance.now();
    let timedOut = false;
    const timeout = opts.nonOverlapping ? window.setTimeout(() => { timedOut = true; controller.abort(); }, SERIAL_API_TIMEOUT_MS) : null;
    controllers.current.set(controller, timeout);
    const done = (async () => {
      try {
        const d = await api<T>(path, { signal: controller.signal });
        if (n !== seq.current || controller.signal.aborted) return;
        setData(d); setDataPath(path); setError(null); setRequestedAt(sent);
      } catch (e: any) {
        if (n === seq.current && (timedOut || !controller.signal.aborted)) {
          setErrorPath(path); setError(timedOut ? 'Request timed out' : e.message);
        }
      } finally {
        if (timeout !== null) window.clearTimeout(timeout);
        controllers.current.delete(controller);
        if (n === seq.current) { active.current = null; setLoading(false); }
      }
    })();
    active.current = { path, done };
    return done;
  }, [path, opts.nonOverlapping]);
  const reload = useCallback(() => load('manual'), [load]);
  useEffect(() => {
    effectPath.current = { path };
    void load('auto');
    const interval = opts.every && path ? window.setInterval(() => void load('auto'), opts.every) : null;
    return () => {
      effectPath.current = null; seq.current++; scope.current++;
      for (const [controller, timeout] of controllers.current) {
        if (timeout !== null) window.clearTimeout(timeout);
        controller.abort();
      }
      controllers.current.clear(); active.current = null;
      if (interval !== null) window.clearInterval(interval);
    };
  }, [load, opts.every, path]);
  useEffect(() => {
    if (!listenForRefresh) return;
    const refresh = createEventCoalescer(() => void load('stream'));
    coalescer.current = refresh;
    return () => {
      refresh.cancel();
      coalescer.current = null;
    };
  }, [listenForRefresh, load]);
  useStream((topic) => {
    if (effectPath.current?.path === path && opts.topics?.includes(topic)) coalescer.current?.signal();
  }, listenForRefresh);
  return {
    data: opts.isolatePath && dataPath !== path ? null : data,
    error: opts.isolatePath && errorPath !== path ? null : error,
    loading,
    requestedAt: opts.isolatePath && dataPath !== path ? null : requestedAt,
    reload,
    setData,
  };
}

/** Public, read-only market data served by owner-session Vercel functions while the trading runtime is locked. */
export const PUBLIC_MARKET_LABEL = 'Public market data · read only';
export type PublicDexPair = {
  chainId: string; dexId: string; pump: boolean; pairAddress: string; url: string; baseSymbol: string; baseName: string; quoteSymbol: string;
  priceUsd: number | null; liquidityUsd: number | null; volume24h: number | null; change1h: number | null; change24h: number | null;
  buys24h: number | null; sells24h: number | null; pairCreatedAt: number | null;
};
export type PublicDexResponse = { asOf: number; pairs: PublicDexPair[] };
export type PublicCandlesResponse = { asOf: number; candles: unknown };
export const publicCandlesPath = (symbol: string, interval: string, limit = 300) =>
  `/api/market/candles?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
export const publicDexPath = (query?: string) => `/api/market/dex${query ? `?q=${encodeURIComponent(query)}` : ''}`;
/**
 * Whether an API error is the deployment's runtime lock (web/api/runtime-gate.mjs, 503 runtime_not_certified). Only then
 * is the read-only public market feed used; a local or certified server answers its own errors.
 */
export const isRuntimeLocked = (error: string | null | undefined) => !!error && /has not been certified here/.test(error);
/** Fallback source: only requested while the trading API is behind the runtime lock. */
export const usePublicCandles = (symbol: string, interval: string, enabled: boolean) =>
  useApi<PublicCandlesResponse>(enabled ? publicCandlesPath(symbol, interval) : null, { every: 30_000, isolatePath: true });
export const usePublicDex = (enabled: boolean) => useApi<PublicDexResponse>(enabled ? publicDexPath() : null, { every: 60_000 });

// Cache formatters only. Market values and owner data never enter this cache.
const fixedFormats = new Map<number, Intl.NumberFormat>();
let priceFormat: Intl.NumberFormat | undefined;
globalThis.addEventListener?.('languagechange', () => {
  fixedFormats.clear();
  priceFormat = undefined;
});

function fixed(value: number, digits: number) {
  let format = fixedFormats.get(digits);
  if (!format) {
    format = new Intl.NumberFormat(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
    if (Number.isInteger(digits) && digits >= 0 && digits <= 8) fixedFormats.set(digits, format);
  }
  return format.format(value);
}

export const fmt = {
  usd: (x: number | null | undefined, dp = 2) => (x == null || !Number.isFinite(x) ? '—' : `${x < 0 ? '-' : ''}$${fixed(Math.abs(x), dp)}`),
  num: (x: number | null | undefined, dp = 2) => (x == null || !Number.isFinite(x) ? '—' : fixed(x, dp)),
  px: (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '—' : x >= 1000 ? (priceFormat ??= new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })).format(x) : x >= 1 ? x.toFixed(4) : x.toPrecision(4)),
  pct: (x: number | null | undefined, dp = 2) => (x == null || !Number.isFinite(x) ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(dp)}%`),
  big: (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '—' : x >= 1e9 ? `${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `${(x / 1e3).toFixed(1)}K` : x.toFixed(0)),
  ago: (t: number | string | null | undefined) => { if (!t) return '—'; const ms = Date.now() - (typeof t === 'string' ? Date.parse(t) : t); const s = Math.round(ms / 1000); return s < 0 ? 'in future' : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; },
  time: (t: number | string | null | undefined) => (t ? new Date(t).toLocaleString() : '—'),
};
