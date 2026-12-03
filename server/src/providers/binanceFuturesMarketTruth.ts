import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { TradeBarBuilder, FP_SCALE, DEEP_TRADE_BARS, type TradeEvent } from '../market/tradeBars.js';
import { ObservedFlowProfile, observedDepth, type ObservedDepth, type ObservedFlow } from '../market/orderFlow.js';
import { fetchProvider } from './http.js';
import { FUTURES_RESEARCH_SYMBOLS, futuresResearchInstrumentId, type FuturesResearchSymbol } from './binanceFuturesResearch.js';

/** A bounded, independent USD-M public-market observation. Never a venue book or order authority. */
export const FUTURES_TRUTH_MAX_AGE_MS = 3_000;
const MAX_LEVELS = 2_500, MAX_FRAME_LEVELS = 1_000, MAX_BUFFERED = 64, MAX_TRADES = 20_000;
const SAMPLE_MS = 5_500;
const BAR_MS = 1_000, BAR_LATENESS_MS = 2_000;
type Level = readonly [bigint, bigint];
type DepthDiff = { first: number; last: number; previous: number; at: number; txAt: number; receivedAt: number; bids: Level[]; asks: Level[] };

const record = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_FRAME');
  return value as Record<string, unknown>;
};
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('INVALID_SEQUENCE_OR_CLOCK');
  return value;
}
function fresh(event: unknown, now: number) {
  const t = integer(event);
  if (t <= 0 || !Number.isSafeInteger(now) || now < t || now - t > FUTURES_TRUTH_MAX_AGE_MS) throw new Error('STALE_OR_FUTURE_EVENT');
  return t;
}
/** Preserve canonical market trade-bar 1e9 precision. Reject excess precision rather than truncate. */
function exact(raw: unknown, allowZero = false): bigint {
  if (typeof raw !== 'string' || raw.length > 32) throw new Error('INVALID_DECIMAL');
  const result = /^(\d{1,15})(?:\.(\d{1,9})0*)?$/.exec(raw);
  if (!result) throw new Error('INVALID_DECIMAL');
  const value = BigInt(result[1]) * FP_SCALE + BigInt((result[2] ?? '').padEnd(9, '0'));
  if (value < 0n || (!allowZero && value === 0n)) throw new Error('INVALID_DECIMAL');
  return value;
}
function levels(value: unknown, snapshot: boolean): Level[] {
  if (!Array.isArray(value) || value.length > MAX_FRAME_LEVELS) throw new Error('DEPTH_FRAME_LIMIT');
  const seen = new Set<bigint>();
  return value.map((item: unknown) => {
    if (!Array.isArray(item) || item.length !== 2) throw new Error('INVALID_DEPTH_LEVEL');
    const price = exact(item[0]), qty = exact(item[1], !snapshot);
    if (seen.has(price)) throw new Error('DUPLICATE_DEPTH_LEVEL');
    seen.add(price);
    return [price, qty] as const;
  });
}
function diff(value: unknown, symbol: string, now: number): DepthDiff {
  const row = record(value);
  if (row.e !== 'depthUpdate' || row.s !== symbol) throw new Error('DEPTH_SCOPE_MISMATCH');
  const first = integer(row.U), last = integer(row.u), previous = integer(row.pu);
  const at = fresh(row.E, now), txAt = fresh(row.T, now);
  if (first > last || previous >= last || txAt > at) throw new Error('INVALID_DEPTH_SEQUENCE');
  return { first, last, previous, at, txAt, receivedAt: now, bids: levels(row.b, false), asks: levels(row.a, false) };
}
function extrema(side: Map<bigint, bigint>, bid: boolean): bigint {
  let best: bigint | undefined;
  for (const price of side.keys()) if (best === undefined || (bid ? price > best : price < best)) best = price;
  if (best === undefined) throw new Error('EMPTY_BOOK');
  return best;
}
const apply = (side: Map<bigint, bigint>, updates: readonly Level[]) => {
  for (const [price, qty] of updates) if (qty === 0n) side.delete(price); else side.set(price, qty);
  if (side.size > MAX_LEVELS) throw new Error('DEPTH_LEVEL_LIMIT');
};

