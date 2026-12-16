import { describe, expect, it } from 'vitest';
import { compareBundleReplayReports, replayBundleExecution, type BundleReplayPlan } from '../src/lab/eventReplay.js';

const fp = 1_000_000_000n;
const book = (tsMs: number, askFp = 100n * fp, askQtyFp = 10n * fp, bidQtyFp = askQtyFp) => ({
  type: 'BOOK_TICK' as const, venue: 'BINANCE_SPOT' as const, symbol: 'BTCUSDT', tsMs,
  bidFp: askFp - fp, askFp, bidQtyFp, askQtyFp,
});
const options = {
  venue: 'BINANCE_SPOT' as const, symbol: 'BTCUSDT', latencyMs: 10, maxWaitMs: 10,
  feeBps: 10, slippageBps: 100, allowPartial: true,
};
const buy = (legId: string, qtyFp = fp) => ({ legId, side: 'buy' as const, qtyFp });
const sell = (legId: string, qtyFp = fp) => ({ legId, side: 'sell' as const, qtyFp });
const plan = (bundleId: string, decisionTsMs: number, legs: BundleReplayPlan['legs'] = [buy('a')]) => ({ bundleId, decisionTsMs, legs });

describe('fixed-cohort bundle execution replay', () => {
  it('observes aggregate bundle legs against shared side depth; accounts for partial and rejected quantity exactly once', async () => {
    const cohort = [
      plan('bundle1', 100, [buy('a', 2n * fp), buy('b', 2n * fp), sell('c', 2n * fp)]),
      plan('bundle2', 100, [buy('d')]),
    ];
    const rows = [book(100), book(110, 110n * fp, 2_500_000_000n, fp), book(110, 110n * fp), book(120)];
    const report = await replayBundleExecution(rows, options, cohort);
    expect(await replayBundleExecution(rows, options, cohort)).toEqual(report);
    expect(report).toMatchObject({
      evidence: 'RESEARCH_UNVERIFIED_TAPE', tradingAuthority: false, probes: 4,
      statuses: { OBSERVED: 1, PARTIALLY_OBSERVED: 2, INSUFFICIENT_DEPTH: 1, EXPIRED: 0, END_OF_TAPE: 0, DECISION_BOOK_MISSING: 0 },
      bundles: { fullyObserved: 0, partiallyObserved: 1, noneObserved: 1 },
    });
    expect(report.legs[0]).toMatchObject({
      requestedQtyFp: 2n * fp, filledQtyFp: 2n * fp, remainingQtyFp: 0n,
      decisionTsMs: 100, dueTsMs: 110, observedTsMs: 110,
      decisionPriceFp: 100n * fp, arrivalPriceFp: 110n * fp, simulatedPriceFp: 111_100_000_000n,
      marketMoveQuoteFp: 20n * fp, slippageQuoteFp: 2_200_000_000n,
      feeQuoteFp: 222_200_000n, shortfallQuoteFp: 22_422_200_000n,
    });
    expect(report.legs[1]).toMatchObject({
      status: 'PARTIALLY_OBSERVED', filledQtyFp: fp / 2n, remainingQtyFp: 3n * fp / 2n,
      marketMoveQuoteFp: 5n * fp, slippageQuoteFp: 550_000_000n,
      feeQuoteFp: 55_550_000n, shortfallQuoteFp: 5_605_550_000n,
    });
    // Sell benchmark is the decision bid, not the ask. Favorable market movement remains distinct from adverse execution cost.
    expect(report.legs[2]).toMatchObject({
      status: 'PARTIALLY_OBSERVED', filledQtyFp: fp, remainingQtyFp: fp,
      decisionPriceFp: 99n * fp, arrivalPriceFp: 109n * fp, simulatedPriceFp: 107_910_000_000n,
      marketMoveQuoteFp: -10n * fp, slippageQuoteFp: 1_090_000_000n,
      feeQuoteFp: 107_910_000n, shortfallQuoteFp: -8_802_090_000n,
    });
    expect(report.legs[3]).toMatchObject({
      status: 'INSUFFICIENT_DEPTH', filledQtyFp: 0n, remainingQtyFp: fp,
      arrivalPriceFp: 110n * fp, simulatedPriceFp: null, feeQuoteFp: null, shortfallQuoteFp: null,
    });
    expect(report.observedFeesQuoteFp).toBe(385_660_000n);
    expect(report.observedShortfallQuoteFp).toBe(19_225_660_000n);
  });

  it('can require all of a leg to fit without consuming partial depth or implying all-bundle atomicity', async () => {
    const report = await replayBundleExecution([book(100), book(110, 100n * fp, fp)], { ...options, allowPartial: false }, [
      plan('b', 100, [buy('tooLarge', 2n * fp), buy('fits')]),
    ]);
    expect(report.legs.map(l => l.status)).toEqual(['INSUFFICIENT_DEPTH', 'OBSERVED']);
    expect(report.bundles.partiallyObserved).toBe(1);
  });

  it('retains unresolved/missing outcomes and never substitutes a future book or fictitious settlement', async () => {
    const unrelated = { ...book(120), symbol: 'ETHUSDT' };
    const report = await replayBundleExecution([book(90), book(100), unrelated, book(121), book(200)], options, [
      plan('expires', 100), plan('missing', 105), plan('unresolved', 200), plan('earlier', 90),
    ]);
    expect(report.legs.map(l => l.status)).toEqual(['EXPIRED', 'DECISION_BOOK_MISSING', 'END_OF_TAPE', 'OBSERVED']);
    expect(report.legs.slice(0, 3).every(l => l.filledQtyFp === 0n && l.remainingQtyFp === fp &&
      l.simulatedPriceFp === null && l.feeQuoteFp === null && l.shortfallQuoteFp === null)).toBe(true);
    expect(report.unresolvedLegs).toBe(2);
    expect(report.rejectedLegs).toBe(1);
    expect(report.legs[1].decisionPriceFp).toBeNull();
    expect(report.legs[3].observedTsMs).toBe(100);
  });

  it('refuses to label fewer observed fills as improved execution; compares only matched complete legs on same tape', async () => {
    const rows = [book(100), book(110, 100n * fp, 2n * fp), book(120, 105n * fp, fp)];
    const cohort = [plan('b', 100, [buy('a'), buy('b')])];
    const baseline = await replayBundleExecution(rows, options, cohort);
    const slower = await replayBundleExecution(rows, { ...options, latencyMs: 20, feeBps: 0 }, cohort);
    const comparison = compareBundleReplayReports(baseline, slower);
    expect(comparison).toMatchObject({
      evidence: 'MATCHED_RESEARCH_EXECUTION_COST_ONLY', tradingAuthority: false, matchedFullyObservedLegs: 1,
      excludedLegs: 1, entireCohortObserved: false,
      baselineShortfallQuoteFp: 1_101_000_000n, candidateShortfallQuoteFp: 6_050_000_000n,
      shortfallDeltaQuoteFp: 4_949_000_000n,
    });
    const cheaper = await replayBundleExecution(rows, { ...options, feeBps: 0 }, cohort);
    expect(compareBundleReplayReports(baseline, cheaper)).toMatchObject({
      matchedFullyObservedLegs: 2, entireCohortObserved: true, shortfallDeltaQuoteFp: -202_000_000n,
    });

    const missingAll = await replayBundleExecution(rows, { ...options, latencyMs: 100 }, cohort);
    expect(compareBundleReplayReports(baseline, missingAll)).toMatchObject({
      matchedFullyObservedLegs: 0, excludedLegs: 2, baselineShortfallQuoteFp: null, candidateShortfallQuoteFp: null,
      shortfallDeltaQuoteFp: null,
    });
    const changedTape = await replayBundleExecution([...rows, book(130)], options, cohort);
    const changedCohort = await replayBundleExecution(rows, options, [plan('b', 100, [buy('b'), buy('a')])]);
    expect(() => compareBundleReplayReports(baseline, changedTape)).toThrow('INCOMPARABLE_BUNDLE_REPLAY_COHORT');
    expect(() => compareBundleReplayReports(baseline, changedCohort)).toThrow('INCOMPARABLE_BUNDLE_REPLAY_COHORT');
  });

  it('rejects duplicate intent identities, invalid quantities, oversized bundles, stale clocks and malformed books', async () => {
    await expect(replayBundleExecution([], options, [plan('b', 100), plan('b', 200)])).rejects.toThrow('INVALID_BUNDLE_REPLAY_PLAN');
    await expect(replayBundleExecution([], options, [plan('b', 100, [buy('a'), buy('a')])])).rejects.toThrow('INVALID_BUNDLE_REPLAY_LEG');
    await expect(replayBundleExecution([], options, [plan('b', 100, [buy('a', 0n)])])).rejects.toThrow('INVALID_BUNDLE_REPLAY_LEG');
    await expect(replayBundleExecution([], options, [plan('b', 100, Array.from({ length: 6 }, (_, i) => buy('a' + i)))])).rejects.toThrow('INVALID_BUNDLE_REPLAY_PLAN');
    await expect(replayBundleExecution([book(100), book(99)], options, [plan('b', 100)])).rejects.toThrow('REPLAY_NON_MONOTONIC');
    await expect(replayBundleExecution([book(100, 100n * fp, -1n)], options, [plan('b', 100)])).rejects.toThrow('REPLAY_INVALID_BOOK');
    await expect(replayBundleExecution([], options, [])).rejects.toThrow('INVALID_BUNDLE_REPLAY_COHORT');
  });
});

describe('bundle replay cohort stability', () => {
  it('copies the decision cohort and policy before the asynchronous tape can alter them', async () => {
    const mutableOptions = { ...options };
    const legs = [buy('a')];
    const mutableCohort = [plan('bundle', 100, legs)];
    async function* tape() {
      mutableOptions.feeBps = 10_000;
      legs[0].qtyFp = 100n * fp;
      mutableCohort[0].decisionTsMs = 123;
      yield book(100);
      yield book(110);
    }
    const report = await replayBundleExecution(tape(), mutableOptions, mutableCohort);
    const expected = await replayBundleExecution([book(100), book(110)], options, [plan('bundle', 100)]);
    expect(report).toEqual(expected);
    expect(Object.isFrozen(report.legs[0])).toBe(true);
    expect(Object.isFrozen(report)).toBe(true);
  });
});
