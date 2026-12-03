import { flinSafetyDenial, FLIN_PROOF_MAX_AGE_MS, type FlinSafetyProof } from './flinProof.js';
import { isFreshJupiterQuote, jupiterQuoteDigest, minimumRoundTripCost, freshObservation,
  MAX_JUPITER_QUOTE_AGE_MS, MAX_JUPITER_QUOTE_SLOT_LAG, type JupiterQuoteObservation } from '../providers/solanaQuoteEvidence.js';
import { decodeSolanaBase58, isSolanaAddress, isSolanaAtomicAmount, WRAPPED_SOL_MINT } from '../providers/solanaAddress.js';
import type { MintObservation } from '../providers/solanaRpc.js';

const MAX_MINT_SLOT_LAG = 150;
const positiveInt = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
const validSignature = (signature: unknown): signature is string => decodeSolanaBase58(signature, 88)?.length === 64;

/** Normalized outcome of an offline simulated transaction; not a claimed RPC simulation or signer. */
export interface SwapRehearsalObservation {
  quoteDigest: string;
  observedAt: number;
  slot: number;
  succeeded: boolean;
  accountAssertionsPassed: boolean;
  inputConsumedAtomic: string;
  outputReceivedAtomic: string;
  lastValidBlockHeight: number;
}
export interface FastBundleRehearsalInput {
  now: number;
  currentSlot: number;
  currentBlockHeight: number;
  mint: string;
  plannedLamports: string;
  maxCapitalLamports: string;
  maxRoundTripCostLamports: string;
  hypotheticalGrossPnlLamports: string;
  safety: FlinSafetyProof | null;
  mintObservation: MintObservation | null;
  buy: JupiterQuoteObservation | null;
  sell: JupiterQuoteObservation | null;
  buySimulation: SwapRehearsalObservation | null;
  sellSimulation: SwapRehearsalObservation | null;
  /** External cost components for BOTH legs, in addition to the quote-implied cost. */
  expenses: {
    baseFeesLamports: string;
    priorityFeesLamports: string;
    jitoTipsLamports: string;
    accountSetupLamports: string;
    otherCostsLamports: string;
  } | null;
}
type FastRehearsalResult = {
  source: 'UNAUTHENTICATED_OFFLINE_REHEARSAL';
  tradingAuthority: false;
  disposition: 'REHEARSAL_QUALIFIED' | 'NO_TRADE';
  reason: string;
  estimatedCostLamports: string | null;
  hypotheticalNetEdgeLamports: string | null;
};

function validSimulation(sim: SwapRehearsalObservation | null, q: JupiterQuoteObservation,
  now: number, currentSlot: number, currentBlockHeight: number): sim is SwapRehearsalObservation {
  return !!sim && sim.succeeded === true && sim.accountAssertionsPassed === true
    && sim.quoteDigest === jupiterQuoteDigest(q)
    && freshObservation(sim.observedAt, now, MAX_JUPITER_QUOTE_AGE_MS) && sim.observedAt >= q.observedAt
    && positiveInt(sim.slot) && sim.slot >= q.contextSlot && sim.slot <= currentSlot
    && currentSlot - sim.slot <= MAX_JUPITER_QUOTE_SLOT_LAG
    && positiveInt(sim.lastValidBlockHeight) && sim.lastValidBlockHeight > currentBlockHeight
    && sim.inputConsumedAtomic === q.inputAmount && isSolanaAtomicAmount(sim.outputReceivedAtomic)
    && BigInt(sim.outputReceivedAtomic) >= BigInt(q.minimumOutputAmount);
}

/**
 * Exercise the proposed FAST adapter's validation on normalized offline observations.
 * The caller's assertions are not authenticated market proof. No signing, transport,
 * reservation, ledger mutation, or OMS bypass. Costs are exact atomic unit arithmetic.
 */
