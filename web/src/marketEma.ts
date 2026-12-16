import type { ResearchTimeframe } from './workspacePreferences';

export const chartIntervalMs: Record<ResearchTimeframe, number> = { '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000 };

export type MarketCandle = { t: number; o: number; h: number; l: number; c: number; v: number; forming?: boolean };
export type EmaPoint = { t: number; ema20: number | null; ema50: number | null; knownAt: number | null };
export type MarketEma = {
  schemaVersion: 'mia.chart-ema.v1';
  instrumentId: string;
  interval: ResearchTimeframe;
  state: 'AVAILABLE' | 'STALE' | 'UNAVAILABLE' | 'INTEGRITY_BLOCKED';
  observedAt: number;
  formulaId: 'F02';
  formulaVersion: '1';
  points: readonly EmaPoint[];
};
export type MarketPivot = {
  formulaId: 'F17'; formulaVersion: '1'; kind: 'HIGH' | 'LOW'; price: number;
  t: number; confirmedAt: number; knownAt: number; inputBars: readonly number[];
};
const noPivots: readonly MarketPivot[] = [];

const timestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const isEma = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isFinite(value) && value > 0);

/** Guard the chart's bounded candle window before passing it to Lightweight Charts. */
export function readMarketCandles(raw: unknown): readonly MarketCandle[] | null {
  if (!Array.isArray(raw) || raw.length > 301) return null;
  let previousSecond = -1;
  for (const [index, candle] of raw.entries()) {
    if (!candle || !timestamp(candle.t) || ![candle.o, candle.h, candle.l, candle.c].every((price) => Number.isFinite(price) && price > 0) ||
        !Number.isFinite(candle.v) || candle.v < 0 || (candle.forming !== undefined && typeof candle.forming !== 'boolean') ||
        (candle.forming && index !== raw.length - 1)) return null;
    const second = Math.floor(candle.t / 1000);
    if (second <= previousSecond) return null;
    previousSecond = second;
  }
  return raw as MarketCandle[];
}

/** Use only versioned EMA observations that belong to the displayed closed candles. */
export function readMarketEma(raw: unknown, instrumentId: unknown, interval: ResearchTimeframe, candles: readonly MarketCandle[]): MarketEma | null {
  if (!raw || typeof raw !== 'object' || typeof instrumentId !== 'string' || !instrumentId || instrumentId.length > 100) return null;
  const series = raw as Partial<MarketEma>;
  const { observedAt, points, state } = series;
  if (series.schemaVersion !== 'mia.chart-ema.v1' || series.instrumentId !== instrumentId || series.interval !== interval ||
      series.formulaId !== 'F02' || series.formulaVersion !== '1' || !timestamp(observedAt) || observedAt === 0 ||
      (state !== 'AVAILABLE' && state !== 'STALE' && state !== 'UNAVAILABLE' && state !== 'INTEGRITY_BLOCKED') ||
      !Array.isArray(points) || points.length > 300) return null;

  const closedTimes = new Set(candles.filter((candle) => !candle.forming).map((candle) => candle.t));
  let previous = -1;
  for (const point of points as readonly EmaPoint[]) {
    if (!point || !timestamp(point.t) || point.t <= previous || !closedTimes.has(point.t) ||
        !isEma(point.ema20) || !isEma(point.ema50)) return null;
    const closedAt = point.t + chartIntervalMs[interval];
    if (closedAt > observedAt || (point.knownAt !== null &&
        (!timestamp(point.knownAt) || point.knownAt < closedAt || point.knownAt > observedAt))) return null;
    previous = point.t;
  }
  return series as MarketEma;
}

export function canPlotEma(series: MarketEma | null): series is MarketEma & { state: 'AVAILABLE' | 'STALE' } {
  return series?.state === 'AVAILABLE' || series?.state === 'STALE';
}

export function latestClosedEma(series: MarketEma | null, candles: readonly MarketCandle[]): EmaPoint | null {
  if (!canPlotEma(series)) return null;
  const last = candles.findLast((candle) => !candle.forming);
  const point = series.points.at(-1);
  return point && point.t === last?.t ? point : null;
}

/** A line would interpolate through missing history. Use markers for a discontinuous series. */
export function emaPlot(series: MarketEma | null, field: 'ema20' | 'ema50') {
  const points: { t: number; value: number }[] = [];
  let gap = false;
  if (canPlotEma(series)) {
    for (const point of series.points) {
      const value = point[field];
      if (value === null) continue;
      const previous = points.at(-1);
      if (previous && point.t !== previous.t + chartIntervalMs[series.interval]) gap = true;
      points.push({ t: point.t, value });
    }
  }
  return { points, gap };
}

/** Pivots are eligible only in the same available candle observation, with all five source receipts. */
export function readConfirmedPivots(raw: unknown, ema: MarketEma | null, candles: readonly MarketCandle[]): readonly MarketPivot[] {
  if (!raw || typeof raw !== 'object' || ema?.state !== 'AVAILABLE') return noPivots;
  const { instrument, timeframe, asOf, status, confirmedPivots } = raw as Record<string, unknown>;
  if (instrument !== ema.instrumentId || timeframe !== ema.interval || asOf !== ema.observedAt || status !== 'VALID' ||
      !Array.isArray(confirmedPivots) || confirmedPivots.length > 16) return noPivots;

  const closed = new Map(candles.filter((candle) => !candle.forming).map((candle) => [candle.t, candle]));
  const receipts = new Map(ema.points.map(({ t, knownAt }) => [t, knownAt]));
  const duration = chartIntervalMs[ema.interval];
  const seen = new Set<string>();
  let previous = -1;
  for (const pivot of confirmedPivots as readonly MarketPivot[]) {
    if (!pivot || pivot.formulaId !== 'F17' || pivot.formulaVersion !== '1' ||
        (pivot.kind !== 'HIGH' && pivot.kind !== 'LOW') || !timestamp(pivot.t) || pivot.t < previous ||
        !Array.isArray(pivot.inputBars) || pivot.inputBars.length !== 5 || pivot.confirmedAt !== pivot.t + 3 * duration ||
        !timestamp(pivot.knownAt) || pivot.knownAt < pivot.confirmedAt || pivot.knownAt > ema.observedAt) return noPivots;
    const anchor = closed.get(pivot.t);
    const id = `${pivot.t}:${pivot.kind}`;
    if (!anchor || pivot.price !== (pivot.kind === 'HIGH' ? anchor.h : anchor.l) || seen.has(id)) return noPivots;
    let knownAt = 0;
    for (const [index, t] of pivot.inputBars.entries()) {
      const receivedAt = receipts.get(t);
      if (t !== pivot.t + (index - 2) * duration || receivedAt == null) return noPivots;
      knownAt = Math.max(knownAt, receivedAt);
    }
    if (knownAt !== pivot.knownAt) return noPivots;
    seen.add(id);
    previous = pivot.t;
  }
  return confirmedPivots as MarketPivot[];
}