// Hash normalized prices and quantities in numeric price order. Each accepted record is framed by LF.
const digestLevels = (levels: Iterable<Level>) => [...levels].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  .map(([price, quantity]) => [price.toString(), quantity.toString()]);

export interface FuturesTruthObservation {
  symbol: FuturesResearchSymbol;
  source: 'binance-usdm-public-stream-sample';
  tradingAuthority: false;
  status: 'OBSERVED' | 'UNAVAILABLE' | 'INVALID' | 'OFFLINE' | 'STALE';
  reason: string | null;
  startedAt: number;
  observedAt: number;
  expiresAt: number;
  evidence: null | {
    lastUpdateId: number; depthEvents: number; tradeEvents: number;
    depthAt: number; tradeAt: number;
    sourceDigest: string;
    finalizedSeconds: number;
    bestBidFp: string; bestAskFp: string;
    /** Bounded market-observation projections; not actionable or complete depth. */
    depth: ObservedDepth;
    flow: ObservedFlow | null;
    /** Only fully observed, finalized one-second bars, not session-level CVD. */
    bars: { startMs: number; endMs: number; trades: number; buyBaseFp: string; sellBaseFp: string; deltaBaseFp: string; openFp: string; closeFp: string; highFp: string; lowFp: string; vwapFp: string }[];
  };
}
const observation = (symbol: FuturesResearchSymbol, startedAt: number, now: number, status: FuturesTruthObservation['status'],
  reason: string | null, evidence: FuturesTruthObservation['evidence'] = null): FuturesTruthObservation => ({
  symbol, source: 'binance-usdm-public-stream-sample', tradingAuthority: false, status, reason,
  startedAt, observedAt: now, expiresAt: status === 'OBSERVED' ? now + FUTURES_TRUTH_MAX_AGE_MS : now, evidence,
});

/** State belongs to a single sample generation. A gap/malformed message invalidates the whole generation. */
export class FuturesMarketTruthWindow {
  private bids = new Map<bigint, bigint>();
  private asks = new Map<bigint, bigint>();
  private buffered: DepthDiff[] = [];
  private snapshotId: number | null = null;
  private lastId: number | null = null;
  private lastTradeId: number | null = null;
  private lastRawTradeId: number | null = null;
  private depthEvents = 0;
  private tradeEvents = 0;
  private depthAt = 0;
  private depthEventAt = 0;
  private firstTradeAt = 0;
  private tradeAt = 0;
  private clock: number;
  private invalid: string | null = null;
  private readonly bars: TradeBarBuilder;
  private readonly profile = new ObservedFlowProfile();
  private readonly depthDigest = createHash('sha256');
  private readonly tradeDigest = createHash('sha256');

