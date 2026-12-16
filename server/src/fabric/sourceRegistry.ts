/**
 * SYNAPSE V2 Source Registry. One row per external data source the nervous system relies on, built on top of the
 * existing provider registry (providers/http.ts: status, last success, latency, counters, circuit, rate budget) and the
 * shared SequenceTracker (gaps, duplicates, out-of-order events). It does not call any provider.
 *
 * Connectivity is reported from what this process has actually observed, never from documentation: a source without
 * an adapter is MISSING / NOT_IMPLEMENTED; an adapter that has not succeeded in this process is UNVERIFIED.
 *
 * `entrySourceBlockers` is the fail-closed input to the risk gate: while a venue's stream has an unresolved sequence
 * gap, its data cannot be verified complete, so new risk-increasing entries on that venue are denied. Exits and
 * position protection never pass through this check.
 */
import { provider, providerCircuitState, providerRateLimit, type ProviderInfo } from '../providers/http.js';
import { DATA_STATUSES } from './contracts.js';
import type { SignalName } from './signals.js';
import { sourceSequences, type SequenceGap, type SequenceTracker } from './sequence.js';

export type DataStatus = (typeof DATA_STATUSES)[number];
export type AdapterStatus = 'IMPLEMENTED' | 'NOT_IMPLEMENTED';
export type AuthRequirement = 'NONE' | 'API_KEY' | 'API_TOKEN';

export interface SourceSpec {
  id: string;
  name: string;
  /** Provider registry ids that implement this source. Empty while NOT_IMPLEMENTED. */
  providerIds: readonly string[];
  adapter: AdapterStatus;
  auth: AuthRequirement;
  role: string;
  feeds: readonly SignalName[];
  /** A source counts as stale when its last success is older than this. */
  freshnessSlaMs: number;
  /** Ordered fallback source ids, used for display and evidence only; the gate never silently swaps venues. */
  fallbacks: readonly string[];
  /** Whether PAPER entries depend on this source today. */
  entryCritical: boolean;
  provenance: string;
}

const s = (x: SourceSpec): SourceSpec => Object.freeze({ ...x, providerIds: Object.freeze([...x.providerIds]), feeds: Object.freeze([...x.feeds]), fallbacks: Object.freeze([...x.fallbacks]) });

export const SOURCES: readonly SourceSpec[] = Object.freeze([
  s({ id: 'binance-spot', name: 'Binance Spot public market data', providerIds: ['binance'], adapter: 'IMPLEMENTED', auth: 'NONE', role: 'Primary PAPER venue: tickers, candles, order books, aggregated trades', feeds: ['MARKET_UPDATED', 'LIQUIDITY_CHANGED', 'WHALE_TRADE_DETECTED'], freshnessSlaMs: 60_000, fallbacks: [], entryCritical: true, provenance: 'public REST mirror; exchange-reported prints, not wallets' }),
  s({ id: 'binance-futures', name: 'Binance USD-M Futures (research)', providerIds: ['binance-usdm-research'], adapter: 'IMPLEMENTED', auth: 'NONE', role: 'Futures research evidence (funding, open interest, depth); shadow only', feeds: ['MARKET_UPDATED'], freshnessSlaMs: 300_000, fallbacks: ['hyperliquid'], entryCritical: false, provenance: 'public REST; no futures order path exists' }),
  s({ id: 'solana-rpc', name: 'Solana RPC (finalized reads)', providerIds: ['solana_rpc_mint', 'solana_rpc_pump_swaps'], adapter: 'IMPLEMENTED', auth: 'NONE', role: 'Finalized mint checks and sampled swaps for DEX research', feeds: ['MARKET_UPDATED'], freshnessSlaMs: 300_000, fallbacks: [], entryCritical: false, provenance: 'public JSON-RPC polling at finalized commitment' }),
  s({ id: 'dexscreener', name: 'DEX Screener', providerIds: ['dexscreener'], adapter: 'IMPLEMENTED', auth: 'NONE', role: 'DEX pair discovery and liquidity (research only)', feeds: ['MARKET_UPDATED', 'LIQUIDITY_CHANGED'], freshnessSlaMs: 300_000, fallbacks: [], entryCritical: false, provenance: 'third-party aggregator; requires contract, pool and route verification' }),
  s({ id: 'jupiter', name: 'Jupiter quote/route API', providerIds: [], adapter: 'NOT_IMPLEMENTED', auth: 'API_KEY', role: 'Solana executable route quotes (planned evidence)', feeds: ['LIQUIDITY_CHANGED'], freshnessSlaMs: 30_000, fallbacks: ['raydium-quote'], entryCritical: false, provenance: 'not connected; connectivity unverified' }),
  s({ id: 'raydium-quote', name: 'Raydium indicative quotes', providerIds: ['raydium-quote'], adapter: 'IMPLEMENTED', auth: 'NONE', role: 'Indicative Solana routing quotes (research)', feeds: ['LIQUIDITY_CHANGED'], freshnessSlaMs: 120_000, fallbacks: [], entryCritical: false, provenance: 'public quote API; indicative, not executable' }),
  s({ id: 'yellowstone-grpc', name: 'Yellowstone gRPC (Geyser stream)', providerIds: [], adapter: 'NOT_IMPLEMENTED', auth: 'API_TOKEN', role: 'Streaming Solana transactions and accounts for LEVIATHAN wallet evidence (planned)', feeds: ['WHALE_TRADE_DETECTED', 'LIQUIDITY_CHANGED'], freshnessSlaMs: 10_000, fallbacks: ['solana-rpc'], entryCritical: false, provenance: 'not connected; needs a paid endpoint and a long-running host (G0)' }),
  s({ id: 'hyperliquid', name: 'Hyperliquid public info API', providerIds: [], adapter: 'NOT_IMPLEMENTED', auth: 'NONE', role: 'Perpetuals trades, positions and leaderboard evidence (planned)', feeds: ['WHALE_TRADE_DETECTED', 'MARKET_UPDATED'], freshnessSlaMs: 60_000, fallbacks: ['binance-futures'], entryCritical: false, provenance: 'not connected; connectivity unverified' }),
]);

