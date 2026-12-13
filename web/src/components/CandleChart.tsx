import { useEffect, useRef } from 'react';
import { createChart, createSeriesMarkers, CandlestickSeries, HistogramSeries, LineSeries, LineStyle, type IChartApi, type ISeriesApi, type ISeriesMarkersPluginApi, type Time, type UTCTimestamp } from 'lightweight-charts';
import { fmt } from '../api';
import { canPlotEma, emaPlot, latestClosedEma, type MarketCandle, type MarketEma, type MarketPivot } from '../marketEma';
import { useMiaTheme } from '../theme';

export type MarketPriceLevel = { price: number; title: string; color: string };

type ChartSeries = {
  c: ISeriesApi<'Candlestick'>; v: ISeriesApi<'Histogram'>; e20: ISeriesApi<'Line'>; e50: ISeriesApi<'Line'>;
  pivots: ISeriesMarkersPluginApi<Time>;
};
const chartTime = (ms: number) => Math.floor(ms / 1000) as UTCTimestamp;

export function CandleChart({ candles, ema, pivots, priceLevels }: {
  candles: readonly MarketCandle[]; ema: MarketEma | null; pivots?: readonly MarketPivot[]; priceLevels?: MarketPriceLevel[];
}) {
  const [theme] = useMiaTheme();
  const ref = useRef<HTMLDivElement>(null); const chart = useRef<IChartApi | null>(null); const series = useRef<ChartSeries | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    const css = getComputedStyle(document.documentElement);
    const c = createChart(ref.current, { autoSize: true, layout: { background: { color: 'transparent' }, textColor: css.getPropertyValue('--mia-muted').trim(), fontFamily: 'monospace' }, grid: { vertLines: { color: css.getPropertyValue('--mia-line').trim() }, horzLines: { color: css.getPropertyValue('--mia-line').trim() } }, timeScale: { timeVisible: true }, rightPriceScale: { borderVisible: false } });
    const candleSeries = c.addSeries(CandlestickSeries, { upColor: '#22c38e', downColor: '#f0505a', borderVisible: false, wickUpColor: '#22c38e', wickDownColor: '#f0505a' });
    const markerLayer = createSeriesMarkers(candleSeries);
    series.current = {
      c: candleSeries,
      v: c.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, color: 'rgba(139,150,168,.35)' }),
      e20: c.addSeries(LineSeries, { color: '#4f8cff', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }),
      e50: c.addSeries(LineSeries, { color: '#a78bfa', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }),
      pivots: markerLayer,
    };
    c.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    chart.current = c; return () => { markerLayer.detach(); c.remove(); chart.current = null; series.current = null; };
  }, [theme]);
  useEffect(() => {
    const s = series.current; if (!s) return;
    s.c.setData(candles.map((x) => ({ time: chartTime(x.t), open: x.o, high: x.h, low: x.l, close: x.c })));
    s.v.setData(candles.map((x) => ({ time: chartTime(x.t), value: x.v, color: x.c >= x.o ? 'rgba(34,195,142,.35)' : 'rgba(240,80,90,.35)' })));
  }, [candles, theme]);
  useEffect(() => {
    const s = series.current; if (!s) return;
    for (const [field, line] of [['ema20', s.e20], ['ema50', s.e50]] as const) {
      const { points, gap } = emaPlot(ema, field);
      line.setData(points.map(({ t, value }) => ({ time: chartTime(t), value })));
      line.applyOptions({ lineVisible: !gap, pointMarkersVisible: gap || points.length === 1, pointMarkersRadius: 2 });
    }
  }, [ema, theme]);
  useEffect(() => {
    series.current?.pivots.setMarkers(pivots?.map(({ t, kind }) => ({ time: chartTime(t),
      position: kind === 'HIGH' ? 'aboveBar' : 'belowBar', shape: kind === 'HIGH' ? 'arrowDown' : 'arrowUp',
      color: kind === 'HIGH' ? '#a78bfa' : '#4f8cff',
    })) ?? []);
  }, [pivots, theme]);
  useEffect(() => {
    const seriesWithCandles = series.current?.c;
    const currentChart = chart.current;
    if (!seriesWithCandles || !priceLevels?.length) return;
    const lines = priceLevels.filter((level) => Number.isFinite(level.price) && level.price > 0)
      .map((level) => seriesWithCandles.createPriceLine({ ...level, lineStyle: LineStyle.Dashed, lineWidth: 1 }));
    return () => {
      if (chart.current === currentChart) {
        for (const line of lines) seriesWithCandles.removePriceLine(line);
      }
    };
  }, [priceLevels, theme]);
  return <>
    <div ref={ref} className="chart" role="img" aria-label="Candlestick price chart" />
    <EmaLegend ema={ema} candles={candles} />
    {!!pivots?.length && <details className="hint">
      <summary>Confirmed chart pivots (F17 v1)</summary>
      <ul>{pivots.map((pivot) => <li key={`${pivot.t}:${pivot.kind}`}>
        {pivot.kind === 'HIGH' ? 'High' : 'Low'} {fmt.px(pivot.price)} at {fmt.time(pivot.t)} · Confirmed {fmt.time(pivot.confirmedAt)} · Known {fmt.time(pivot.knownAt)}
      </li>)}</ul>
    </details>}
  </>;
}

function EmaLegend({ ema, candles }: { ema: MarketEma | null; candles: readonly MarketCandle[] }) {
  const latest = latestClosedEma(ema, candles);
  return <div className="hint" role="group" aria-label="BrainOS closed-candle EMA">
    {canPlotEma(ema) ? <>
      <div>BrainOS closed-candle EMA ({ema.formulaId} v{ema.formulaVersion}){ema.state === 'STALE' && <span className="warn"> · Historical values from stale candles</span>}</div>
      <div>EMA20 (blue) {fmt.px(latest?.ema20)} · EMA50 (violet) {fmt.px(latest?.ema50)}</div>
      <div>Snapshot <time dateTime={new Date(ema.observedAt).toISOString()}>{fmt.time(ema.observedAt)}</time>
        {latest?.knownAt != null && <> · Last closed candle received <time dateTime={new Date(latest.knownAt).toISOString()}>{fmt.time(latest.knownAt)}</time></>}
      </div>
    </> : <span>{ema?.state === 'INTEGRITY_BLOCKED' ? 'BrainOS EMA unavailable while candle integrity is blocked.' : 'BrainOS EMA unavailable.'}</span>}
  </div>;
}
