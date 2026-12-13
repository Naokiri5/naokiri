import { INTERVAL_MS, validCandleValues, type Candle, type Interval } from '../market/types.js';

/**
 * Incremental feature engine (Part 33.5). State is updated once per *closed* candle in O(window);
 * no full recomputation per tick. Every snapshot is deterministic for a given candle sequence.
 */
export interface FeatureSnapshot {
  t: number; n: number; close: number;
  ema9: number; ema20: number; ema50: number; ema200: number;
  rsi14: number; atr14: number; atrPct: number;
  macd: number; macdSignal: number; macdHist: number;
  adx14: number; plusDI: number; minusDI: number;
  bbMid: number; bbUpper: number; bbLower: number; bbWidth: number; bbPctB: number;
  donchHigh20: number; donchLow20: number; donchHigh55: number; donchLow55: number;
  obv: number; obvSlope10: number;
  volZ20: number; relVol20: number; takerBuyRatio: number;
  ret1: number; ret5: number; ret20: number; roc10: number;
  realizedVol20: number; stochK14: number; williamsR14: number; cci20: number; mfi14: number;
  vwap20: number; zscore20: number; swingHigh: number; swingLow: number;
  ema20Slope5: number; ema50Slope10: number; bbWidthPctile100: number; efficiencyRatio10: number;
}

export const F02_EMA_VERSION = '1' as const;
export const CHART_EMA_LIMIT = 300;
export interface ChartEmaObservation {
  readonly t: number;
  readonly ema20: number | null;
  readonly ema50: number | null;
  /** Receipt time of the closed bar, when recorded by the owning market feed. */
  readonly knownAt: number | null;
}
export const F18_SLOPE_VERSION = '1' as const;
/** Fixed research parameter aligned with the chart's incumbent 20-bar window. */
export const F18_LOOKBACK_BARS = 20 as const;
export type ChartAtrSlope = Readonly<{
  formulaId: 'F18'; formulaVersion: typeof F18_SLOPE_VERSION; unit: 'ATR_PER_BAR'; lookbackBars: typeof F18_LOOKBACK_BARS;
  windowStart: number; t: number; knownAt: number; slopePerBar: number; atr14: number; value: number;
}>;

class Ema { v = NaN; private k: number; private seed: number[] = []; constructor(private p: number) { this.k = 2 / (p + 1); }
  /** A non-finite input is skipped: one NaN would otherwise poison the average permanently. */
  update(x: number) { if (!Number.isFinite(x)) return this.v; if (Number.isNaN(this.v)) { this.seed.push(x); if (this.seed.length === this.p) { this.v = this.seed.reduce((a, b) => a + b, 0) / this.p; this.seed = []; } } else this.v = x * this.k + this.v * (1 - this.k); return this.v; } }
class Wilder { v = NaN; private seed: number[] = []; constructor(private p: number) {}
  update(x: number) { if (!Number.isFinite(x)) return this.v; if (Number.isNaN(this.v)) { this.seed.push(x); if (this.seed.length === this.p) { this.v = this.seed.reduce((a, b) => a + b, 0) / this.p; this.seed = []; } } else this.v = (this.v * (this.p - 1) + x) / this.p; return this.v; } }

/** True range shared by Wilder ATR and closed-bar motion evidence. */
function trueRange(c: Candle, priorClose: number): number {
  return Math.max(c.h - c.l, Math.abs(c.h - priorClose), Math.abs(c.l - priorClose));
}

export interface ClosedCandleMotion {
  readonly direction: 'UP' | 'DOWN' | 'FLAT';
  readonly bodyFraction: number;
  readonly trueRange: number;
  readonly priorAtr14: number | null;
  readonly rangeToPriorAtr: number | null;
}

/**
 * Describe only the latest bar from an already validated, contiguous closed prefix.
 * Use the same Wilder implementation as FeatureEngine, seeded by the supplied prefix.
 * The signal bar is excluded from the denominator; no epsilon or fabricated warmup.
 * This research calculation does not read or change live feature/worker state.
 */