  constructor(private readonly symbol: FuturesResearchSymbol, private readonly startedAt: number) {
    if (!FUTURES_RESEARCH_SYMBOLS.includes(symbol) || !Number.isSafeInteger(startedAt) || startedAt <= 0) throw new Error('INVALID_SAMPLE');
    this.clock = startedAt;
    this.bars = new TradeBarBuilder({ ...DEEP_TRADE_BARS, instrumentId: futuresResearchInstrumentId(symbol),
      baseIntervalMs: BAR_MS, intervalsMs: [BAR_MS], allowedLatenessMs: BAR_LATENESS_MS, maxFutureSkewMs: 0,
      maxFinalBars: 10, maxTradesPerBaseBar: MAX_TRADES, maxSeenIds: MAX_TRADES });
  }
  get failure() { return this.invalid; }
  invalidate(reason: string) {
    this.invalid ??= reason;
    this.buffered = []; this.bids.clear(); this.asks.clear();
  }
  private guard(now: number, fn: () => void) {
    if (this.invalid) return;
    if (!Number.isSafeInteger(now) || now < this.clock || now - this.startedAt > SAMPLE_MS + 1_000) { this.invalidate('INVALID_SAMPLE_CLOCK'); return; }
    this.clock = now;
    try { fn(); } catch (error) { this.invalidate(error instanceof Error ? error.message : 'INVALID_FRAME'); }
  }
  depth(value: unknown, now: number) {
    this.guard(now, () => {
      const event = diff(value, this.symbol, now);
      if (this.snapshotId === null) {
        if (this.buffered.length >= MAX_BUFFERED) throw new Error('DEPTH_BUFFER_LIMIT');
        this.buffered.push(event); return;
      }
      this.applyDepth(event);
    });
  }
  snapshot(value: unknown, now: number) {
    this.guard(now, () => {
      if (this.snapshotId !== null) throw new Error('DUPLICATE_SNAPSHOT');
      const s = record(value);
      const id = integer(s.lastUpdateId), at = fresh(s.E, now), txAt = fresh(s.T, now);
      if (txAt > at) throw new Error('INVALID_DEPTH_SNAPSHOT_CLOCK');
      const bids = new Map(levels(s.bids, true)), asks = new Map(levels(s.asks, true));
      if (extrema(bids, true) >= extrema(asks, false)) throw new Error('CROSSED_BOOK');
      this.bids = bids; this.asks = asks; this.snapshotId = id;
      this.depthDigest.update(JSON.stringify(['snapshot', id, at, txAt, now,
        digestLevels(bids), digestLevels(asks)]) + '\n');
      for (const event of this.buffered) this.applyDepth(event);
      this.buffered = [];
    });
  }
  private applyDepth(event: DepthDiff) {
    if (this.lastId === null) {
      if (event.last < this.snapshotId!) return;
      if (event.first > this.snapshotId!) throw new Error('DEPTH_SNAPSHOT_GAP');
    } else if (event.previous !== this.lastId || event.last <= this.lastId ||
        event.at < this.depthEventAt || event.txAt < this.depthAt) {
      throw new Error('DEPTH_SEQUENCE_GAP');
    }
    // Publication time cannot refresh the age of the actual book transaction.
    if (event.txAt < this.startedAt || this.clock - event.txAt > FUTURES_TRUTH_MAX_AGE_MS) throw new Error('STALE_DEPTH');
    apply(this.bids, event.bids); apply(this.asks, event.asks);
    if (extrema(this.bids, true) >= extrema(this.asks, false)) throw new Error('CROSSED_BOOK');
    this.depthDigest.update(JSON.stringify(['diff', event.first, event.last, event.previous, event.at,
      event.txAt, event.receivedAt, digestLevels(event.bids), digestLevels(event.asks)]) + '\n');
    this.lastId = event.last; this.depthAt = event.txAt; this.depthEventAt = event.at; this.depthEvents++;
  }
  trade(value: unknown, now: number) {
    this.guard(now, () => {
      const row = record(value);
      if (row.e !== 'aggTrade' || row.s !== this.symbol || typeof row.m !== 'boolean') throw new Error('TRADE_SCOPE_MISMATCH');
      const id = integer(row.a), first = integer(row.f), last = integer(row.l);
      const eventAt = fresh(row.E, now), at = fresh(row.T, now);
      if (at > eventAt || at < this.startedAt || first > last || at < this.tradeAt ||
          (this.lastTradeId !== null && id !== this.lastTradeId + 1)) throw new Error('TRADE_SEQUENCE_GAP');
      // Aggregate IDs alone do not prove that underlying trades are disjoint.
      // Gaps in raw IDs may be venue-filtered; overlap can never be counted twice.
      if (this.lastRawTradeId !== null && first <= this.lastRawTradeId) throw new Error('OVERLAPPING_RAW_TRADES');
      if (this.tradeEvents >= MAX_TRADES) throw new Error('TRADE_SAMPLE_LIMIT');
      const trade: TradeEvent = { instrumentId: futuresResearchInstrumentId(this.symbol), eventId: 'agg:' + String(id).padStart(16, '0'),
        eventTimeMs: at, priceFp: exact(row.p), baseQtyFp: exact(row.q), aggressor: row.m ? 'sell' : 'buy', finality: 'final' };
      if (this.bars.ingest(trade, now).status !== 'ACCEPTED') throw new Error('TRADE_BAR_REJECTED');
      this.profile.accept(trade);
      this.tradeDigest.update(JSON.stringify([id, first, last, eventAt, at, now,
        trade.priceFp.toString(), trade.baseQtyFp.toString(), trade.aggressor]) + '\n');
      this.lastTradeId = id; this.lastRawTradeId = last;
      if (!this.firstTradeAt) this.firstTradeAt = at;
      this.tradeAt = at; this.tradeEvents++;
    });
  }
  finish(now: number): FuturesTruthObservation {
    if (this.invalid) return observation(this.symbol, this.startedAt, now, 'INVALID', this.invalid);
    if (!Number.isSafeInteger(now) || now < this.clock || now - this.startedAt > SAMPLE_MS + 1_000 ||
        this.depthEvents < 2 || this.tradeEvents < 2 || now - this.depthAt >= FUTURES_TRUTH_MAX_AGE_MS ||
        now - this.tradeAt >= FUTURES_TRUTH_MAX_AGE_MS)
      return observation(this.symbol, this.startedAt, now, 'UNAVAILABLE', 'INSUFFICIENT_FRESH_CONTINUITY');
    this.bars.advance(now);
    // The initial aggregate has no preceding sequence anchor. Same-millisecond prints may precede it.
    const firstBarStart = Math.floor(this.firstTradeAt / BAR_MS) * BAR_MS + BAR_MS;
    const lastBarEnd = Math.floor(Math.min(this.tradeAt, now - BAR_LATENESS_MS) / BAR_MS) * BAR_MS;
    const finalizedSeconds = Math.max(0, (lastBarEnd - firstBarStart) / BAR_MS);
    const finalized = this.bars.finalBars(BAR_MS).filter(bar =>
      bar.startMs >= firstBarStart && bar.endMs <= lastBarEnd && bar.trades > 0 && !bar.quality.feedGap &&
      !bar.quality.invalidated && bar.quality.provisionalTrades === 0);
    const bars = finalized.map(bar => {
      const sell = bar.baseVolumeFp - bar.buyBaseFp;
      return { startMs: bar.startMs, endMs: bar.endMs, trades: bar.trades,
        openFp: bar.openFp!.toString(), closeFp: bar.closeFp!.toString(), highFp: bar.highFp!.toString(), lowFp: bar.lowFp!.toString(), vwapFp: bar.vwapFp!.toString(),
        buyBaseFp: bar.buyBaseFp.toString(), sellBaseFp: sell.toString(), deltaBaseFp: (bar.buyBaseFp - sell).toString() };
    });
    const sourceDigest = createHash('sha256').update(JSON.stringify([
      'binance-usdm-public-stream-sample/v1', this.symbol, this.startedAt,
      this.depthDigest.copy().digest('hex'), this.tradeDigest.copy().digest('hex'),
    ])).digest('hex');
    const result = observation(this.symbol, this.startedAt, now, 'OBSERVED', null, {
      lastUpdateId: this.lastId!, depthEvents: this.depthEvents, tradeEvents: this.tradeEvents, depthAt: this.depthAt,
      tradeAt: this.tradeAt, sourceDigest, finalizedSeconds,
      bestBidFp: extrema(this.bids, true).toString(), bestAskFp: extrema(this.asks, false).toString(),
      depth: observedDepth(this.bids, this.asks), flow: this.profile.project(finalized), bars,
    });
    // Never extend the source lifetime by freezing or publishing the sample.
    result.expiresAt = Math.min(this.depthAt, this.tradeAt) + FUTURES_TRUTH_MAX_AGE_MS;
    return result;
  }
}