export function qualifyFastBundleRehearsal(i: FastBundleRehearsalInput): FastRehearsalResult {
  const base = { source: 'UNAUTHENTICATED_OFFLINE_REHEARSAL' as const, tradingAuthority: false as const };
  const no = (reason: string): FastRehearsalResult => ({ ...base, disposition: 'NO_TRADE', reason,
    estimatedCostLamports: null, hypotheticalNetEdgeLamports: null });
  if (!i || !positiveInt(i.now) || !positiveInt(i.currentSlot) || !positiveInt(i.currentBlockHeight)
    || !isSolanaAddress(i.mint) || i.mint === WRAPPED_SOL_MINT || !isSolanaAtomicAmount(i.plannedLamports)
    || !isSolanaAtomicAmount(i.maxCapitalLamports) || !isSolanaAtomicAmount(i.maxRoundTripCostLamports, true)
    || !isSolanaAtomicAmount(i.hypotheticalGrossPnlLamports, true)) return no('INVALID_REHEARSAL_INPUT');
  const safetyDenial = flinSafetyDenial(i.mint, i.safety, i.now);
  if (safetyDenial) return no(safetyDenial);
  const mint = i.mintObservation;
  if (!mint || mint.mintAddress !== i.mint || mint.status !== 'MINT_CHECKS_PASSED'
    || mint.commitment !== 'finalized' || !freshObservation(mint.checkedAt, i.now, FLIN_PROOF_MAX_AGE_MS)
    || (mint.program !== 'SPL_TOKEN' && mint.program !== 'TOKEN_2022')
    || !Array.isArray(mint.reasons) || mint.reasons.length !== 0
    || !positiveInt(mint.slot) || mint.slot > i.currentSlot || i.currentSlot - mint.slot > MAX_MINT_SLOT_LAG)
    return no('FINALIZED_MINT_EVIDENCE_UNVERIFIED');
  if (!isFreshJupiterQuote(i.buy, i.now, i.currentSlot) || !isFreshJupiterQuote(i.sell, i.now, i.currentSlot)
    || i.sell.requestedAt < i.buy.observedAt || i.sell.contextSlot < i.buy.contextSlot)
    return no('JUPITER_QUOTE_STALE_OR_UNVERIFIED');
  const cost = minimumRoundTripCost(i.mint, i.buy, i.sell, i.plannedLamports);
  if (!cost) return no('ROUND_TRIP_SIZE_OR_ROUTE_MISMATCH');
  if (!validSimulation(i.buySimulation, i.buy, i.now, i.currentSlot, i.currentBlockHeight)
    || !validSimulation(i.sellSimulation, i.sell, i.now, i.currentSlot, i.currentBlockHeight)
    || i.sellSimulation.observedAt < i.buySimulation.observedAt || i.sellSimulation.slot < i.buySimulation.slot)
    return no('SIMULATION_OR_ACCOUNT_ASSERTION_FAILED');
  // Input cash, plus discrete fees/rent/costs, must fit the capital ceiling. Quote
  // impact is already represented in the round-trip cost and must not be double counted.
  const e = i.expenses;
  if (!e || !isSolanaAtomicAmount(e.baseFeesLamports) || !isSolanaAtomicAmount(e.priorityFeesLamports, true)
    || !isSolanaAtomicAmount(e.jitoTipsLamports, true) || !isSolanaAtomicAmount(e.accountSetupLamports, true)
    || !isSolanaAtomicAmount(e.otherCostsLamports, true)) return no('COST_EVIDENCE_INCOMPLETE');
  const extras = BigInt(e.baseFeesLamports) + BigInt(e.priorityFeesLamports) + BigInt(e.jitoTipsLamports)
    + BigInt(e.accountSetupLamports) + BigInt(e.otherCostsLamports);
  if (BigInt(cost.inputLamports) + extras > BigInt(i.maxCapitalLamports)) return no('CAPITAL_CEILING_EXCEEDED');
  const estimate = BigInt(cost.routeCostLamports) + extras;
  if (estimate > BigInt(i.maxRoundTripCostLamports)) return no('ROUND_TRIP_COST_CEILING_EXCEEDED');
  const edge = BigInt(i.hypotheticalGrossPnlLamports) - estimate;
  if (edge <= 0n) return no('NONPOSITIVE_ROUND_TRIP_NET_EDGE');
  return { ...base, disposition: 'REHEARSAL_QUALIFIED', reason: 'OFFLINE_ONLY_OMS_AND_RELEASE_GATES_REQUIRED',
    estimatedCostLamports: estimate.toString(), hypotheticalNetEdgeLamports: edge.toString() };
}