export function closedCandleMotion(candles: readonly Candle[]): ClosedCandleMotion | null {
  const last = candles.at(-1), prev = candles.at(-2);
  if (!last || !prev) return null;
  const atr = new Wilder(14);
  for (let i = 1; i < candles.length - 1; i++) {
    atr.update(trueRange(candles[i], candles[i - 1].c));
  }
  const range = last.h - last.l;
  const tr = trueRange(last, prev.c);
  const priorAtr14 = Number.isFinite(atr.v) && atr.v > 0 ? atr.v : null;
  const relative = priorAtr14 === null ? NaN : tr / priorAtr14;
  if (!Number.isFinite(tr)) return null;
  return Object.freeze({
    direction: last.c > last.o ? 'UP' : last.c < last.o ? 'DOWN' : 'FLAT',
    bodyFraction: range > 0 ? Math.abs(last.c - last.o) / range : 0,
    trueRange: tr,
    priorAtr14,
    rangeToPriorAtr: Number.isFinite(relative) ? relative : null,
  });
}

export class FeatureEngine {
  readonly candles: Candle[] = [];
  private maxKeep = 400;
  private readonly chartEma: ChartEmaObservation[] | null;
  private chartEmaPrefixReceipt: number | null = 0;
  /** Null means one or no bars, and zero means the prefix spacing or close clock is invalid. */
  private chartIntervalMs: number | null = null;
  private chartMinReceiptLag = Infinity;
  private lastChartAtrSlope: ChartAtrSlope | null = null;
  private e9 = new Ema(9); private e20 = new Ema(20); private e50 = new Ema(50); private e200 = new Ema(200);
  private e12 = new Ema(12); private e26 = new Ema(26); private sig = new Ema(9);
  private gain = new Wilder(14); private loss = new Wilder(14); private atr = new Wilder(14);
  private pdm = new Wilder(14); private mdm = new Wilder(14); private adx = new Wilder(14);
  private obv = 0; private obvHist: number[] = []; private ema20Hist: number[] = []; private ema50Hist: number[] = []; private bbwHist: number[] = [];
  last: FeatureSnapshot | null = null;
  /** The most recent closed-candle snapshots, oldest first (bounded); read by the regime stability check. */
  readonly history: FeatureSnapshot[] = [];
  static readonly HISTORY_KEEP = 12;
  lastT = -1;

  constructor(options: { chartObservations?: boolean } = {}) {
    this.chartEma = options.chartObservations ? [] : null;
  }

  chartEmaObservations(limit = CHART_EMA_LIMIT): readonly ChartEmaObservation[] {
    if (!this.chartEma || !Number.isSafeInteger(limit) || limit < 1) return [];
    return this.chartEma.slice(-Math.min(limit, CHART_EMA_LIMIT));
  }

  /** Latest availability across the full EMA seed and update prefix, including evicted points. */
  chartEmaInputsAvailableThrough(): number | null {
    return this.chartEma?.length ? this.chartEmaPrefixReceipt : null;
  }

  chartAtrSlope(interval: Interval, asOf: number): ChartAtrSlope | null {
    const slope = this.lastChartAtrSlope;
    return slope && this.chartIntervalMs === INTERVAL_MS[interval] && Number.isSafeInteger(asOf) && slope.knownAt <= asOf ? slope : null;
  }

  /** Feed candles (any order, duplicates allowed). Only strictly newer closed candles are processed. */
  ingest(cs: Candle[], receivedAt?: number): number {
    const knownAt = receivedAt !== undefined && Number.isSafeInteger(receivedAt) && receivedAt >= 0 ? receivedAt : null;
    let added = 0;
    const ordered = cs.length < 2 ? cs : [...cs].sort((a, b) => a.t - b.t);
    for (const c of ordered) {
      if (c.t <= this.lastT) continue;
      // Do not consume a malformed bar or silently stitch later bars across it.
      if (!validCandleValues(c)) break;
      this.step(c, knownAt); added++;
    }
    return added;
  }