type Socket = Pick<WebSocket, 'addEventListener' | 'close'>;
interface TruthTransport {
  open: (url: string) => Socket;
  snapshot: (symbol: FuturesResearchSymbol) => Promise<unknown>;
  now: () => number;
}
/** Finite sample used by the existing leader-owned research lane. No reconnect timer or unbounded queue. */
export function observeFuturesTruth(symbol: FuturesResearchSymbol, stillCurrent: () => boolean, transport: TruthTransport): Promise<FuturesTruthObservation> {
  const started = transport.now();
  const window = new FuturesMarketTruthWindow(symbol, started);
  return new Promise(resolve => {
    let done = false, opens = 0;
    const sockets: Socket[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined, leaseCheck: ReturnType<typeof setInterval> | undefined;
    const current = () => { try { return stillCurrent(); } catch { return false; } };
    const stop = (reason?: string, failed = false) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (leaseCheck) clearInterval(leaseCheck);
      for (const socket of sockets) { try { socket.close(); } catch { /* Already closed. */ } }
      const now = transport.now();
      resolve(reason ? observation(symbol, started, now, failed ? 'INVALID' : 'UNAVAILABLE', reason) : window.finish(now));
    };
    const check = () => { if (!current()) stop('LEASE_OR_GENERATION_LOST'); };
    if (!current()) { stop('LEASE_OR_GENERATION_LOST'); return; }
    timer = setTimeout(() => { if (current()) stop(); else stop('LEASE_OR_GENERATION_LOST'); }, SAMPLE_MS);
    leaseCheck = setInterval(check, 250);
    try {
      for (const [url, kind] of [
        ['wss://fstream.binance.com/public/ws/' + symbol.toLowerCase() + '@depth@100ms', 'depth'],
        ['wss://fstream.binance.com/market/ws/' + symbol.toLowerCase() + '@aggTrade', 'trade'],
      ] as const) {
        const socket = transport.open(url); sockets.push(socket);
        socket.addEventListener('open', () => {
          if (done || ++opens !== 2) return;
          if (!current()) { stop('LEASE_OR_GENERATION_LOST'); return; }
          Promise.resolve().then(() => transport.snapshot(symbol)).then(raw => {
            if (done) return;
            if (!current()) { stop('LEASE_OR_GENERATION_LOST'); return; }
            window.snapshot(raw, transport.now());
            if (window.failure) stop(window.failure, true);
          }).catch(() => stop('DEPTH_SNAPSHOT_UNAVAILABLE'));
        });
        socket.addEventListener('message', (message) => {
          if (done) return;
          const raw = (message as MessageEvent).data;
          if (typeof raw !== 'string' || raw.length > 256_000) { stop('INVALID_FRAME_SIZE', true); return; }
          try { window[kind](JSON.parse(raw), transport.now()); }
          catch { stop('INVALID_FRAME_JSON', true); return; }
          if (window.failure) stop(window.failure, true);
        });
        socket.addEventListener('error', () => stop('STREAM_ERROR'));
        socket.addEventListener('close', () => stop('STREAM_CLOSED'));
      }
    } catch { stop('STREAM_UNAVAILABLE'); }
  });
}

export function sampleFuturesMarketTruth(symbol: FuturesResearchSymbol, stillCurrent: () => boolean): Promise<FuturesTruthObservation> {
  if (config.offline) {
    const now = Date.now();
    return Promise.resolve(observation(symbol, now, now, 'OFFLINE', 'OFFLINE_MODE'));
  }
  return observeFuturesTruth(symbol, stillCurrent, {
    open: url => new WebSocket(url),
    snapshot: symbol => fetchProvider('binance-usdm-research', 'https://fapi.binance.com/fapi/v1/depth?symbol=' + symbol + '&limit=1000',
      { timeoutMs: 4_000, maxJsonBytes: 1_000_000, rejectRedirects: true }),
    now: Date.now,
  });
}