/** An independent finalized signature observation, not merely a bundle acknowledgment. */
export interface BundleSignatureObservation {
  signature: string;
  status: 'NOT_FOUND' | 'PROCESSED' | 'CONFIRMED' | 'FINALIZED_SUCCESS' | 'FINALIZED_FAILURE';
  slot: number | null;
  transactionIndex: number | null;
  accountEffectsVerified: boolean;
}

/**
 * Rehearse per-signature Jito reconciliation. A landed/expired bundle acknowledgment is insufficient.
 * Individual transactions may be rebroadcast outside Jito's atomic bundle context (uncled blocks).
 * Even a finalized failure may have charged fees. No path releases capital or authorizes replacement.
 * https://docs.jito.wtf/lowlatencytxnsend/
 */
export function reconcileJitoBundleRehearsal(
  expectedSignatures: readonly string[],
  observed: readonly BundleSignatureObservation[],
  finalAccountBalancesVerified: boolean,
) {
  const base = { source: 'UNAUTHENTICATED_OFFLINE_REHEARSAL' as const, tradingAuthority: false as const,
    replacementAuthorized: false as const, releaseCapitalAuthorized: false as const };
  const uncertain = (reason: string) => ({ ...base, status: 'QUARANTINED' as const, reason });
  if (!Array.isArray(expectedSignatures) || expectedSignatures.length < 1 || expectedSignatures.length > 5
    || !expectedSignatures.every(validSignature) || new Set(expectedSignatures).size !== expectedSignatures.length
    || !Array.isArray(observed) || observed.length !== expectedSignatures.length) return uncertain('SIGNATURE_COVERAGE_UNVERIFIED');
  const expected = new Set(expectedSignatures);
  const actual = new Map<string, BundleSignatureObservation>();
  for (const row of observed) {
    if (!row || !expected.has(row.signature) || actual.has(row.signature)) return uncertain('SIGNATURE_COVERAGE_UNVERIFIED');
    if ((row.status !== 'FINALIZED_SUCCESS' && row.status !== 'FINALIZED_FAILURE')
      || !positiveInt(row.slot) || !Number.isSafeInteger(row.transactionIndex) || Number(row.transactionIndex) < 0
      || row.accountEffectsVerified !== true) return uncertain('FINALIZED_EFFECTS_UNVERIFIED');
    actual.set(row.signature, row);
  }
  if (finalAccountBalancesVerified !== true) return uncertain('ACCOUNT_BALANCE_RECONCILIATION_REQUIRED');
  const finalized = expectedSignatures.map(signature => actual.get(signature)!);
  if (finalized.every(x => x.status === 'FINALIZED_FAILURE'))
    return { ...base, status: 'FAILURE_OBSERVED' as const, reason: 'FEES_AND_CAPITAL_REQUIRE_CANONICAL_RECONCILIATION' };
  if (finalized.every(x => x.status === 'FINALIZED_SUCCESS') && new Set(finalized.map(x => x.slot)).size === 1
    && finalized.every((x, n) => n === 0 || x.transactionIndex! > finalized[n - 1].transactionIndex!))
    return { ...base, status: 'SUCCESS_OBSERVED' as const, reason: 'SAME_SLOT_FINALIZED_EFFECTS_OBSERVED_NOT_OMS_SETTLEMENT' };
  return uncertain('NONATOMIC_OR_MIXED_FINALIZED_OUTCOME');
}
