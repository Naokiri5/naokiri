import { describe, expect, it } from 'vitest';
import { rehearseDeepFuturesEntry, rehearseDeepReduceOnlyExit,
  type DeepFuturesRehearsalInput, type DeepReduceOnlyRehearsalInput } from '../src/lab/deepBundleRehearsal.js';
import { replayBookProbes } from '../src/lab/eventReplay.js';
import type { HistoricalEvent } from '../src/lab/tape-reader.js';

const NOW = Date.UTC(2026, 10, 23, 13);
const entry = (side: 'LONG' | 'SHORT' = 'LONG'): DeepFuturesRehearsalInput => ({
  bundle: {
    bundleId: 'B1', thesisLineageId: 'T1', strategyId: 'S1', symbol: 'BTCUSDT', side,
    plannedNotionalUsd: 360, aggregateRiskCapUsd: 45, currentOpenRiskUsd: 0,
    legs: [
      { legId: 'A', weight: 2 / 3, maxNotionalUsd: 240, maxRiskUsd: 30, state: 'PLANNED' },
      { legId: 'B', weight: 1 / 3, maxNotionalUsd: 120, maxRiskUsd: 15, state: 'PLANNED' },
    ],
  },
  legs: [{ legId: 'A', quantity: 2, stopPrice: side === 'LONG' ? 95 : 104 },
    { legId: 'B', quantity: 1, stopPrice: side === 'LONG' ? 96 : 105 }],
  now: NOW,
  market: { venue: 'BINANCE_FUTURES', symbol: 'BTCUSDT', contract: 'LINEAR_USDT', marginMode: 'ISOLATED',
    markPrice: 100, markObservedAt: NOW, book: { ts: NOW, asks: [[100,1],[101,10]], bids: [[99,1],[98,10]] } },
  tierEvidence: { symbol: 'BTCUSDT', observedAt: NOW, tiers: [
    { notionalCeilingUsd: 250, maxLeverage: 20, maintenanceMarginRate: 0.005 },
    { notionalCeilingUsd: 1_000, maxLeverage: 10, maintenanceMarginRate: 0.01 },
  ] },
  availableCollateralUsd: 150, isolatedCollateralUsd: 100, leverage: 5,
  feeRate: 0.001, maximumFundingDebitRatePerPeriod: 0.001, fundingPeriods: 2,
  additionalAdverseGapRate: 0.01, minimumMarginBufferRate: 0.03,
});
const exit = (side: 'LONG'|'SHORT' = 'LONG'): DeepReduceOnlyRehearsalInput => ({ side,
  settledEntryQuantity: '0.3', settledExitQuantity: '0.1', outstandingExitQuantity: '0.08',
  requestedExitQuantity: '0.299', lotStep: '0.01', settledAverageEntryPrice: 100,
  settledEntryFeesUsd: 0.2, settledExitFills: [{ fillId: 'F1', quantity: '0.1', fillPrice: side === 'LONG' ? 120 : 80, feeUsd: 0.1 }],
  settledNetFundingDebitUsd: 0.2,
  remainingFundingDebitReserveUsd: 0.1, expectedExitFeeRate: 0.01,
  ledgerReconciled: true, reconciledAt: NOW, now: NOW, reduceOnlySupported: true,
});

