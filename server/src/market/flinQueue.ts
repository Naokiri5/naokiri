import { all, get, J, run, tx } from '../db/db.js';
import type { DexPair } from '../providers/dexscreener.js';
import { isKnownSolanaQuote, isSolanaAddress } from '../providers/solanaAddress.js';
import type { MintObservation } from '../providers/solanaRpc.js';
import type { FastRoundTripQuote } from '../providers/raydiumQuote.js';
import { assessIndicativeRoundTrip } from '../providers/solanaQuoteEvidence.js';
import type { FinalizedPumpSwapSample } from '../providers/solanaPumpSwaps.js';
import { assessDexPair } from '../safety/safety.js';

/**
 * FLIN intake of already-observed DEX profiles. This is NOT a Solana RPC launch subscriber,
 * an on-chain permission verifier, a Jupiter quote, an OMS, or trading authorization.
 * The single persistent queue is bounded per pass and replay-safe across process restarts.
 */
export const FLIN_MAX_BATCH = 250;
export const FLIN_SOURCE_MAX_AGE_MS = 4 * 60_000;
export const FLIN_LAUNCH_WINDOW_MS = 24 * 60 * 60_000;
export type FlinResearchState = 'QUARANTINED' | 'REJECTED';

export interface FlinIntakeResult {
  source: 'DEX_PROFILE_OBSERVATION';
  tradingAuthority: false;
  scanned: number;
  newCandidates: number;
  updated: number;
  rejected: number;
  sourceAsOf: number;
  truncated: boolean;
  status: 'OK' | 'STALE_SOURCE';
}
export interface FlinPersistedCandidate {
  candidate_id: string;
  mint_address: string;
  pair_address: string;
  first_seen_at: number;
  last_seen_at: number;
  source_as_of: number;
  state: FlinResearchState;
  reason: string;
  evidence_json: string;
}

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
  status: FlinIntakeResult['status'];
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

export function persistFlinPreparation(prepared: FlinPreparation, evidence: FlinPreparationEvidence,
  stillCurrent: () => boolean = () => true, persistedAt = Date.now()): FlinIntakeResult {
  const { sourceAsOf, observedAt, expiresAt, status, candidates, truncated } = prepared;
  const basic = { source: 'DEX_PROFILE_OBSERVATION' as const, tradingAuthority: false as const, sourceAsOf, status, truncated };
  let newCandidates = 0, updated = 0, rejected = 0;
  if (candidates.length) tx(() => {
    if (!stillCurrent()) return;
    for (const { id, pair, safety, knownQuote } of candidates) {
      const mint = evidence.mints.get(pair.baseAddress) ?? null;
      const route = evidence.route?.mintAddress === pair.baseAddress ? evidence.route.observation : null;
      const swaps = evidence.swaps?.candidateId === id ? evidence.swaps.observation : null;
      const state: FlinResearchState = safety.hardLaunchRisk || mint?.status === 'BLOCKED' ? 'REJECTED' : 'QUARANTINED';
      if (state === 'REJECTED') rejected++;
      const reason = mint?.status === 'BLOCKED' ? 'ONCHAIN_MINT_RESTRICTION'
        : safety.hardLaunchRisk ? 'DEX_HEURISTIC_RISK:' + safety.status
          : !safety.requiredDexEvidenceComplete ? 'DEX_REQUIRED_OBSERVATIONS_UNAVAILABLE'
            : 'HOLDERS_POOL_AND_EXECUTABLE_SELL_ROUTE_UNVERIFIED';
      const existing = get<{ source_as_of: number }>('SELECT source_as_of FROM flin_launch_candidates WHERE candidate_id=?', id);
      // A replay with the same source time is not fresh evidence and must not
      // overwrite a quarantine decision or refresh its apparent observation age.
      if (existing && existing.source_as_of >= sourceAsOf) continue;
      run(`INSERT INTO flin_launch_candidates(
        candidate_id,mint_address,pair_address,first_seen_at,last_seen_at,source_as_of,state,reason,evidence_json
      ) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(candidate_id) DO UPDATE SET
        last_seen_at=excluded.last_seen_at,source_as_of=excluded.source_as_of,
        state=excluded.state,reason=excluded.reason,evidence_json=excluded.evidence_json`,
        id, pair.baseAddress, pair.pairAddress, pair.pairCreatedAt!, observedAt, sourceAsOf,
        state, reason, J({ source: 'DEX_PROFILE_OBSERVATION', safety, liquidityUsd: pair.liquidityUsd, volume1h: pair.volume1h,
          quoteAddress: pair.quoteAddress ?? null, knownQuote, expiresAt, mint, route, swaps,
          routeCost: route?.status === 'OBSERVED' && route.observedAt === route.quote?.checkedAt && persistedAt < route.expiresAt
            ? assessIndicativeRoundTrip(route.quote, pair.baseAddress, persistedAt) : null }),
      );
      if (existing) updated++; else newCandidates++;
    }
  });
  return { ...basic, scanned: candidates.length, newCandidates, updated, rejected };
}

/** Reobserving the same source cannot replace evidence or refresh the age of a candidate. */
export function ingestFlinDexSnapshot(pairs: readonly DexPair[], sourceAsOf: number, now = Date.now()): FlinIntakeResult {
  return persistFlinPreparation(prepareFlinDexSnapshot(pairs, sourceAsOf, now), { mints: new Map() });
}

export function flinQueueStatus(limit = 10) {
  if (!Number.isInteger(limit) || limit < 0 || limit > 100) throw new Error('INVALID_FLIN_LIMIT');
  const totals = get<{ total: number; rejected: number }>(
    `SELECT COUNT(*) total, COALESCE(SUM(CASE WHEN state='REJECTED' THEN 1 ELSE 0 END),0) rejected
     FROM flin_launch_candidates`,
  )!;
  const recent = all<FlinPersistedCandidate>(
    'SELECT * FROM flin_launch_candidates ORDER BY last_seen_at DESC,candidate_id LIMIT ?', limit,
  );
  return { tradingAuthority: false as const, source: 'DEX_PROFILE_OBSERVATION' as const,
    totalObserved: totals.total, rejected: totals.rejected, quarantined: totals.total - totals.rejected,
    recent: recent.map(r => ({
      candidateId: r.candidate_id, mintAddress: r.mint_address, pairAddress: r.pair_address,
      state: r.state, sourceAsOf: r.source_as_of, lastSeenAt: r.last_seen_at, reason: r.reason,
    })) };
}

// Preserve the existing FLIN public contract while sharing safety rules with offline rehearsals.
export { evaluateFlinEvidence, FLIN_PROOF_MAX_AGE_MS, type FlinSafetyProof,
  type FlinRoundTripProof, type FlinExecutionEvidenceDecision } from '../safety/flinProof.js';
