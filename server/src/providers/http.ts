import { bus } from '../core/bus.js';
import { record } from '../core/latency.js';
import { runtimeFlags } from '../core/runtimeFlags.js';
import { recordProviderDispatch } from './usage.js';

export type ProviderStatus = 'LIVE' | 'DEGRADED' | 'DOWN' | 'PENDING_CREDENTIALS' | 'DISABLED' | 'IDLE';

export interface ProviderInfo {
  id: string;
  name: string;
  sourceClass: 'cex' | 'dex' | 'aggregator' | 'fx_reference' | 'news' | 'onchain' | 'social' | 'broker' | 'messaging';
  markets: string[];
  license: string;
  realtime: 'REALTIME' | 'NEAR_REALTIME' | 'DELAYED' | 'DAILY_REFERENCE';
  requiresCredentials: boolean;
  status: ProviderStatus;
  lastOkAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  okCount: number;
  errorCount: number;
  lastLatencyMs: number | null;
  note?: string;
  /** Exact HTTPS hostnames this provider may call. A provider without hosts cannot fetch (fail closed). */
  hosts?: readonly string[];
}

const registry = new Map<string, ProviderInfo>();
// Offline fixtures may use registered cached observations, but explicitly disabled adapters may not.
const explicitlyDisabled = new Set<string>();
type Circuit = { generation: number; failures: number; openUntil: number | null; probing: boolean };
const circuits = new Map<string, Circuit>();

export function registerProvider(p: Omit<ProviderInfo, 'status' | 'lastOkAt' | 'lastErrorAt' | 'lastError' | 'okCount' | 'errorCount' | 'lastLatencyMs'> & { status?: ProviderStatus }) {
  const info: ProviderInfo = { status: 'IDLE', lastOkAt: null, lastErrorAt: null, lastError: null, okCount: 0, errorCount: 0, lastLatencyMs: null, ...p };
  if (runtimeFlags.offline && info.status === 'IDLE') info.status = 'DISABLED';
  registry.set(p.id, info);
  if (p.status === 'DISABLED') explicitlyDisabled.add(p.id);
  else explicitlyDisabled.delete(p.id);
  circuits.set(p.id, { generation: 0, failures: 0, openUntil: null, probing: false });
  return info;
}
export const providers = () => [...registry.values()];
export const provider = (id: string) => registry.get(id);

/** Simple token bucket per provider to respect documented public rate limits. */
class Bucket {
  private tokens: number; private last = performance.now();
  constructor(private perMin: number) { this.tokens = perMin; }
  async take() {
    for (;;) {
      const t = performance.now();
      this.tokens = Math.min(this.perMin, this.tokens + ((t - this.last) / 60_000) * this.perMin);
      this.last = t;
      if (this.tokens >= 1) { this.tokens -= 1; return; }
      await new Promise((r) => setTimeout(r, Math.ceil(((1 - this.tokens) / this.perMin) * 60_000)));
    }
  }
}
const buckets = new Map<string, Bucket>();
const rateLimits = new Map<string, number>();
export function setRateLimit(id: string, perMin: number) {
  if (!Number.isFinite(perMin) || perMin < 1) throw new Error('INVALID_PROVIDER_RATE_LIMIT');
  buckets.set(id, new Bucket(perMin));
  rateLimits.set(id, perMin);
}
/** Configured client-side request budget (requests per minute), or null when none is set. */
export const providerRateLimit = (id: string) => rateLimits.get(id) ?? null;

export class ProviderError extends Error { constructor(public providerId: string, msg: string, public status?: number) { super(`${providerId}: ${msg}`); } }

// Shared across all callers of a provider (including scanner and position-book lanes).
// A cooldown suppresses HTTP calls, not the independent local protection monitor.
const cooldowns = new Map<string, { until: number; status: number }>();

