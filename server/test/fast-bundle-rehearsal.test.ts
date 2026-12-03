import { describe, expect, it } from 'vitest';
import { WRAPPED_SOL_MINT as WSOL } from '../src/providers/solanaAddress.js';
import { decodeJupiterQuoteObservation, isFreshJupiterQuote, jupiterQuoteDigest, minimumRoundTripCost,
  assessIndicativeRoundTrip, type JupiterQuoteRequest, type JupiterQuoteObservation } from '../src/providers/solanaQuoteEvidence.js';
import { qualifyFastBundleRehearsal, reconcileJitoBundleRehearsal, type FastBundleRehearsalInput,
  type BundleSignatureObservation } from '../src/safety/fastBundleRehearsal.js';

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const OTHER = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const POOL = '8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj';
const NOW = Date.UTC(2026, 10, 28, 15);
const slot = 112;
const request: JupiterQuoteRequest = {
  inputMint: WSOL, outputMint: USDC_MINT, inputAmount: '1000000', slippageBps: 50, requestedAt: NOW - 4000,
};
function response(r: JupiterQuoteRequest, outAmount: string, otherAmountThreshold: string, contextSlot: number) {
  return { inputMint: r.inputMint, outputMint: r.outputMint, inAmount: r.inputAmount, outAmount, otherAmountThreshold,
    swapMode: 'ExactIn', slippageBps: r.slippageBps, contextSlot, platformFee: null,
    routePlan: [{ percent: 100, swapInfo: { inputMint: r.inputMint, outputMint: r.outputMint,
      inAmount: r.inputAmount, outAmount, ammKey: POOL, feeAmount: '1', feeMint: r.inputMint } }] };
}
const buy = () => decodeJupiterQuoteObservation(request, response(request, '10000', '9950', 108), NOW - 3500)!;
const sell = () => {
  const r = { ...request, inputMint: USDC_MINT, outputMint: WSOL, inputAmount: '9950', requestedAt: NOW - 3000 };
  return decodeJupiterQuoteObservation(r, response(r, '990000', '985050', 109), NOW - 2500)!;
};
const simulation = (q: JupiterQuoteObservation, observedAt: number) => ({
  quoteDigest: jupiterQuoteDigest(q), observedAt, slot: 110, succeeded: true, accountAssertionsPassed: true,
  inputConsumedAtomic: q.inputAmount, outputReceivedAtomic: q.minimumOutputAmount, lastValidBlockHeight: 120,
});
function rehearsal(): FastBundleRehearsalInput {
  const a = buy(), b = sell();
  return {
    now: NOW, currentSlot: slot, currentBlockHeight: 110, mint: USDC_MINT,
    plannedLamports: '1000000', maxCapitalLamports: '1016000', maxRoundTripCostLamports: '30950',
    hypotheticalGrossPnlLamports: '50000',
    safety: { mintAddress: USDC_MINT, verifiedAt: NOW - 1000, verificationComplete: true,
      mintAuthorityRevokedOrSafe: true, freezeAuthorityRevokedOrSafe: true, topHolderConcentrationPct: 12,
      extensions: { hasPermanentDelegate: false, hasTransferHook: false, hasNonTransferable: false,
        hasUnknownExtension: false }, sellSimulationSucceeded: true },
    mintObservation: { mintAddress: USDC_MINT, commitment: 'finalized', slot: 88, checkedAt: NOW - 4500,
      status: 'MINT_CHECKS_PASSED', program: 'SPL_TOKEN', reasons: [] },
    buy: a, sell: b, buySimulation: simulation(a, NOW - 2000), sellSimulation: simulation(b, NOW - 1500),
    expenses: { baseFeesLamports: '10000', priorityFeesLamports: '5000', jitoTipsLamports: '1000',
      accountSetupLamports: '0', otherCostsLamports: '0' },
  };
}