export type Connectivity = 'NOT_IMPLEMENTED' | 'NOT_REGISTERED' | 'PENDING_CREDENTIALS' | 'DISABLED' | 'NEVER_OBSERVED' | 'CIRCUIT_OPEN' | 'CIRCUIT_HALF_OPEN' | 'STALE' | 'OBSERVED';
export interface ProviderHealthRow {
  providerId: string; connectivity: Connectivity; status: DataStatus;
  lastOkAt: number | null; ageMs: number | null; lastLatencyMs: number | null;
  okCount: number; errorCount: number; lastError: string | null; rateLimitPerMin: number | null; license: string | null;
}
export interface SourceStatusRow {
  id: string; name: string; adapter: AdapterStatus; auth: AuthRequirement; role: string; feeds: readonly SignalName[];
  entryCritical: boolean; fallbacks: readonly string[]; provenance: string; freshnessSlaMs: number;
  status: DataStatus; providers: ProviderHealthRow[]; openGaps: SequenceGap[];
  /** NOT_FED: no producer has sent sequence numbers for this source, so zero gaps proves nothing. */
  sequence: { tracking: 'FED' | 'NOT_FED'; streams: number; duplicates: number; outOfOrder: number; gaps: number };
  reasons: string[];
}

const RANK: Record<DataStatus, number> = { VERIFIED: 0, DEGRADED: 1, UNVERIFIED: 2, MISSING: 3 };

function providerHealth(id: string, sla: number, nowTs: number): ProviderHealthRow {
  const p: ProviderInfo | undefined = provider(id);
  const base = { providerId: id, lastOkAt: p?.lastOkAt ?? null, ageMs: p?.lastOkAt != null ? Math.max(0, nowTs - p.lastOkAt) : null, lastLatencyMs: p?.lastLatencyMs ?? null, okCount: p?.okCount ?? 0, errorCount: p?.errorCount ?? 0, lastError: p?.lastError ?? null, rateLimitPerMin: providerRateLimit(id), license: p?.license ?? null };
  if (!p) return { ...base, connectivity: 'NOT_REGISTERED', status: 'MISSING' };
  if (p.status === 'PENDING_CREDENTIALS') return { ...base, connectivity: 'PENDING_CREDENTIALS', status: 'UNVERIFIED' };
  if (p.status === 'DISABLED') return { ...base, connectivity: 'DISABLED', status: 'UNVERIFIED' };
  const circuit = providerCircuitState(id);
  if (circuit === 'OPEN') return { ...base, connectivity: 'CIRCUIT_OPEN', status: 'UNVERIFIED' };
  if (p.lastOkAt == null) return { ...base, connectivity: 'NEVER_OBSERVED', status: 'UNVERIFIED' };
  if (circuit === 'HALF_OPEN') return { ...base, connectivity: 'CIRCUIT_HALF_OPEN', status: 'DEGRADED' };
  if (base.ageMs! > sla) return { ...base, connectivity: 'STALE', status: 'DEGRADED' };
  return { ...base, connectivity: 'OBSERVED', status: 'VERIFIED' };
}

