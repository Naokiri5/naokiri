import { createHash } from 'node:crypto';
import { isSolanaAddress, isSolanaAtomicAmount, WRAPPED_SOL_MINT } from './solanaAddress.js';
import type { FastRoundTripQuote } from './raydiumQuote.js';

export const FAST_ROUTE_QUOTE_MAX_AGE_MS = 30_000;
export interface FastQuoteLeg {
  inputMint: string;
  outputMint: string;
  inputAmount: string;
  outputAmount: string;
  minimumOutputAmount: string;
  poolIds: string[];
}

const MAX_HOPS = 8;
export const MAX_JUPITER_QUOTE_AGE_MS = 5_000;
export const MAX_JUPITER_QUOTE_SLOT_LAG = 32;
const BPS = 10_000n;
const object = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const positiveInt = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
export const freshObservation = (observedAt: number, now: number, limitMs: number) =>
  positiveInt(now) && positiveInt(observedAt) && observedAt <= now && now - observedAt < limitMs;

export interface JupiterQuoteRequest {
  inputMint: string;
  outputMint: string;
  inputAmount: string;
  slippageBps: number;
  requestedAt: number;
}
export interface JupiterQuoteObservation extends FastQuoteLeg {
  source: 'JUPITER_QUOTE_REHEARSAL';
  requestedAt: number;
  observedAt: number;
  contextSlot: number;
  slippageBps: number;
}

/**
 * Decoder for a recorded Jupiter Swap v1 ExactIn quote (not a transaction).
 * Only unsplit sequential routes are supported in this rehearsal; other shapes fail closed.
 * Fees/price impact reflected in provider amounts must not be added twice.
 * See https://developers.jup.ag/docs/api-reference/swap/v1/quote .
 * This function has no transport, signer, or execution authority.
 */
export function decodeJupiterQuoteObservation(request: JupiterQuoteRequest, raw: unknown, observedAt: number): JupiterQuoteObservation | null {
  const q = object(raw);
  if (!q || !request || !isSolanaAddress(request.inputMint) || !isSolanaAddress(request.outputMint)
    || request.inputMint === request.outputMint || !isSolanaAtomicAmount(request.inputAmount)
    || !Number.isInteger(request.slippageBps) || request.slippageBps < 0 || request.slippageBps > 100
    || !freshObservation(request.requestedAt, observedAt, MAX_JUPITER_QUOTE_AGE_MS)
    || q.swapMode !== 'ExactIn' || q.inputMint !== request.inputMint || q.outputMint !== request.outputMint
    || q.inAmount !== request.inputAmount || q.slippageBps !== request.slippageBps
    || !positiveInt(q.contextSlot) || !isSolanaAtomicAmount(q.outAmount) || !isSolanaAtomicAmount(q.otherAmountThreshold)
    || q.transaction != null || q.swapTransaction != null || q.instructions != null
    || !(q.platformFee === null || q.platformFee === undefined)
    || !Array.isArray(q.routePlan) || !q.routePlan.length || q.routePlan.length > MAX_HOPS) return null;
  const minimum = BigInt(q.otherAmountThreshold), output = BigInt(q.outAmount);
  if (minimum > output || minimum < output * (BPS - BigInt(request.slippageBps)) / BPS) return null;
  const pools: string[] = [];
  const visited = new Set([request.inputMint]);
  let mint = request.inputMint, amount = request.inputAmount;
  for (const rawHop of q.routePlan) {
    const hop = object(rawHop), swap = object(hop?.swapInfo);
    if (!hop || !swap || (hop.percent !== 100 && hop.bps !== 10_000)
      || (hop.percent !== undefined && hop.percent !== 100) || (hop.bps !== undefined && hop.bps !== 10_000)
      || swap.inputMint !== mint || swap.inAmount !== amount
      || !isSolanaAddress(swap.outputMint) || !isSolanaAddress(swap.ammKey)
      || !isSolanaAtomicAmount(swap.outAmount) || visited.has(swap.outputMint) || pools.includes(swap.ammKey)
      || (swap.feeAmount !== undefined && (!isSolanaAtomicAmount(swap.feeAmount, true) || !isSolanaAddress(swap.feeMint)))) return null;
    mint = swap.outputMint; amount = swap.outAmount;
    visited.add(mint); pools.push(swap.ammKey);
  }
  if (mint !== request.outputMint || amount !== q.outAmount) return null;
  return { source: 'JUPITER_QUOTE_REHEARSAL', inputMint: request.inputMint, outputMint: request.outputMint,
    inputAmount: request.inputAmount, outputAmount: q.outAmount, minimumOutputAmount: q.otherAmountThreshold,
    poolIds: pools, requestedAt: request.requestedAt, observedAt, contextSlot: q.contextSlot,
    slippageBps: request.slippageBps };
}

