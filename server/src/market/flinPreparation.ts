import { isKnownSolanaQuote, isSolanaAddress } from '../providers/solanaAddress.js';
import type { DexPair } from '../providers/dexscreener.js';
import type { MintObservation } from '../providers/solanaRpc.js';
import type { FastRoundTripQuote } from '../providers/raydiumQuote.js';
import type { FinalizedPumpSwapSample } from '../providers/solanaPumpSwaps.js';
import { assessDexPair } from '../safety/safety.js';

// Pure preparation of one DEX cohort. Kept free of SQLite so research-only callers (including the serverless
// research snapshot) can reuse it without loading the persistent engine's database or config.
/**
 * FLIN intake of already-observed DEX profiles. This is NOT a Solana RPC launch subscriber,
 * an on-chain permission verifier, a Jupiter quote, an OMS, or trading authorization.
 * The single persistent queue is bounded per pass and replay-safe across process restarts.
 */
export const FLIN_MAX_BATCH = 250;
export const FLIN_SOURCE_MAX_AGE_MS = 4 * 60_000;
export const FLIN_LAUNCH_WINDOW_MS = 24 * 60 * 60_000;
const validTs = (n: number) => Number.isSafeInteger(n) && n > 0;

interface PreparedFlinCandidate {
  id: string;
  pair: DexPair;
  safety: ReturnType<typeof assessDexPair>;
  knownQuote: boolean;
}
export interface FlinPreparation {
  sourceAsOf: number;
  observedAt: number;
  expiresAt: number;
  status: 'OK' | 'STALE_SOURCE';
  candidates: PreparedFlinCandidate[];
  truncated: boolean;
}

export interface FastRouteObservation {
  observedAt: number;
  expiresAt: number;
  status: 'OBSERVED' | 'NO_ROUTE' | 'UNAVAILABLE' | 'STALE';
  quote: FastRoundTripQuote | null;
}

export interface FastSwapObservation {
  status: FinalizedPumpSwapSample['status'] | 'UNAVAILABLE';
  sample: FinalizedPumpSwapSample | null;
}

export interface FlinPreparationEvidence {
  mints: ReadonlyMap<string, MintObservation>;
  route?: { mintAddress: string; observation: FastRouteObservation };
  swaps?: { candidateId: string; observation: FastSwapObservation };
}

/** Prepare one bounded Solana cohort from the canonical discovery snapshot. */
export function prepareFlinDexSnapshot(
  pairs: readonly DexPair[], sourceAsOf: number, now = Date.now(),
): FlinPreparation {
  if (!validTs(now)) throw new Error('INVALID_FLIN_CLOCK');
  if (!Array.isArray(pairs)) throw new Error('INVALID_FLIN_PAIRS');
  const source = { sourceAsOf, observedAt: now, expiresAt: sourceAsOf + FLIN_SOURCE_MAX_AGE_MS };
  if (!validTs(sourceAsOf) || sourceAsOf > now || now - sourceAsOf > FLIN_SOURCE_MAX_AGE_MS)
    return { ...source, candidates: [], truncated: false, status: 'STALE_SOURCE' };

  // Limit work in one pass, deduplicate by chain+mint+pool, and make order deterministic.
  const eligible = pairs.filter(p => p.chainId === 'solana'
    && isSolanaAddress(p.baseAddress) && isSolanaAddress(p.pairAddress)
    && validTs(p.pairCreatedAt ?? 0) && p.pairCreatedAt! <= sourceAsOf
    && sourceAsOf - p.pairCreatedAt! <= FLIN_LAUNCH_WINDOW_MS);
  const unique = new Map<string, DexPair>();
  for (const p of eligible) {
    const id = 'solana:' + p.baseAddress + ':' + p.pairAddress;
    const previous = unique.get(id);
    if (!previous || p.quoteAddress === previous.quoteAddress && (p.liquidityUsd ?? -1) > (previous.liquidityUsd ?? -1)) unique.set(id, p);
  }
  const ordered = [...unique.entries()].sort(([a, x], [b, y]) =>
    Number(isKnownSolanaQuote(y.quoteAddress)) - Number(isKnownSolanaQuote(x.quoteAddress)) ||
    (y.liquidityUsd ?? -1) - (x.liquidityUsd ?? -1) || a.localeCompare(b));
  const candidates = ordered.slice(0, FLIN_MAX_BATCH).map(([id, pair]) => ({
    id, pair, safety: assessDexPair(pair, now), knownQuote: isKnownSolanaQuote(pair.quoteAddress),
  }));
  return { ...source, candidates, truncated: ordered.length > FLIN_MAX_BATCH, status: 'OK' };
}