export function sourceStatus(spec: SourceSpec, nowTs = Date.now(), seq: SequenceTracker = sourceSequences): SourceStatusRow {
  const reasons: string[] = [];
  const providers = spec.providerIds.map((id) => providerHealth(id, spec.freshnessSlaMs, nowTs));
  const streams = spec.providerIds.flatMap((id) => seq.streamsFor(id));
  const openGaps = spec.providerIds.flatMap((id) => seq.openGaps(id));
  let status: DataStatus;
  if (spec.adapter === 'NOT_IMPLEMENTED') { status = 'MISSING'; reasons.push('no adapter in this build'); }
  else {
    // A multi-provider source is as good as its best provider; each provider's own problems stay visible.
    status = providers.reduce<DataStatus>((best, p) => (RANK[p.status] < RANK[best] ? p.status : best), 'MISSING');
    for (const p of providers) if (p.connectivity !== 'OBSERVED') reasons.push(`${p.providerId}: ${p.connectivity}`);
  }
  if (openGaps.length) {
    if (RANK[status] < RANK.DEGRADED) status = 'DEGRADED';
    reasons.push(`${openGaps.length} unresolved sequence gap(s)`);
  }
  return {
    id: spec.id, name: spec.name, adapter: spec.adapter, auth: spec.auth, role: spec.role, feeds: spec.feeds,
    entryCritical: spec.entryCritical, fallbacks: spec.fallbacks, provenance: spec.provenance, freshnessSlaMs: spec.freshnessSlaMs,
    status, providers, openGaps,
    sequence: { tracking: streams.length ? 'FED' : 'NOT_FED', streams: streams.length, duplicates: sum(streams, 'duplicates'), outOfOrder: sum(streams, 'outOfOrder'), gaps: sum(streams, 'gaps') },
    reasons,
  };
}
const sum = <T extends Record<K, number>, K extends string>(xs: T[], k: K) => xs.reduce((a, x) => a + x[k], 0);

export function sourceRegistry(nowTs = Date.now(), seq: SequenceTracker = sourceSequences) {
  const rows = SOURCES.map((x) => sourceStatus(x, nowTs, seq));
  const count = (st: DataStatus) => rows.filter((r) => r.status === st).length;
  return {
    schemaVersion: 'synapse.sources.v1' as const,
    asOf: new Date(nowTs).toISOString(),
    sources: rows,
    counts: { total: rows.length, verified: count('VERIFIED'), degraded: count('DEGRADED'), unverified: count('UNVERIFIED'), missing: count('MISSING') },
    note: 'Connectivity reflects what this process has observed. Sources without an adapter are not connected.',
  };
}

/**
 * Reasons to refuse a NEW risk-increasing entry on one instrument (empty when none): an unresolved sequence gap on that
 * instrument's own stream at its venue means the data cannot be verified complete. Gaps on other streams (another
 * symbol, a research trade stream) do not block it. Freshness, circuits and structure are already enforced by
 * market/quality.ts, so they are not repeated here.
 * Before producers are wired: gaps are in memory, so a restart forgets them. Durable gaps and a snapshot-resync owner
 * are prerequisites for attaching a real feed (docs/brainos/SYNAPSE_V2.md).
 */
export function entrySourceBlockers(venueProviderId: string, streamIds: readonly string[], seq: SequenceTracker = sourceSequences): string[] {
  return seq.openGaps(venueProviderId, streamIds).map((g) => `SOURCE_SEQUENCE_GAP:${g.providerId}:${g.streamId} missing ${g.missing} after ${BigInt(g.expected) - 1n}`);
}