  private step(c: Candle, knownAt: number | null) {
    const prev = this.candles[this.candles.length - 1];
    this.candles.push(c); this.lastT = c.t;
    if (this.candles.length > this.maxKeep) this.candles.shift();
    this.e9.update(c.c); this.e20.update(c.c); this.e50.update(c.c); this.e200.update(c.c);
    const m = this.e12.update(c.c) - this.e26.update(c.c);
    if (!Number.isNaN(m)) this.sig.update(m);
    if (prev) {
      const d = c.c - prev.c;
      this.gain.update(Math.max(d, 0)); this.loss.update(Math.max(-d, 0));
      const tr = trueRange(c, prev.c);
      this.atr.update(tr);
      const up = c.h - prev.h, dn = prev.l - c.l;
      this.pdm.update(up > dn && up > 0 ? up : 0); this.mdm.update(dn > up && dn > 0 ? dn : 0);
      if (this.atr.v > 0 && !Number.isNaN(this.pdm.v)) {
        const pdi = (100 * this.pdm.v) / this.atr.v, mdi = (100 * this.mdm.v) / this.atr.v;
        const dx = pdi + mdi === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / (pdi + mdi);
        this.adx.update(dx);
      }
      this.obv += d > 0 ? c.v : d < 0 ? -c.v : 0;
    }
    this.obvHist.push(this.obv); if (this.obvHist.length > 20) this.obvHist.shift();
    if (!Number.isNaN(this.e20.v)) { this.ema20Hist.push(this.e20.v); if (this.ema20Hist.length > 6) this.ema20Hist.shift(); }
    if (!Number.isNaN(this.e50.v)) { this.ema50Hist.push(this.e50.v); if (this.ema50Hist.length > 11) this.ema50Hist.shift(); }
    this.last = this.snapshot();
    if (this.chartEma) {
      const { ema20, ema50 } = this.last;
      this.chartEmaPrefixReceipt = knownAt === null || this.chartEmaPrefixReceipt === null
        ? null : Math.max(knownAt, this.chartEmaPrefixReceipt);
      this.chartEma.push(Object.freeze({ t: c.t, knownAt,
        ema20: Number.isFinite(ema20) ? ema20 : null,
        ema50: Number.isFinite(ema50) ? ema50 : null }));
      if (this.chartEma.length > CHART_EMA_LIMIT) this.chartEma.shift();
      this.recordChartAtrSlope(c, prev, knownAt);
    }
    if (!Number.isNaN(this.last.bbWidth)) { this.bbwHist.push(this.last.bbWidth); if (this.bbwHist.length > 100) this.bbwHist.shift(); }
    if (this.bbwHist.length >= 20) {
      let atOrBelow = 0;
      for (const width of this.bbwHist) if (width <= this.last.bbWidth) atOrBelow++;
      this.last.bbWidthPctile100 = atOrBelow / this.bbwHist.length;
    }
    this.history.push(this.last); if (this.history.length > FeatureEngine.HISTORY_KEEP) this.history.shift();
  }