function validLeg(value: unknown, from: string, to: string): value is FastQuoteLeg {
  const leg = object(value);
  return !!leg && leg.inputMint === from && leg.outputMint === to
    && isSolanaAtomicAmount(leg.inputAmount) && isSolanaAtomicAmount(leg.outputAmount)
    && isSolanaAtomicAmount(leg.minimumOutputAmount) && BigInt(leg.minimumOutputAmount) <= BigInt(leg.outputAmount)
    && Array.isArray(leg.poolIds) && leg.poolIds.length > 0 && leg.poolIds.length <= MAX_HOPS
    && [...leg.poolIds].every(isSolanaAddress) && new Set(leg.poolIds).size === leg.poolIds.length;
}

/** Bind a simulation observation to the complete normalized quote, including route and temporal provenance. */
export function jupiterQuoteDigest(q: JupiterQuoteObservation): string {
  return createHash('sha256').update(JSON.stringify([q.source, q.inputMint, q.outputMint, q.inputAmount,
    q.outputAmount, q.minimumOutputAmount, q.poolIds, q.requestedAt, q.observedAt, q.contextSlot, q.slippageBps])).digest('hex');
}

export function isFreshJupiterQuote(q: JupiterQuoteObservation | null, now: number, slot: number): q is JupiterQuoteObservation {
  if (!q || q.source !== 'JUPITER_QUOTE_REHEARSAL' || !isSolanaAddress(q.inputMint) || !isSolanaAddress(q.outputMint)
    || q.inputMint === q.outputMint || !validLeg(q, q.inputMint, q.outputMint)
    || !freshObservation(q.requestedAt, q.observedAt, MAX_JUPITER_QUOTE_AGE_MS)
    || !freshObservation(q.requestedAt, now, MAX_JUPITER_QUOTE_AGE_MS) || q.observedAt > now
    || !positiveInt(slot) || !positiveInt(q.contextSlot) || q.contextSlot > slot || slot - q.contextSlot > MAX_JUPITER_QUOTE_SLOT_LAG
    || !Number.isInteger(q.slippageBps) || q.slippageBps < 0 || q.slippageBps > 100) return false;
  return BigInt(q.minimumOutputAmount) >= BigInt(q.outputAmount) * (BPS - BigInt(q.slippageBps)) / BPS;
}

/**
 * Compare the full-size purchase with a sale of the guaranteed minimum acquired quantity.
 * Conservative quoted cost: ignore gains from a seemingly profitable round trip. This is
 * only a quote-implied cost component; network fees, tips and actual settlement are unknown.
 */
export function minimumRoundTripCost(mint: string, buy: unknown, sell: unknown, plannedLamports?: string) {
  if (!isSolanaAddress(mint) || mint === WRAPPED_SOL_MINT || !validLeg(buy, WRAPPED_SOL_MINT, mint)
    || !validLeg(sell, mint, WRAPPED_SOL_MINT) || sell.inputAmount !== buy.minimumOutputAmount
    || (plannedLamports !== undefined && buy.inputAmount !== plannedLamports)) return null;
  const deficit = BigInt(buy.inputAmount) - BigInt(sell.minimumOutputAmount);
  return { inputLamports: buy.inputAmount, minimumQuotedReturnLamports: sell.minimumOutputAmount,
    routeCostLamports: (deficit > 0n ? deficit : 0n).toString() };
}

/** Used by existing FLIN persistence; this does not upgrade indicative provider evidence to executable proof. */
export function assessIndicativeRoundTrip(quote: FastRoundTripQuote | null, mint: string, now: number) {
  if (!quote || quote.source !== 'RAYDIUM_COMPUTE' || quote.mintAddress !== mint
    || !freshObservation(quote.checkedAt, quote.completedAt, FAST_ROUTE_QUOTE_MAX_AGE_MS)
    || !freshObservation(quote.checkedAt, now, FAST_ROUTE_QUOTE_MAX_AGE_MS) || quote.completedAt > now) return null;
  const cost = minimumRoundTripCost(mint, quote.buy, quote.sell);
  return cost && { ...cost, evidence: 'INDICATIVE_ONLY' as const, allInCostKnown: false as const, tradingAuthority: false as const };
}
