import { afterEach, describe, expect, it, vi } from 'vitest';
import { FuturesMarketTruthWindow, observeFuturesTruth, sampleFuturesMarketTruth } from '../src/providers/binanceFuturesMarketTruth.js';
import { FP_SCALE } from '../src/market/tradeBars.js';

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