  private recordChartAtrSlope(c: Candle, prev: Candle | undefined, receivedAt: number | null) {
    // Wilder ATR carries earlier inputs even after candle eviction. Keep their clock and continuity checks.
    if (!Number.isSafeInteger(c.t)) this.chartIntervalMs = 0;
    if (prev) {
      const step = c.t - prev.t;
      this.chartIntervalMs ??= step;
      if (!Number.isSafeInteger(step) || step <= 0 || step !== this.chartIntervalMs ||
          (prev.closeTime !== undefined && prev.closeTime !== prev.t + step - 1) ||
          (c.closeTime !== undefined && c.closeTime !== c.t + step - 1)) this.chartIntervalMs = 0;
    }
    if (receivedAt !== null) this.chartMinReceiptLag = Math.min(this.chartMinReceiptLag, receivedAt - c.t);
    this.lastChartAtrSlope = null;
    const first = this.candles.length - F18_LOOKBACK_BARS;
    const period = this.chartIntervalMs;
    const knownAt = this.chartEmaPrefixReceipt;
    const atr14 = this.atr.v;
    if (first < 0 || !period || this.chartMinReceiptLag < period || knownAt === null || !Number.isFinite(atr14) || atr14 <= 0) return;

    const anchor = this.candles[first];
    const midpoint = (F18_LOOKBACK_BARS - 1) / 2;
    let covariance = 0;
    let variance = 0;
    for (let i = 0; i < F18_LOOKBACK_BARS; i++) {
      const dx = i - midpoint;
      // Centering x makes a constant close offset cancel. Subtract the first close to limit cancellation error.
      covariance += dx * (this.candles[first + i].c - anchor.c);
      variance += dx * dx;
    }
    const slopePerBar = covariance / variance;
    const value = slopePerBar / atr14;
    if (!Number.isFinite(value)) return;
    this.lastChartAtrSlope = Object.freeze({ formulaId: 'F18', formulaVersion: F18_SLOPE_VERSION, unit: 'ATR_PER_BAR',
      lookbackBars: F18_LOOKBACK_BARS, windowStart: anchor.t, t: c.t, knownAt, slopePerBar, atr14, value });
  }