describe('DEEP isolated same-symbol futures stress research', () => {
  it('walks aggregate entry and exit depth once, reserves costs and charges every leg under one stress', () => {
    const r = rehearseDeepFuturesEntry(entry());
    expect(r).toMatchObject({ verdict: 'RESEARCH_REVIEW_ONLY', problems: [], tradingAuthority: false });
    expect(r.metrics).toMatchObject({ totalQuantity: 3, entryPrice: 101, entryNotionalUsd: 303, marginTierCeilingUsd: 1000 });
    const m = r.metrics!;
    // independent calculation: 3 x (101 - 95*0.99), plus 303*(2 entry/exit fees + 2 funding periods)*0.001
    expect(m.stressedPrice).toBeCloseTo(94.05, 10);
    expect(m.initialMarginUsd).toBeCloseTo(60.6, 10);
    expect(m.feeReserveUsd).toBeCloseTo(0.606, 10);
    expect(m.fundingReserveUsd).toBeCloseTo(0.606, 10);
    expect(m.stressedLossUsd).toBeCloseTo(22.062, 10);
    expect(m.legRisk.map(l => l.stressedLossUsd)).toEqual([expect.closeTo(14.708, 9),expect.closeTo(7.354, 9)]);
    expect(m.marginHeadroomUsd).toBeCloseTo(100 - 22.062 - 3.03 - 9.09, 10);
    expect(rehearseDeepFuturesEntry(entry())).toEqual(r);
  });
  it('stresses shorts upward and uses the larger adverse notional for the entire margin tier', () => {
    const r = rehearseDeepFuturesEntry(entry('SHORT'));
    expect(r.verdict).toBe('RESEARCH_REVIEW_ONLY');
    expect(r.metrics!.entryPrice).toBe(98);
    expect(r.metrics!.stressedPrice).toBeCloseTo(106.05, 10);
    expect(r.metrics!.stressedLossUsd).toBeCloseTo(3 * 8.05 + 318.15 * 0.004, 10);
    expect(r.metrics!.maintenanceMarginUsd).toBeCloseTo(318.15 * 0.01, 10);
    expect(r.metrics!.initialMarginUsd).toBeCloseTo(318.15 / 5, 10);
  });
  it('rejects legs that each fit but collectively cannot enter or exit the displayed depth', () => {
    const i = entry(); i.market.book.asks = [[100,2]];
    expect(rehearseDeepFuturesEntry(i).problems).toContain('INSUFFICIENT_AGGREGATE_EXECUTABLE_DEPTH');
    const j = entry(); j.market.book.bids = [[99,2]];
    expect(rehearseDeepFuturesEntry(j).problems).toContain('INSUFFICIENT_AGGREGATE_EXECUTABLE_DEPTH');
  });
  it('rejects insufficient stress cap, initial margin, maintenance buffer and stressed leverage', () => {
    const i = entry(); i.bundle.aggregateRiskCapUsd = 15; i.bundle.legs[0].maxRiskUsd = 10; i.bundle.legs[1].maxRiskUsd = 5;
    i.leverage = 11; i.isolatedCollateralUsd = 25;
    expect(rehearseDeepFuturesEntry(i).problems).toEqual(expect.arrayContaining([
      'BUNDLE_STRESS_RISK_CAP_EXCEEDED', 'LEG_STRESS_RISK_CAP_EXCEEDED:A', 'LEG_STRESS_RISK_CAP_EXCEEDED:B',
      'LEVERAGE_EXCEEDS_STRESSED_TIER', 'INSUFFICIENT_INITIAL_MARGIN_AND_COST_RESERVE', 'INSUFFICIENT_STRESSED_MAINTENANCE_BUFFER',
    ]));
    const s = entry('SHORT'); s.tierEvidence.tiers = [{ notionalCeilingUsd: 300, maxLeverage: 20, maintenanceMarginRate: 0.005 }];
    expect(rehearseDeepFuturesEntry(s).problems).toContain('MARGIN_TIER_DOES_NOT_COVER_STRESS');
  });
  it.each([
    [(i: DeepFuturesRehearsalInput) => { i.market.markObservedAt = NOW + 1; }, 'STALE_OR_INVALID_MARK_BOOK_OR_TIER'],
    [(i: DeepFuturesRehearsalInput) => { i.market.book.ts = NOW - 31_000; }, 'STALE_OR_INVALID_MARK_BOOK_OR_TIER'],
    [(i: DeepFuturesRehearsalInput) => { i.tierEvidence.observedAt = NOW - 31_000; }, 'STALE_OR_INVALID_MARK_BOOK_OR_TIER'],
    [(i: DeepFuturesRehearsalInput) => { i.tierEvidence.symbol = 'ETHUSDT'; }, 'UNSUPPORTED_OR_MISMATCHED_MARGIN_MODEL'],
    [(i: DeepFuturesRehearsalInput) => { i.maximumFundingDebitRatePerPeriod = -0.01; }, 'INVALID_COLLATERAL_OR_COST_ASSUMPTION'],
    [(i: DeepFuturesRehearsalInput) => { i.legs = [{legId:'A',quantity:3,stopPrice:95},{legId:'A',quantity:1,stopPrice:95}]; }, 'INVALID_REHEARSAL_LEGS'],
    [(i: DeepFuturesRehearsalInput) => { i.bundle.legs[0].state = 'PARTIALLY_FILLED'; }, 'EXISTING_OR_PENDING_EXPOSURE_REQUIRES_RECONCILIATION'],
    [(i: DeepFuturesRehearsalInput) => { i.legs = [{legId:'A',quantity:2,stopPrice:100},{legId:'B',quantity:1,stopPrice:95}]; }, 'STOP_NOT_ADVERSE_TO_ENTRY_AND_MARK'],
    [(i: DeepFuturesRehearsalInput) => { i.tierEvidence.tiers = [...i.tierEvidence.tiers].reverse(); }, 'INVALID_MARGIN_TIERS'],
  ] as const)('fails closed on invalid assumptions %s', (modify, problem) => {
    const i = entry(); modify(i);
    expect(rehearseDeepFuturesEntry(i)).toMatchObject({ verdict: 'REJECT_REHEARSAL', problems: expect.arrayContaining([problem]), tradingAuthority: false });
  });
});