describe('bounded Jupiter recorded quote parser', () => {
  it('binds exact input, output floor, route topology and observation slot', () => {
    expect(buy()).toMatchObject({ source: 'JUPITER_QUOTE_REHEARSAL', inputMint: WSOL, outputMint: USDC_MINT,
      inputAmount: '1000000', minimumOutputAmount: '9950', contextSlot: 108, poolIds: [POOL] });
    expect(isFreshJupiterQuote(buy(), NOW, slot)).toBe(true);
    expect(minimumRoundTripCost(USDC_MINT, buy(), sell(), '1000000')).toEqual({
      inputLamports: '1000000', minimumQuotedReturnLamports: '985050', routeCostLamports: '14950',
    });
  });
  it.each([
    { swapMode: 'ExactOut' }, { inputMint: OTHER }, { inAmount: 1_000_000 }, { contextSlot: 0 },
    { outAmount: '18446744073709551616' }, { otherAmountThreshold: '9949' },
    { otherAmountThreshold: '10001' }, { swapTransaction: 'not accepted' }, { platformFee: { amount: '1' } },
    { routePlan: [] }, { slippageBps: 51 },
  ])('rejects malformed recorded quote %j', fields => {
    expect(decodeJupiterQuoteObservation(request, {
      ...response(request, '10000', '9950', 108), ...fields,
    }, NOW)).toBeNull();
  });
  it('rejects unsupported split paths, disconnected paths and mismatched amounts', () => {
    const q = response(request, '10000', '9950', 108);
    for (const routePlan of [
      [{ ...q.routePlan[0], percent: 50 }],
      [{ ...q.routePlan[0], swapInfo: { ...q.routePlan[0].swapInfo, inputMint: OTHER } }],
      [{ ...q.routePlan[0], swapInfo: { ...q.routePlan[0].swapInfo, inAmount: '999999' } }],
      [{ ...q.routePlan[0], swapInfo: { ...q.routePlan[0].swapInfo, outAmount: '9999' } }],
      [q.routePlan[0], q.routePlan[0]],
    ]) expect(decodeJupiterQuoteObservation(request, { ...q, routePlan }, NOW)).toBeNull();
  });
  it('rejects expired, future-dated and slot-stale observations', () => {
    expect(isFreshJupiterQuote(buy(), NOW + 1000, slot)).toBe(false);
    expect(isFreshJupiterQuote({ ...buy(), observedAt: NOW + 1 }, NOW, slot)).toBe(false);
    expect(isFreshJupiterQuote(buy(), NOW, 107)).toBe(false);
    expect(isFreshJupiterQuote(buy(), NOW, 141)).toBe(false);
  });
  it('uses exact u64 atomic arithmetic without fabricated price improvement', () => {
    const a = { ...buy(), inputAmount: '18446744073709551615' };
    const b = { ...sell(), outputAmount: '18446744073709551614', minimumOutputAmount: '18446744073709551614' };
    expect(minimumRoundTripCost(USDC_MINT, a, b)?.routeCostLamports).toBe('1');
    expect(minimumRoundTripCost(USDC_MINT, { ...a, inputAmount: '18446744073709551613' }, b)?.routeCostLamports).toBe('0');
    expect(minimumRoundTripCost(USDC_MINT, a, { ...b, inputAmount: '9949' })).toBeNull();
  });
  it('labels current Raydium round trips as indicative only and rejects stale observations', () => {
    const quote = { source: 'RAYDIUM_COMPUTE' as const, mintAddress: USDC_MINT, checkedAt: NOW - 1000,
      completedAt: NOW, buy: buy(), sell: sell() };
    expect(assessIndicativeRoundTrip(quote, USDC_MINT, NOW)).toMatchObject({
      routeCostLamports: '14950', evidence: 'INDICATIVE_ONLY', tradingAuthority: false, allInCostKnown: false,
    });
    expect(assessIndicativeRoundTrip(quote, USDC_MINT, NOW + 29_000)).toBeNull();
    expect(assessIndicativeRoundTrip(quote, OTHER, NOW)).toBeNull();
    expect(assessIndicativeRoundTrip(quote, USDC_MINT, NOW - 1)).toBeNull();
  });
});