function retryDelayMs(raw: string | null, status: number): number {
  const fallback = status === 418 ? 120_000 : 60_000;
  if (raw == null || !raw.trim()) return fallback;
  const value = raw.trim();
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? Math.max(1000, delay) : fallback;
}
function enforceCooldown(id: string) {
  const current = cooldowns.get(id);
  if (!current) return;
  if (performance.now() < current.until) throw new ProviderError(id, 'rate-limit cooldown active', current.status);
  cooldowns.delete(id);
}

/** Per-provider transport health: separate from explicit Retry-After throttling and data freshness. */
export const PROVIDER_FAILURE_LIMIT = 5;
export const PROVIDER_CIRCUIT_COOLDOWN_MS = 60_000;
export type ProviderCircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export function providerCircuitState(id: string): ProviderCircuitState {
  const until = circuits.get(id)?.openUntil;
  if (until == null) return 'CLOSED';
  return performance.now() < until ? 'OPEN' : 'HALF_OPEN';
}

function configuredProviderDenial(id: string): string | null {
  const info = registry.get(id);
  if (!info) return 'unregistered provider';
  if (explicitlyDisabled.has(id)) return 'disabled';
  if (info.status === 'PENDING_CREDENTIALS') return 'credentials unavailable';
  return null;
}

/** Cached observations may corroborate an entry only while their registered source is eligible.
 * An open-circuit probe is allowed after its cooldown, but cached evidence remains
 * ineligible until that probe recovers. Rate-limit cooldown is independently time-bounded.
 */
export function providerEvidenceDenial(id: string): string | null {
  const configured = configuredProviderDenial(id);
  if (configured) return configured;
  if ((cooldowns.get(id)?.until ?? -Infinity) > performance.now()) return 'rate-limit cooldown active';
  const circuit = providerCircuitState(id);
  return circuit === 'CLOSED' ? null : `circuit is ${circuit}`;
}

function enforceCircuit(id: string) {
  if (providerCircuitState(id) === 'OPEN') throw new ProviderError(id, 'provider failure circuit open');
  if (circuits.get(id)?.probing) throw new ProviderError(id, 'provider failure circuit probe in progress');
}

type CircuitAttempt = { circuit: Circuit; generation: number; probe: boolean };
function beginCircuitAttempt(id: string): CircuitAttempt {
  // No await between the check and claiming the sole half-open probe.
  enforceCircuit(id);
  const circuit = circuits.get(id)!;
  const probe = circuit.openUntil !== null;
  if (probe) circuit.probing = true;
  return { circuit, generation: circuit.generation, probe };
}

/** Ignore completions from requests dispatched before a different circuit generation. */
function completeCircuitAttempt(id: string, attempt: CircuitAttempt, failed: boolean, probeRecovered = !failed): boolean {
  const { circuit, generation, probe } = attempt;
  if (circuits.get(id) !== circuit || circuit.generation !== generation) return false;
  if (failed || (probe && !probeRecovered)) {
    circuit.failures++;
    if (probe || circuit.failures >= PROVIDER_FAILURE_LIMIT) {
      circuit.openUntil = performance.now() + PROVIDER_CIRCUIT_COOLDOWN_MS;
      circuit.probing = false;
      circuit.generation++;
    }
  } else {
    circuit.failures = 0;
    if (probe) {
      circuit.openUntil = null;
      circuit.probing = false;
      circuit.generation++;
    }
  }
  return true;
}

const MAX_REDIRECTS = 3;
const REDIRECT = new Set([301, 302, 303, 307, 308]);

/**
 * Destination check (SSRF guard): HTTPS only, no credentials or explicit port in the URL, and an exact match with one of
 * the provider's registered hostnames. IP-literal and unregistered hosts are refused. Messages name the host only,
 * because some provider URLs carry a token in their path.
 */
export function providerDestinationDenial(id: string, url: string | URL): string | null {
  const hosts = registry.get(id)?.hosts;
  if (!hosts?.length) return 'no allowed hosts registered';
  let u: URL;
  try { u = new URL(url); } catch { return 'invalid URL'; }
  if (u.protocol !== 'https:') return `refused non-HTTPS destination ${u.host}`;
  if (u.username || u.password || u.port) return `refused destination with credentials or port ${u.hostname}`;
  if (!hosts.includes(u.hostname)) return `refused destination ${u.hostname} (not registered for this provider)`;
  return null;
}