describe('DEEP partial-exit protection research', () => {
  it('floor-sizes from exact settled residual and outstanding exit quantities, never reverses or fabricates a fill', () => {
    const r = rehearseDeepReduceOnlyExit(exit());
    expect(r).toMatchObject({ status: 'RESEARCH_REVIEW_ONLY', maxAdditionalExitQuantity: '0.12',
      proposedExitQuantity: '0.12', exitSide: 'SELL', tradingAuthority: false });
    expect(rehearseDeepReduceOnlyExit({ ...exit(), requestedExitQuantity: '0.037' }).proposedExitQuantity).toBe('0.03');
    expect(rehearseDeepReduceOnlyExit({ ...exit(), outstandingExitQuantity: '0.2' }).status).toBe('BLOCKED');
    expect(rehearseDeepReduceOnlyExit({ ...exit(), outstandingExitQuantity: '0.200000000000000001' }).status).toBe('BLOCKED');
  });
  it('calculates final residual net breakeven after partial realized gross PnL, fees and funding', () => {
    const l = rehearseDeepReduceOnlyExit(exit());
    const s = rehearseDeepReduceOnlyExit(exit('SHORT'));
    // 0 = $2 realized gross + 0.2 * direction * (exit - 100) - $0.6 costs - 0.2 * exit * 0.01
    expect(l.netBreakevenPrice).toBeCloseTo(18.6 / 0.198, 10);
    expect(s.netBreakevenPrice).toBeCloseTo(21.4 / 0.202, 10);
    expect(s.exitSide).toBe('BUY');
    expect(rehearseDeepReduceOnlyExit({ ...exit(), settledExitFills: [{fillId:'F1',quantity:'0.1',fillPrice:1100,feeUsd:0.1}] }).breakevenStatus).toBe('NO_POSITIVE_BREAKEVEN_NEEDED');
    expect(rehearseDeepReduceOnlyExit({ ...exit('SHORT'), settledExitFills: [{fillId:'F1',quantity:'0.1',fillPrice:1100,feeUsd:0.1}] }).breakevenStatus).toBe('NO_POSITIVE_BREAKEVEN_POSSIBLE');
  });
  it('requires unique settled receipts with exactly reconciled aggregate quantity', () => {
    const i = exit();
    expect(rehearseDeepReduceOnlyExit({ ...i, settledExitFills: [] }).reason).toBe('INVALID_SETTLED_EXIT_RECEIPTS');
    expect(rehearseDeepReduceOnlyExit({ ...i, settledExitFills: [{...i.settledExitFills[0],quantity:'0.05'},{...i.settledExitFills[0],quantity:'0.05'}] }).reason).toBe('INVALID_SETTLED_EXIT_RECEIPTS');
    expect(rehearseDeepReduceOnlyExit(i)).toMatchObject({ settledGrossExitPnlUsd: 2, settledFeesUsd: expect.closeTo(0.3,10) });
  });
  it.each([
    { ledgerReconciled: false }, { reduceOnlySupported: false }, { settledEntryFeesUsd: -1 },
    { settledExitQuantity: '0.4' }, { requestedExitQuantity: '0.0001' }, { lotStep: '0' },
    { settledExitQuantity: '0' }, { reconciledAt: NOW + 1 }, { reconciledAt: NOW - 31_000 }, { settledAverageEntryPrice: Number.NaN },
  ])('blocks unsafe or unproven quantities and costs %s', patch => {
    expect(rehearseDeepReduceOnlyExit({ ...exit(), ...patch })).toMatchObject({ status: 'BLOCKED',
      maxAdditionalExitQuantity: '0', proposedExitQuantity: '0', netBreakevenPrice: null, tradingAuthority: false });
  });
});

describe('DEEP bundle research through existing causal book replay', () => {
  it('admits only fresh synthetic risk rehearsals, observes later depth, and reproduces the result without granting authority', async () => {
    const FP = 1_000_000_000n;
    const b = (tsMs: number, quantity: bigint): HistoricalEvent => ({ type: 'BOOK_TICK', venue: 'BINANCE_FUTURES',
      symbol: 'BTCUSDT', tsMs, bidFp: 99n * FP, askFp: 100n * FP, bidQtyFp: quantity, askQtyFp: quantity });
    const tape = [b(NOW, 3n * FP), b(NOW + 10, FP), b(NOW + 20, 3n * FP), b(NOW + 30, 3n * FP)];
    const run = () => replayBookProbes(tape, { venue: 'BINANCE_FUTURES', symbol: 'BTCUSDT', latencyMs: 10,
      maxWaitMs: 10, feeBps: 10, slippageBps: 5 }, (event) => {
      const input = entry();
      // Synthetic mark/tier assumptions, NOT historical certified venue margin data. Use only this event's depth.
      input.now = event.tsMs;
      input.market.markObservedAt = event.tsMs;
      input.market.book = { ts: event.tsMs,
        bids: [[Number(event.bidFp) / 1e9, Number(event.bidQtyFp) / 1e9]],
        asks: [[Number(event.askFp) / 1e9, Number(event.askQtyFp) / 1e9]] };
      const decision = rehearseDeepFuturesEntry(input);
      return decision.verdict === 'RESEARCH_REVIEW_ONLY' ? { side: 'buy', qtyFp: 3n * FP } : null;
    });
    const r = await run();
    expect(r).toMatchObject({ probes: 3, insufficient: 1, observed: 1, endOfTape: 1,
      tradingAuthority: false, evidence: 'RESEARCH_UNVERIFIED_TAPE' });
    expect(await run()).toEqual(r);
  });
});