describe('FAST offline bundle qualification: no executable authority', () => {
  it('accounts for quote cost, both legs external fees and capital ceiling in exact lamports', () => {
    expect(qualifyFastBundleRehearsal(rehearsal())).toEqual({ source: 'UNAUTHENTICATED_OFFLINE_REHEARSAL',
      tradingAuthority: false, disposition: 'REHEARSAL_QUALIFIED', reason: 'OFFLINE_ONLY_OMS_AND_RELEASE_GATES_REQUIRED',
      estimatedCostLamports: '30950', hypotheticalNetEdgeLamports: '19050' });
    expect(qualifyFastBundleRehearsal({ ...rehearsal(), maxCapitalLamports: '1015999' }).reason).toBe('CAPITAL_CEILING_EXCEEDED');
    expect(qualifyFastBundleRehearsal({ ...rehearsal(), maxRoundTripCostLamports: '30949' }).reason).toBe('ROUND_TRIP_COST_CEILING_EXCEEDED');
    expect(qualifyFastBundleRehearsal({ ...rehearsal(), hypotheticalGrossPnlLamports: '30950' }).reason).toBe('NONPOSITIVE_ROUND_TRIP_NET_EDGE');
  });
  it('requires independently supplied mint and shared FLIN token proof', () => {
    const input = rehearsal();
    expect(qualifyFastBundleRehearsal({ ...input, mintObservation: null }).reason).toBe('FINALIZED_MINT_EVIDENCE_UNVERIFIED');
    expect(qualifyFastBundleRehearsal({ ...input, safety: { ...input.safety!, topHolderConcentrationPct: 26 } }).reason)
      .toBe('CONCENTRATED_OR_UNVERIFIED_HOLDERS');
    expect(qualifyFastBundleRehearsal({ ...input, mintObservation: { ...input.mintObservation!, status: 'BLOCKED' } }).reason)
      .toBe('FINALIZED_MINT_EVIDENCE_UNVERIFIED');
    expect(qualifyFastBundleRehearsal({ ...input, safety: { ...input.safety!, extensions: { ...input.safety!.extensions, hasTransferHook: true } } }).reason)
      .toBe('TOKEN_AUTHORITY_OR_EXTENSION_RISK');
  });
  it('rejects stale/changed route, missing sell quote, wrong size and invalid simulated settlement', () => {
    const input = rehearsal();
    expect(qualifyFastBundleRehearsal({ ...input, sell: null }).reason).toBe('JUPITER_QUOTE_STALE_OR_UNVERIFIED');
    expect(qualifyFastBundleRehearsal({ ...input, plannedLamports: '1000001' }).reason).toBe('ROUND_TRIP_SIZE_OR_ROUTE_MISMATCH');
    for (const fields of [{ quoteDigest: 'old' }, { accountAssertionsPassed: false }, { succeeded: false },
      { inputConsumedAtomic: '9949' }, { outputReceivedAtomic: '985049' },
      { lastValidBlockHeight: 110 }, { observedAt: NOW + 1 }, { slot: 113 }]) {
      expect(qualifyFastBundleRehearsal({ ...input, sellSimulation: { ...input.sellSimulation!, ...fields } }))
        .toMatchObject({ disposition: 'NO_TRADE', reason: 'SIMULATION_OR_ACCOUNT_ASSERTION_FAILED', tradingAuthority: false });
    }
    expect(qualifyFastBundleRehearsal({ ...input, expenses: null }).reason).toBe('COST_EVIDENCE_INCOMPLETE');
    expect(qualifyFastBundleRehearsal({ ...input, expenses: { ...input.expenses!, jitoTipsLamports: '-1' } }).reason)
      .toBe('COST_EVIDENCE_INCOMPLETE');
  });
});

describe('Jito bundle finality rehearsal (including unbundling)', () => {
  const sigs = ['1'.repeat(63) + '2', '1'.repeat(63) + '3'];
  const observations: BundleSignatureObservation[] = sigs.map((signature, transactionIndex) => ({
    signature, status: 'FINALIZED_SUCCESS', slot, transactionIndex, accountEffectsVerified: true,
  }));
  it('observes success only after every signature and account effect is independently finalized in the same slot', () => {
    expect(reconcileJitoBundleRehearsal(sigs, observations, true)).toMatchObject({
      status: 'SUCCESS_OBSERVED', tradingAuthority: false, replacementAuthorized: false, releaseCapitalAuthorized: false,
    });
    expect(reconcileJitoBundleRehearsal(sigs, [...observations].reverse(), true)).toMatchObject({ status: 'SUCCESS_OBSERVED' });
    expect(reconcileJitoBundleRehearsal(sigs, observations, false)).toMatchObject({ status: 'QUARANTINED' });
    expect(reconcileJitoBundleRehearsal(sigs, observations.slice(0, 1), true)).toMatchObject({ status: 'QUARANTINED' });
    expect(reconcileJitoBundleRehearsal([sigs[0], sigs[0]], observations, true)).toMatchObject({ status: 'QUARANTINED' });
  });
  it('quarantines missing signature, provisional finality, mixed effects or unbundled slots, never retries', () => {
    for (const fields of [{ status: 'NOT_FOUND' }, { status: 'CONFIRMED' }, { status: 'FINALIZED_FAILURE' },
      { slot: slot + 1 }, { transactionIndex: 0 }, { transactionIndex: null }, { accountEffectsVerified: false }, { signature: '1'.repeat(63) + '4' }] as Partial<BundleSignatureObservation>[]) {
      expect(reconcileJitoBundleRehearsal(sigs, [observations[0], { ...observations[1], ...fields }], true))
        .toMatchObject({ status: 'QUARANTINED', tradingAuthority: false, replacementAuthorized: false, releaseCapitalAuthorized: false });
    }
    expect(reconcileJitoBundleRehearsal(sigs, observations.map(x => ({ ...x, status: 'FINALIZED_FAILURE' })), true))
      .toMatchObject({ status: 'FAILURE_OBSERVED', replacementAuthorized: false, releaseCapitalAuthorized: false });
  });
});