  private snapshot(): FeatureSnapshot {
    const cs = this.candles; const n = cs.length; const c = cs[n - 1];
    // Keep each sum in chronological order. A subtract/add rolling total would change floating-point results.
    const current = n - 1;
    const { mean: mid, sd } = n >= 20 ? moments(cs, 'c', n - 20, n) : { mean: NaN, sd: NaN };
    const bbU = mid + 2 * sd, bbL = mid - 2 * sd;
    const { mean: vm, sd: vs } = moments(cs, 'v', Math.max(0, current - 20), current);
    const back = (k: number) => (n > k ? cs[current - k].c : NaN);
    const { high: h14, low: l14 } = extrema(cs, n - 14, n);
    const { high: swingHigh, low: swingLow } = extrema(cs, current - 10, current);
    const prior20 = extrema(cs, current - 20, current);
    const prior55 = extrema(cs, current - 55, current);
    const logr: number[] = [];
    if (n >= 21) {
      for (let i = n - 20; i < n; i++) logr.push(Math.log(cs[i].c / cs[i - 1].c));
    }

    // CCI and VWAP share typical prices with the last 14 money-flow comparisons.
    const tp: number[] = [];
    let pv = 0, vv = 0, pos = 0, neg = 0;
    for (let i = Math.max(0, n - 20); i < n; i++) {
      const bar = cs[i];
      const price = (bar.h + bar.l + bar.c) / 3;
      const flow = price * bar.v;
      if (i > 0 && i >= n - 14) {
        const previous = tp[tp.length - 1];
        if (price > previous) pos += flow;
        else if (price < previous) neg += flow;
      }
      tp.push(price);
      pv += flow;
      vv += bar.v;
    }
    const tpm = avg(tp);
    let deviation = 0;
    for (const price of tp) deviation += Math.abs(price - tpm);
    const md = deviation / tp.length;

    const first = Math.max(0, n - 11);
    let distance = 0;
    for (let i = first + 1; i < n; i++) distance += Math.abs(cs[i].c - cs[i - 1].c);
    const er = n > 1 ? Math.abs(c.c - cs[first].c) / distance : NaN;
    const pdi = (100 * this.pdm.v) / this.atr.v, mdi = (100 * this.mdm.v) / this.atr.v;
    const rs = this.loss.v === 0 ? (this.gain.v === 0 ? 1 : Infinity) : this.gain.v / this.loss.v; // flat series ⇒ RSI 50, not 100
    return {
      t: c.t, n, close: c.c,
      ema9: this.e9.v, ema20: this.e20.v, ema50: this.e50.v, ema200: this.e200.v,
      rsi14: Number.isNaN(this.gain.v) ? NaN : 100 - 100 / (1 + rs), atr14: this.atr.v, atrPct: this.atr.v / c.c,
      macd: this.e12.v - this.e26.v, macdSignal: this.sig.v, macdHist: this.e12.v - this.e26.v - this.sig.v,
      adx14: this.adx.v, plusDI: pdi, minusDI: mdi,
      bbMid: mid, bbUpper: bbU, bbLower: bbL, bbWidth: n >= 20 ? (bbU - bbL) / mid : NaN, bbPctB: (c.c - bbL) / (bbU - bbL),
      donchHigh20: n > 20 ? prior20.high : NaN, donchLow20: n > 20 ? prior20.low : NaN,
      donchHigh55: n > 55 ? prior55.high : NaN, donchLow55: n > 55 ? prior55.low : NaN,
      obv: this.obv, obvSlope10: this.obvHist.length > 10 ? (this.obvHist[this.obvHist.length - 1] - this.obvHist[this.obvHist.length - 11]) / (Math.abs(vm) * 10 || 1) : NaN,
      volZ20: n >= 21 && vs > 0 ? (c.v - vm) / vs : NaN, relVol20: n >= 21 && vm > 0 ? c.v / vm : NaN,
      takerBuyRatio: c.tbv != null && c.v > 0 ? c.tbv / c.v : NaN,
      ret1: back(1) ? c.c / back(1) - 1 : NaN, ret5: c.c / back(5) - 1, ret20: c.c / back(20) - 1, roc10: c.c / back(10) - 1,
      realizedVol20: n >= 21 ? sdev(logr) : NaN, stochK14: n < 14 ? NaN : h14 === l14 ? 50 : (100 * (c.c - l14)) / (h14 - l14), williamsR14: n < 14 ? NaN : h14 === l14 ? -50 : (-100 * (h14 - c.c)) / (h14 - l14),
      cci20: n >= 20 && md ? (tp[tp.length - 1] - tpm) / (0.015 * md) : NaN, mfi14: n < 15 ? NaN : neg === 0 ? (pos ? 100 : 50) : 100 - 100 / (1 + pos / neg),
      vwap20: n >= 20 && vv ? pv / vv : NaN, zscore20: n >= 20 && sd ? (c.c - mid) / sd : NaN, swingHigh, swingLow,
      ema20Slope5: this.ema20Hist.length >= 6 ? this.ema20Hist[5] / this.ema20Hist[0] - 1 : NaN,
      ema50Slope10: this.ema50Hist.length >= 11 ? this.ema50Hist[10] / this.ema50Hist[0] - 1 : NaN,
      bbWidthPctile100: NaN, efficiencyRatio10: er,
    };
  }
}
/** Half-open windows. An empty prior swing retains the extrema of an empty series. */
function extrema(cs: readonly Candle[], from: number, end: number) {
  let high = -Infinity, low = Infinity;
  for (let i = Math.max(0, from); i < end; i++) {
    high = Math.max(high, cs[i].h);
    low = Math.min(low, cs[i].l);
  }
  return { high, low };
}

function moments(cs: readonly Candle[], field: 'c' | 'v', from: number, end: number) {
  const count = end - from;
  let sum = 0;
  for (let i = from; i < end; i++) sum += cs[i][field];
  const mean = count ? sum / count : NaN;
  let squared = 0;
  for (let i = from; i < end; i++) squared += (cs[i][field] - mean) ** 2;
  return { mean, sd: count < 2 ? NaN : Math.sqrt(squared / count) };
}

function avg(xs: number[]) { return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN; }
function sdev(xs: number[]) { if (xs.length < 2) return NaN; const m = avg(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length); }
export const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
