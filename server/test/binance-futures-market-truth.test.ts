import { afterEach, describe, expect, it, vi } from 'vitest';
import { FuturesMarketTruthWindow, observeFuturesTruth, sampleFuturesMarketTruth } from '../src/providers/binanceFuturesMarketTruth.js';
import { DEEP_TRADE_BARS, FP_SCALE, TradeBarBuilder, type TradeEvent } from '../src/market/tradeBars.js';
import { ObservedFlowProfile, observedDepth } from '../src/market/orderFlow.js';
import { projectOrderFlowEvidence } from '../src/market/orderFlowEvidence.js';

const T = Date.UTC(2026, 10, 30, 12);
const snap = (at = T + 100, over: Record<string, unknown> = {}) => ({
  lastUpdateId: 100, E: at, T: at, bids: [['100.0', '2'], ['99', '3']], asks: [['101', '2'], ['102', '3']], ...over,
});
const depth = (id: number, at: number, over: Record<string, unknown> = {}) => ({
  e: 'depthUpdate', s: 'BTCUSDT', E: at, T: at, U: id, u: id, pu: id - 1, b: [], a: [], ...over,
});
const trade = (id: number, at: number, over: Record<string, unknown> = {}) => ({
  e: 'aggTrade', s: 'BTCUSDT', E: at, T: at, a: id, f: id, l: id, p: '100.2', q: '2', m: false, ...over,
});
function bridged() {
  const w = new FuturesMarketTruthWindow('BTCUSDT', T);
  // Buffered frames older than the snapshot may be discarded. First accepted frame bridges it.
  w.depth(depth(98, T + 20), T + 20);
  w.depth(depth(100, T + 40, { b: [['100.00', '0']], a: [['999', '0']] }), T + 40);
  w.snapshot(snap(), T + 100);
  w.depth(depth(101, T + 200, { b: [['99.50', '1']] }), T + 200);
  return w;
}
describe('USD-M market truth sample', () => {
  afterEach(() => vi.useRealTimers());
  it('bridges the snapshot, applies absolute levels and produces exact finalized order-flow bars', () => {
    const w = bridged();
    w.trade(trade(1, T + 1_100), T + 1_100);
    w.trade(trade(2, T + 2_100, { q: '2.000000001' }), T + 2_100);
    w.trade(trade(3, T + 2_200, { m: true, q: '1.0000000000' }), T + 2_200);
    w.trade(trade(4, T + 3_200), T + 3_200);
    w.depth(depth(102, T + 4_200, { a: [['101.00', '0'], ['101.25', '1']] }), T + 4_200);
    w.trade(trade(5, T + 5_100), T + 5_100);
    const result = w.finish(T + 5_500);
    expect(result).toMatchObject({ status: 'OBSERVED', tradingAuthority: false, symbol: 'BTCUSDT',
      observedAt: T + 5_500, expiresAt: T + 7_200,
      evidence: { lastUpdateId: 102, depthEvents: 3, tradeEvents: 5,
        bestBidFp: (99n * FP_SCALE + FP_SCALE / 2n).toString(),
        bestAskFp: (101n * FP_SCALE + FP_SCALE / 4n).toString(),
        bars: [{ startMs: T + 2_000, endMs: T + 3_000, trades: 2,
          buyBaseFp: '2000000001', sellBaseFp: '1000000000', deltaBaseFp: '1000000001' }] } });
    expect(result.evidence?.flow).toEqual({
      barCount: 1, coveredSeconds: 1, firstBarStartMs: T + 2_000, lastBarEndMs: T + 3_000,
      aggregatePrints: 2, buyBaseFp: '2000000001', sellBaseFp: '1000000000', deltaBaseFp: '1000000001',
      profileStatus: 'OBSERVED', pointOfControlPriceFp: '100200000000',
      levels: [{ priceFp: '100200000000', buyBaseFp: '2000000001', sellBaseFp: '1000000000',
        deltaBaseFp: '1000000001', aggregatePrints: 2 }],
    });
    expect(result.evidence?.depth).toMatchObject({
      levelLimit: 10, bidLevels: 2, askLevels: 2, trackedBidLevels: 2, trackedAskLevels: 2,
      bidBaseFp: '4000000000', askBaseFp: '4000000000', imbalanceBps: 0, micropriceFp: '100375000000',
    });
    expect(() => JSON.stringify(result)).not.toThrow();
  });
  it('orders same-millisecond trades by numeric venue sequence across digit boundaries', () => {
    const w = bridged();
    w.trade(trade(8, T + 1_100), T + 1_100);
    w.trade(trade(9, T + 2_100, { p: '100' }), T + 2_100);
    w.trade(trade(10, T + 2_100, { p: '102' }), T + 2_100);
    w.trade(trade(11, T + 3_200), T + 3_200);
    w.depth(depth(102, T + 4_200), T + 4_200);
    w.trade(trade(12, T + 5_100), T + 5_100);
    expect(w.finish(T + 5_500)).toMatchObject({ status: 'OBSERVED', tradingAuthority: false,
      evidence: { bars: [{ startMs: T + 2_000, trades: 2, openFp: '100000000000',
        closeFp: '102000000000', lowFp: '100000000000', highFp: '102000000000', vwapFp: '101000000000' }] } });
  });
  it('aggregates multiple exact prices over only covered finalized seconds with deterministic lower-price POC ties', () => {
    const w = bridged();
    w.trade(trade(1, T + 1_100, { p: '88', q: '1000' }), T + 1_100); // partial first second
    w.trade(trade(2, T + 2_100, { p: '102', q: '3' }), T + 2_100);
    w.trade(trade(3, T + 2_200, { p: '100', q: '2', m: true }), T + 2_200);
    w.trade(trade(4, T + 2_300, { p: '100', q: '1' }), T + 2_300);
    w.trade(trade(5, T + 3_200, { p: '888', q: '1000' }), T + 3_200); // not yet final
    w.depth(depth(102, T + 4_200), T + 4_200);
    w.trade(trade(6, T + 5_100), T + 5_100);
    expect(w.finish(T + 5_500).evidence?.flow).toMatchObject({
      coveredSeconds: 1, aggregatePrints: 3, buyBaseFp: '4000000000', sellBaseFp: '2000000000',
      deltaBaseFp: '2000000000', pointOfControlPriceFp: '100000000000', levels: [
        { priceFp: '100000000000', buyBaseFp: '1000000000', sellBaseFp: '2000000000', deltaBaseFp: '-1000000000' },
        { priceFp: '102000000000', buyBaseFp: '3000000000', sellBaseFp: '0', deltaBaseFp: '3000000000' },
      ],
    });
  });
  it('withholds the footprint on the bounded price-time level cap without altering canonical delta', () => {
    const w = bridged();
    w.trade(trade(1, T + 1_100), T + 1_100);
    for (let i = 0; i < 257; i++) w.trade(trade(i + 2, T + 2_100, { p: String(100 + i), q: '1' }), T + 2_100);
    w.depth(depth(102, T + 4_200), T + 4_200);
    w.trade(trade(259, T + 5_100), T + 5_100);
    expect(w.finish(T + 5_500)).toMatchObject({ status: 'OBSERVED', tradingAuthority: false,
      evidence: { flow: { profileStatus: 'LEVEL_LIMIT', levels: null, pointOfControlPriceFp: null,
        aggregatePrints: 257, buyBaseFp: '257000000000', sellBaseFp: '0', deltaBaseFp: '257000000000' } } });
    expect(projectOrderFlowEvidence('BTCUSDT', w.finish(T + 5_500), T + 5_500)).toMatchObject({
      status: 'WARMING_UP', reasons: ['LEVEL_LIMIT'], microstructure: { tape: null },
    });
  });
  it('retains the finalized footprint when unpublished edge seconds exceed the cap', () => {
    const w = bridged();
    for (let i = 0; i < 257; i++) w.trade(trade(i + 1, T + 1_100, { p: String(100 + i) }), T + 1_100);
    w.trade(trade(258, T + 2_100, { p: '100', q: '3' }), T + 2_100);
    w.depth(depth(102, T + 4_200), T + 4_200);
    for (let i = 0; i < 257; i++) w.trade(trade(i + 259, T + 5_100, { p: String(100 + i) }), T + 5_100);
    expect(w.finish(T + 5_500).evidence?.flow).toMatchObject({
      profileStatus: 'OBSERVED', pointOfControlPriceFp: '100000000000', barCount: 1, aggregatePrints: 1,
      levels: [{ priceFp: '100000000000', buyBaseFp: '3000000000', sellBaseFp: '0' }],
    });
  });
  it('replays S51 from normalized inputs with exact sample CVD and deterministic value-area ties', () => {
    function observe(alias = false, changed = false) {
      const w = new FuturesMarketTruthWindow('BTCUSDT', T);
      const bids = alias ? [['99.0', '3.0'], ['100.0', '2.000']] : [['100', '2'], ['99', '3']];
      w.depth(depth(100, T + 40), T + 40);
      w.snapshot(snap(T + 100, { bids }), T + 100);
      w.depth(depth(101, T + 200), T + 200);
      w.trade(trade(1, T + 1_100, { q: changed ? '7' : '2' }), T + 1_100);
      w.trade(trade(2, T + 2_100, { p: '99', q: '2' }), T + 2_100);
      w.trade(trade(3, T + 2_200, { p: '100', q: '3' }), T + 2_200);
      w.trade(trade(4, T + 3_200, { p: '101', q: '2', m: true }), T + 3_200);
      w.depth(depth(102, T + 4_200), T + 4_200);
      w.trade(trade(5, T + 5_100), T + 5_100);
      return w.finish(T + 6_300);
    }
    const result = observe();
    const signal = projectOrderFlowEvidence('BTCUSDT', result, T + 6_300);
    expect(signal).toMatchObject({
      skillId: 'S51', status: 'READY', venueId: 'binance-usdm', stance: 'ABSTAIN', financialAuthority: false,
      observedAt: T + 6_300, expiresAt: T + 7_200,
      integrity: { sequenceVerified: true, oldestSourceAt: T + 4_200, coverage: 1, coveredSeconds: 2, finalizedSeconds: 2,
        sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      features: { deltaBaseFp: '3000000000', sampleCvd: [
        { startMs: T + 2_000, endMs: T + 3_000, cumulativeDeltaFp: '5000000000' },
        { startMs: T + 3_000, endMs: T + 4_000, cumulativeDeltaFp: '3000000000' },
      ], valueArea: { lowPriceFp: '99000000000', highPriceFp: '100000000000' } },
    });
    expect(projectOrderFlowEvidence('BTCUSDT', observe(true), T + 6_300)).toEqual(signal);
    const changed = projectOrderFlowEvidence('BTCUSDT', observe(false, true), T + 6_300);
    expect(changed.features).toEqual(signal.features);
    expect(changed.integrity.sourceDigest).not.toBe(signal.integrity.sourceDigest);
    expect(projectOrderFlowEvidence('BTCUSDT', result, T + 7_200)).toMatchObject({ status: 'STALE', features: null });
    expect(projectOrderFlowEvidence('BTCUSDT', result, T + 6_299)).toMatchObject({ status: 'STALE', features: null });
    expect(projectOrderFlowEvidence('ETHUSDT', result, T + 6_300)).toMatchObject({ status: 'UNAVAILABLE', features: null });
    const corrupt = structuredClone(result);
    (corrupt.evidence!.bars[0] as { deltaBaseFp: string }).deltaBaseFp = '1.5';
    expect(() => projectOrderFlowEvidence('BTCUSDT', corrupt, T + 6_300)).not.toThrow();
    expect(projectOrderFlowEvidence('BTCUSDT', corrupt, T + 6_300)).toMatchObject({
      status: 'UNAVAILABLE', reasons: ['PROJECTION_ERROR'], stance: 'ABSTAIN', features: null, financialAuthority: false,
    });
  });
  it('reports conservative coverage and abstains when a finalized second has no independently observed prints', () => {
    const w = bridged();
    w.trade(trade(1, T + 1_100), T + 1_100);
    w.trade(trade(2, T + 2_100), T + 2_100);
    w.depth(depth(102, T + 4_200), T + 4_200);
    w.trade(trade(3, T + 5_100), T + 5_100);
    expect(projectOrderFlowEvidence('BTCUSDT', w.finish(T + 6_300), T + 6_300)).toMatchObject({
      status: 'WARMING_UP', stance: 'ABSTAIN', reasons: ['INCOMPLETE_FINALIZED_COVERAGE'],
      integrity: { coverage: 0.5, coveredSeconds: 1, finalizedSeconds: 2 },
      features: { sampleCvd: null, valueArea: null },
      microstructure: { tape: null, unavailableReasons: expect.arrayContaining(['INCOMPLETE_FINALIZED_TAPE']) },
    });
    w.depth(depth(104, T + 6_400), T + 6_400);
    expect(projectOrderFlowEvidence('BTCUSDT', w.finish(T + 6_400), T + 6_400)).toMatchObject({
      status: 'GAP', reasons: ['DEPTH_SEQUENCE_GAP'], stance: 'ABSTAIN', features: null, microstructure: null,
      integrity: { sequenceVerified: false, coverage: 0, sourceDigest: null },
    });
  });
  it('projects SMC observations from the same exact bounded sample without asserting missing history', () => {
    const w = bridged();
    w.trade(trade(1, T + 1_100, { q: '1000' }), T + 1_100); // excluded unanchored second
    w.trade(trade(2, T + 2_100, { q: '2.000000001' }), T + 2_100);
    w.trade(trade(3, T + 2_200, { q: '1', m: true }), T + 2_200);
    w.depth(depth(102, T + 4_200), T + 4_200);
    w.trade(trade(4, T + 5_100), T + 5_100);
    const sample = w.finish(T + 5_500);
    const signal = projectOrderFlowEvidence('BTCUSDT', sample, T + 5_700);
    expect(signal).toMatchObject({
      status: 'READY', stance: 'ABSTAIN', financialAuthority: false,
      microstructure: {
        scope: 'BOUNDED_USDM_RESEARCH_SAMPLE',
        book: {
          bestBidFp: '99500000000', bestAskFp: '101000000000',
          spreadMilliBps: sample.evidence!.depth.spreadMilliBps,
          depthSourceAgeMs: 1_500, sourceAgeMs: 1_500,
        },
        tape: {
          startMs: T + 2_000, endMs: T + 3_000, durationMs: 1_000, aggregatePrints: 2,
          buyBaseFp: '2000000001', sellBaseFp: '1000000000', deltaBaseFp: '1000000001', takerImbalanceBps: 3333,
        },
        cvdDivergence: null, restingAbsorptionRatio: null, oiFlushPct: null,
        unavailableReasons: [
          'CVD_DIVERGENCE_REQUIRES_CONTINUOUS_TRADE_EXTREMA',
          'ABSORPTION_REQUIRES_MATCHED_DEPTH_CHANGES_AND_TRADES',
          'OI_FLUSH_REQUIRES_CONTINUOUS_OPEN_INTEREST_HISTORY',
        ],
      },
    });
    expect(projectOrderFlowEvidence('BTCUSDT', sample, T + 5_700)).toEqual(signal);
    expect(projectOrderFlowEvidence('BTCUSDT', sample, T + 7_199).microstructure?.book.sourceAgeMs).toBe(2_999);
    expect(projectOrderFlowEvidence('BTCUSDT', sample, T + 7_200)).toMatchObject({
      status: 'STALE', features: null, microstructure: null,
    });
    expect(projectOrderFlowEvidence('BTCUSDT', sample, T + 5_499)).toMatchObject({ status: 'STALE', microstructure: null });
    expect(projectOrderFlowEvidence('ETHUSDT', sample, T + 5_700)).toMatchObject({ status: 'UNAVAILABLE', microstructure: null });
  });
  it('rejects inconsistent microstructure rather than publishing usable measurements', () => {
    const w = bridged();
    w.trade(trade(1, T + 1_100), T + 1_100);
    w.trade(trade(2, T + 2_100), T + 2_100);
    w.depth(depth(102, T + 4_200), T + 4_200);
    w.trade(trade(3, T + 5_100), T + 5_100);
    const sample = w.finish(T + 5_500);
    for (const corrupt of [
      (bad: NonNullable<typeof sample.evidence>) => { bad.bestAskFp = bad.bestBidFp; },
      (bad: NonNullable<typeof sample.evidence>) => { bad.bestBidFp = '1.5'; },
      (bad: NonNullable<typeof sample.evidence>) => { bad.depth.spreadMilliBps++; },
      (bad: NonNullable<typeof sample.evidence>) => { bad.depth.levelLimit = Number.NaN; },
      (bad: NonNullable<typeof sample.evidence>) => { bad.depth.micropriceFp = '1000'; },
      (bad: NonNullable<typeof sample.evidence>) => { bad.bars[0].lowFp = '0'; },
      (bad: NonNullable<typeof sample.evidence>) => { bad.bars[0].endMs = T + 6_000; },
      (bad: NonNullable<typeof sample.evidence>) => { bad.bars[0].deltaBaseFp = '0'; },
      (bad: NonNullable<typeof sample.evidence>) => { bad.flow!.aggregatePrints++; },
      (bad: NonNullable<typeof sample.evidence>) => { bad.flow!.levels![0].buyBaseFp = '0'; },
    ]) {
      const clone = structuredClone(sample);
      corrupt(clone.evidence!);
      expect(projectOrderFlowEvidence('BTCUSDT', clone, T + 5_500)).toMatchObject({
        status: 'UNAVAILABLE', reasons: ['PROJECTION_ERROR'], features: null, microstructure: null,
        stance: 'ABSTAIN', financialAuthority: false,
      });
    }
    w.depth(depth(104, T + 5_600), T + 5_600);
    expect(projectOrderFlowEvidence('BTCUSDT', w.finish(T + 5_600), T + 5_600)).toMatchObject({
      status: 'GAP', features: null, microstructure: null,
    });
  });
  it('does not reject valid one-unit fixed-point rounding or zero truncated spread', () => {
    const w = new FuturesMarketTruthWindow('BTCUSDT', T);
    w.depth(depth(100, T + 40), T + 40);
    w.snapshot(snap(T + 100, { bids: [['100', '0.000000001']], asks: [['100.000000001', '0.000000002']] }), T + 100);
    w.depth(depth(101, T + 200), T + 200);
    w.trade(trade(1, T + 1_100), T + 1_100);
    w.trade(trade(2, T + 2_100, { p: '100', q: '0.000000001' }), T + 2_100);
    w.trade(trade(3, T + 2_200, { p: '100.000000001', q: '0.000000002', m: true }), T + 2_200);
    w.depth(depth(102, T + 4_200), T + 4_200);
    w.trade(trade(4, T + 5_100), T + 5_100);
    const sample = w.finish(T + 5_500);
    expect(sample.evidence).toMatchObject({
      depth: { micropriceFp: '100000000000', spreadMilliBps: 0 },
      bars: [{ vwapFp: '100000000000' }],
    });
    expect(projectOrderFlowEvidence('BTCUSDT', sample, T + 5_500)).toMatchObject({
      status: 'READY', microstructure: {
        book: { bestBidFp: '100000000000', bestAskFp: '100000000001', spreadMilliBps: 0 },
        tape: { buyBaseFp: '1', sellBaseFp: '2', deltaBaseFp: '-1', takerImbalanceBps: -3333 },
      },
    });
  });
  it('excludes the unanchored first trade bucket even when a trade arrived on its opening millisecond', () => {
    const w = bridged();
    w.trade(trade(500, T + 1_000, { q: '1000' }), T + 1_000);
    w.trade(trade(501, T + 2_100, { q: '1' }), T + 2_100);
    w.depth(depth(102, T + 4_200), T + 4_200);
    w.trade(trade(502, T + 5_100), T + 5_100);
    const sample = w.finish(T + 5_500);
    expect(sample.evidence?.bars.map(bar => bar.startMs)).toEqual([T + 2_000]);
    expect(projectOrderFlowEvidence('BTCUSDT', sample, T + 5_500)).toMatchObject({
      status: 'READY', integrity: { coveredSeconds: 1, finalizedSeconds: 1 },
      features: { deltaBaseFp: '1000000000' },
    });
  });
  it('publishes only matched depth levels and leaves flow unavailable without a complete finalized second', () => {
    const w = bridged();
    w.depth(depth(102, T + 250, { a: [['102', '0']] }), T + 250);
    w.trade(trade(1, T + 300), T + 300);
    w.trade(trade(2, T + 400), T + 400);
    expect(w.finish(T + 500)).toMatchObject({ status: 'OBSERVED', tradingAuthority: false,
      evidence: { flow: null, depth: { bidLevels: 1, askLevels: 1, trackedBidLevels: 2, trackedAskLevels: 1,
        bidBaseFp: '1000000000', askBaseFp: '2000000000', imbalanceBps: -3333 } } });
  });
  it('uses the nearest ten matched displayed levels rather than summing a distant or unmatched book', () => {
    const bids = new Map<bigint, bigint>(Array.from({ length: 12 }, (_, i) => [BigInt(90 + i) * FP_SCALE, FP_SCALE] as const));
    const asks = new Map(Array.from({ length: 11 }, (_, i) => [BigInt(102 + i) * FP_SCALE, 2n * FP_SCALE] as const));
    bids.set(90n * FP_SCALE, 1_000_000n * FP_SCALE); // outside the ten best tracked levels
    expect(observedDepth(bids, asks)).toMatchObject({
      bidLevels: 10, askLevels: 10, trackedBidLevels: 12, trackedAskLevels: 11,
      bidBaseFp: '10000000000', askBaseFp: '20000000000', imbalanceBps: -3333,
      micropriceFp: '101333333333', spreadMilliBps: 98522,
    });
  });
  it('denies profile mismatches against canonical finalized bars and never publishes invalid totals', () => {
    const barBuilder = new TradeBarBuilder({ ...DEEP_TRADE_BARS, instrumentId: 'fixture', baseIntervalMs: 1000,
      intervalsMs: [1000], allowedLatenessMs: 0 });
    const event: TradeEvent = { instrumentId: 'fixture', eventId: '1', eventTimeMs: T + 100,
      priceFp: 100n * FP_SCALE, baseQtyFp: FP_SCALE, aggressor: 'buy', finality: 'final' };
    expect(barBuilder.ingest(event, T + 100).status).toBe('ACCEPTED');
    barBuilder.advance(T + 1000);
    const bars = barBuilder.finalBars(1000).filter(bar => bar.trades > 0);
    expect(bars).toHaveLength(1);
    const profile = new ObservedFlowProfile();
    profile.accept({ ...event, baseQtyFp: 2n * FP_SCALE });
    expect(profile.project(bars)).toMatchObject({ profileStatus: 'BAR_MISMATCH', levels: null,
      buyBaseFp: '1000000000', deltaBaseFp: '1000000000', pointOfControlPriceFp: null });
    expect(profile.project([{ ...bars[0], quality: { ...bars[0].quality, feedGap: true } }])).toBeNull();
  });
  it.each([
    ['missing previous update', { pu: 98 }, 'DEPTH_SEQUENCE_GAP'],
    ['duplicate sequence', { U: 101, u: 101, pu: 100 }, 'DEPTH_SEQUENCE_GAP'],
    ['crossed book', { b: [['102', '1']] }, 'CROSSED_BOOK'],
    ['wrong symbol', { s: 'ETHUSDT' }, 'DEPTH_SCOPE_MISMATCH'],
    ['bad tuple after a good tuple', { b: [['100', '1'], ['bad', '2']] }, 'INVALID_DECIMAL'],
    ['alias duplicates', { b: [['99.5', '1'], ['99.50', '2']] }, 'DUPLICATE_DEPTH_LEVEL'],
    ['future event', { E: T + 500 }, 'STALE_OR_FUTURE_EVENT'],
    ['unsupported precision', { b: [['99.0000000001', '1']] }, 'INVALID_DECIMAL'],
  ])('invalidates the complete window rather than publishing %s', (_name, over, reason) => {
    const w = bridged();
    w.depth(depth(102, T + 300, over), T + 300);
    w.depth(depth(103, T + 400), T + 400);
    expect(w.finish(T + 500)).toMatchObject({ status: 'INVALID', reason, evidence: null });
  });
  it('rejects an unbridgeable or empty depth snapshot and a buffer overflow', () => {
    let w = new FuturesMarketTruthWindow('BTCUSDT', T);
    w.depth(depth(101, T + 3), T + 3); w.snapshot(snap(), T + 100);
    expect(w.failure).toBe('DEPTH_SNAPSHOT_GAP');
    w = new FuturesMarketTruthWindow('BTCUSDT', T);
    w.snapshot(snap(T + 100, { asks: [] }), T + 100);
    expect(w.failure).toBe('EMPTY_BOOK');
    w = new FuturesMarketTruthWindow('BTCUSDT', T);
    for (let i = 0; i < 65; i++) w.depth(depth(100 + i, T + i + 1), T + i + 1);
    expect(w.failure).toBe('DEPTH_BUFFER_LIMIT');
  });
  it.each([{ a: 1 }, { a: 3 }, { m: 'false' }, { q: '0' }, { E: T + 10_000 }, { p: '1e2' }])(
    'rejects invalid/replayed trade evidence without double counting (%j)', over => {
      const w = bridged();
      w.trade(trade(1, T + 300), T + 300);
      w.trade(trade(2, T + 400, over), T + 400);
      expect(w.finish(T + 500)).toMatchObject({ status: 'INVALID', evidence: null });
    });
  it('rejects overlapping underlying trades even when aggregate IDs are sequential', () => {
    const w = bridged();
    w.trade(trade(1, T + 300, { f: 10, l: 12 }), T + 300);
    w.trade(trade(2, T + 400, { f: 12, l: 13 }), T + 400);
    expect(w.finish(T + 500)).toMatchObject({ status: 'INVALID', reason: 'OVERLAPPING_RAW_TRADES', evidence: null });
  });
  it('expires depth by transaction time rather than a later publication timestamp', () => {
    const w = bridged();
    w.trade(trade(1, T + 1_100), T + 1_100);
    w.depth(depth(102, T + 4_200, { T: T + 1_800 }), T + 4_200);
    w.trade(trade(2, T + 5_100), T + 5_100);
    expect(w.finish(T + 5_500)).toMatchObject({ status: 'UNAVAILABLE', reason: 'INSUFFICIENT_FRESH_CONTINUITY', evidence: null });
  });
  it('rejects a regressing book transaction clock even when publication time advances', () => {
    const w = bridged();
    w.depth(depth(102, T + 400, { T: T + 199 }), T + 400);
    expect(w.finish(T + 500)).toMatchObject({ status: 'INVALID', reason: 'DEPTH_SEQUENCE_GAP', evidence: null });
  });
  it('withholds sparse or expired samples and never extrapolates incomplete bars', () => {
    const w = bridged();
    w.trade(trade(1, T + 300), T + 300);
    w.trade(trade(2, T + 400), T + 400);
    expect(w.finish(T + 5_500)).toMatchObject({ status: 'UNAVAILABLE', evidence: null });
  });

  it('uses separate routed read-only sockets and closes both on lease loss, ignoring late hydration', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T);
    class Socket extends EventTarget {
      close = vi.fn();
    }
    const sockets: Socket[] = [], urls: string[] = [];
    let complete!: (value: unknown) => void;
    const read = vi.fn(() => new Promise<unknown>(resolve => { complete = resolve; }));
    let active = true;
    const pending = observeFuturesTruth('BTCUSDT', () => active, {
      open: url => { urls.push(url); const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket; },
      snapshot: read, now: Date.now,
    });
    expect(urls).toEqual(['wss://fstream.binance.com/public/ws/btcusdt@depth@100ms',
      'wss://fstream.binance.com/market/ws/btcusdt@aggTrade']);
    sockets[0].dispatchEvent(new Event('open')); sockets[1].dispatchEvent(new Event('open'));
    await Promise.resolve();
    expect(read).toHaveBeenCalledExactlyOnceWith('BTCUSDT');
    active = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(await pending).toMatchObject({ status: 'UNAVAILABLE', reason: 'LEASE_OR_GENERATION_LOST', evidence: null });
    complete(snap()); await Promise.resolve();
    for (const socket of sockets) expect(socket.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does no network I/O by default offline', async () => {
    expect(await sampleFuturesMarketTruth('BTCUSDT', () => true)).toMatchObject({ status: 'OFFLINE', evidence: null });
  });
});