// Fixed messages: never let a JSON parser echo untrusted response contents into logs.
class ProviderPayloadError extends Error {}

/** JSON-RPC observations may specify a byte limit before decoding untrusted response bodies. */
async function readBoundedJson(response: Response, maxBytes: number, controller: AbortController): Promise<unknown> {
  if (!response.body) throw new ProviderPayloadError('missing JSON response body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        controller.abort();
        throw new ProviderPayloadError('JSON response exceeds byte limit');
      }
      try { text += decoder.decode(chunk.value, { stream: true }); }
      catch { throw new ProviderPayloadError('invalid JSON encoding'); }
    }
    try { return JSON.parse(text + decoder.decode()); }
    catch { throw new ProviderPayloadError('invalid JSON response'); }
  } finally { reader.releaseLock(); }
}

/** Fetch with timeout, rate limit, latency + health accounting. Never logs credentials. */
export async function fetchProvider(id: string, url: string, opts: {
  timeoutMs?: number; as?: 'json' | 'text'; headers?: Record<string, string>;
  /** Bounded JSON POST. Optional synchronous reservation runs after any throttle wait. */
  jsonRpc?: { authorizeDispatch?: () => boolean; request: object; maxResponseBytes: number; decode: (reply: unknown) => unknown };
  maxJsonBytes?: number;
  rejectRedirects?: boolean;
} = {}): Promise<any> {
  const info = registry.get(id);
  if (!info) throw new ProviderError(id, 'unregistered provider');
  if (runtimeFlags.offline) throw new ProviderError(id, 'offline mode');
  const maxBytes = opts.jsonRpc?.maxResponseBytes ?? opts.maxJsonBytes;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || opts.as === 'text'))
    throw new ProviderError(id, 'invalid JSON byte limit');
  // Checked before rate limiting or health accounting: a refused destination is a code defect, not a provider outage.
  const denial = providerDestinationDenial(id, url);
  if (denial) throw new ProviderError(id, denial);
  const configuredDenial = configuredProviderDenial(id);
  if (configuredDenial) throw new ProviderError(id, configuredDenial);
  enforceCooldown(id);
  enforceCircuit(id);
  await buckets.get(id)?.take();
  // Another caller may have opened the failure circuit or received a 429 while this one waited for a token.
  enforceCooldown(id);
  if (registry.get(id) !== info) throw new ProviderError(id, 'obsolete provider registration');
  const afterWaitDenial = configuredProviderDenial(id);
  if (afterWaitDenial) throw new ProviderError(id, afterWaitDenial);
  if (opts.jsonRpc?.authorizeDispatch && !opts.jsonRpc.authorizeDispatch()) throw new ProviderError(id, 'dispatch declined');
  const attempt = beginCircuitAttempt(id);
  const t0 = performance.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 10_000);
  let transportFailure = false;
  let resourceMiss = false;
  let body: unknown;
  const request = async (to: string | URL, init: RequestInit) => {
    recordProviderDispatch(id);
    try { return await fetch(to, init); }
    catch {
      transportFailure = true;
      // Network exceptions may contain credential-bearing URLs or other raw provider details.
      throw new ProviderError(id, ctl.signal.aborted ? 'timeout' : 'transport failure');
    }
  };
  try {
    const init: RequestInit = {
      signal: ctl.signal, redirect: 'manual',
      headers: { 'user-agent': 'MIA/4.1 (read-only market data client)', accept: opts.as === 'text' ? '*/*' : 'application/json',
        ...opts.headers, ...(opts.jsonRpc ? { 'content-type': 'application/json' } : {}) },
      ...(opts.jsonRpc ? { method: 'POST', body: JSON.stringify(opts.jsonRpc.request) } : {}),
    };
    // Redirects are followed manually so every hop is checked against the same allowlist.
    let res = await request(url, init), target = new URL(url);
    for (let hop = 0; REDIRECT.has(res.status); hop++) {
      if (opts.jsonRpc || opts.rejectRedirects) throw new ProviderError(id, 'redirect refused', res.status);
      const location = res.headers.get('location');
      if (!location || hop >= MAX_REDIRECTS) throw new ProviderError(id, 'redirect refused (missing location or too many hops)', res.status);
      target = new URL(location, target);
      const redirectDenial = providerDestinationDenial(id, target);
      if (redirectDenial) throw new ProviderError(id, `redirect ${redirectDenial}`, res.status);
      res = await request(target, init);
    }
    if (res.status === 429 || (id === 'binance' && res.status === 418)) {
      const until = performance.now() + retryDelayMs(res.headers.get('retry-after'), res.status);
      const prior = cooldowns.get(id);
      if (!prior || until > prior.until) cooldowns.set(id, { until, status: res.status });
    }
    if (res.status === 404) { // resource-level miss (e.g. product not listed) — provider itself is reachable
      resourceMiss = true;
      throw Object.assign(new ProviderError(id, 'HTTP 404 (resource not found)', 404), { resourceMiss: true });
    }
    if (!res.ok) {
      transportFailure = res.status >= 500 && res.status <= 599;
      throw new ProviderError(id, `HTTP ${res.status}`, res.status);
    }
    let raw: unknown;
    try {
      raw = maxBytes !== undefined ? await readBoundedJson(res, maxBytes, ctl)
        : opts.as === 'text' ? await res.text() : await res.json();
    } catch (e) {
      if (e instanceof ProviderPayloadError) throw new ProviderError(id, e.message);
      if (e instanceof SyntaxError) throw new ProviderError(id, 'invalid JSON response');
      transportFailure = true;
      throw new ProviderError(id, ctl.signal.aborted ? 'timeout' : 'transport response read failure');
    }
    body = opts.jsonRpc ? opts.jsonRpc.decode(raw) : raw;
  } catch (e) {
    // A response from an obsolete generation cannot change health, reset failures or refresh market data.
    // Only a validated success or a known reachable 404/rate-limit response can resolve a probe.
    const knownReachable = resourceMiss || (e instanceof ProviderError && (e.status === 429 || (id === 'binance' && e.status === 418)));
    if (!completeCircuitAttempt(id, attempt, transportFailure, knownReachable))
      throw new ProviderError(id, 'obsolete provider circuit response');
    if (resourceMiss) {
      Object.assign(info, { lastOkAt: Date.now(), lastLatencyMs: Math.round(performance.now() - t0) });
      throw e;
    }
    const err = e instanceof ProviderError ? e : new ProviderError(id, 'invalid provider request or response');
    const msg = err.message;
    info.errorCount++; info.lastErrorAt = Date.now(); info.lastError = msg;
    const recentOk = info.lastOkAt && Date.now() - info.lastOkAt < 120_000;
    const prev = info.status;
    info.status = recentOk && providerCircuitState(id) === 'CLOSED' ? 'DEGRADED' : 'DOWN';
    if (prev !== info.status) bus.publish('health', { provider: id, status: info.status, error: msg });
    throw err;
  } finally { clearTimeout(timer); }
  if (!completeCircuitAttempt(id, attempt, false)) throw new ProviderError(id, 'obsolete provider circuit response');
  const ms = performance.now() - t0;
  record(`provider.${id}`, ms);
  const prev = info.status;
  // An earlier in-flight request succeeding does not cancel a later rate-limit response.
  const cooling = (cooldowns.get(id)?.until ?? -Infinity) > performance.now();
  const status = cooling ? 'DEGRADED' : 'LIVE';
  Object.assign(info, { status, lastOkAt: Date.now(), okCount: info.okCount + 1, lastLatencyMs: Math.round(ms) });
  if (prev !== status) bus.publish('health', { provider: id, status });
  return body;
}
