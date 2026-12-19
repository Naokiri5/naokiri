import { RESEARCH_TIMEFRAMES, useWorkspacePreferences, type ResearchTimeframe } from '../workspacePreferences';
import { lazy, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { fmt, isRuntimeLocked, PUBLIC_MARKET_LABEL, useApi, usePublicCandles } from '../api';
import { Icon } from '../brand';
import { chartIntervalMs, readMarketCandles, readMarketEma } from '../marketEma';
import { formatFlowFixed, orderFlowRemainingMs, type OrderFlowSample, type OrderFlowSkill } from '../orderFlowEvidence';
import { Badge, Card, Empty, ErrorLine, Freshness, LazyView } from '../ui';
import type { SmcStructureSample } from '../smcStructureEvidence';
import { SmcStructureTelemetry } from './SmcStructureTelemetry';
import type { Mind } from './AutopilotSession';
import type { MarketPriceLevel } from '../components/CandleChart';

const CandleChart = lazy(async () => ({ default: (await import('../components/CandleChart')).CandleChart }));

type Candidate = {
  symbol: string;
  chainId: string;
  pairAddress: string;
  ageMs: number | null;
  liquidityUsd: number | null;
  safetyStatus: string;
  knownQuote?: boolean;
  mintObservation?: { status: string; slot: number; checkedAt: number } | null;
  routeObservation?: {
    observedAt: number; expiresAt: number; status: 'OBSERVED' | 'NO_ROUTE' | 'UNAVAILABLE' | 'STALE';
    quote: { buy: { inputAmount: string }; sell: { minimumOutputAmount: string } } | null;
  } | null;
  swapObservation?: {
    status: 'OBSERVED' | 'NO_VERIFIED_SWAPS' | 'INCOMPLETE' | 'UNAVAILABLE';
    sample: { sampledAt: number; swaps: Array<{ side: 'buy' | 'sell' }> } | null;
  } | null;
  reasons: string[];
};
type FastResult = { sourceAsOf: number; candidates: Candidate[]; mintSourceStatus?: 'NOT_CHECKED' | 'OBSERVED' | 'UNAVAILABLE' };
type DexSnapshot = {
  asOf: number;
  note: string;
  pairs: Array<{
    baseSymbol: string; baseName: string; quoteSymbol: string; chainId: string; pairAddress: string;
    pairCreatedAt: number | null; liquidityUsd: number | null; priceUsd: number | null; change1h: number | null;
    safety: { status: string; reasons: string[] };
  }>;
};
type Timeframe = ResearchTimeframe;
const timeframes = RESEARCH_TIMEFRAMES;
type ForecastScore = { brierScore: number; logLoss: number };
type DirectionForecast = {
  targetAt: number;
  deadbandBps: number;
  probabilities: { BULLISH: number; SIDEWAYS: number; BEARISH: number };
  empiricalPriceRange: { lower: number; upper: number };
  historicalEvaluation: { sampleCount: number; model: ForecastScore; uniform: ForecastScore };
  calibrationStatus: 'MEASURED_NOT_CERTIFIED';
  tradingAuthority: false;
};
type FuturesContextClock = {
  source: 'binance-usdm-premium-index'; symbol: string; receivedAt: number; localAt: number; expiresAt: number;
};
type DeepResult = {
  symbol: string;
  market: 'CRYPTO_PERPETUAL_FUTURES';
  tradingAuthority: false;
  source: string;
  asOf: number;
  state: string;
  reason: string;
  chartEvidence: Record<Timeframe, { status: string; trend: string }>;
  marketContext?: {
    funding: { rate: number; localAt: number } | null;
    openInterest: { quantity: number; localAt: number } | null;
    markIndex?: FuturesContextClock & { formulaId: 'F31'; formulaVersion: '1'; markPrice: number; indexPrice: number; premiumBps: number };
    fundingSchedule?: FuturesContextClock & { nextFundingTime: number };
  };
  scenarioAnalysis?: {
    calibration: 'UNCALIBRATED';
    tradingAuthority: false;
    relativeWeights: { bullish: number; sideways: number; bearish: number };
  } | null;
  directionForecasts?: Partial<Record<Timeframe, DirectionForecast>>;
  adaptiveEvidence?: Partial<Record<Timeframe, AdaptiveEvidence>>;
  smcEvidence?: SmcStructureSample | null;
  plan: {
    direction: string;
    entryTrigger: string;
    invalidationLevel: number;
    expiresAt: number;
    requiredMissing: readonly string[];
  } | null;
};
type DeepStatus = { symbol: string | null; stale: boolean; error: string | null; result: DeepResult | null;
  marketTruth?: OrderFlowSample | null; orderFlow?: OrderFlowSkill | null };
type DeepInstrument = DeepStatus & { instrumentId: string; symbol: string };
type ResearchSnapshot = {
  asOf?: number;
  tradingAuthority: false;
  fast: { stale: boolean; result: FastResult | null };
  deep: DeepStatus;
  deepInstruments?: readonly DeepInstrument[];
};
/** Server shapes: server/src/ditas/adaptiveEvidence.ts. Shadow research evidence only. */
type AdaptiveEvidence = {
  tradingAuthority: false;
  shock: { shock: boolean; direction: 'UP' | 'DOWN' | null; returnZ: number } | null;
  fallingKnife: { state: string; entryRestriction: string; barsSinceShock: number | null;
    anchors: { origin: number; low: number; midpoint: number } | null } | null;
  firstTouch: { status: 'SHADOW' | 'ABSTAIN'; abstainReasons: readonly string[]; horizonBars: number; targetAt: number;
    tradingAuthority: false; barriers: { upper: number; lower: number };
    probabilities: { upsideFirst: number; downsideFirst: number; neither: number };
    historicalEvaluation: { sampleCount: number; model: { brierScore: number }; uniform: { brierScore: number } } } | null;
};
const reasonText = (reason: string) => reason.replaceAll('_', ' ').toLowerCase();
const pairKey = (item: { chainId: string; pairAddress: string }) => item.chainId + ':' + item.pairAddress;
const percentage = (share: number, precision = 0) => `${fmt.num(share * 100, precision)}%`;
function futuresContextRemaining(item: FuturesContextClock | undefined, symbol: string, serverAsOf: number | undefined,
  requestedAt: number | null, monotonicNow: number) {
  if (item?.source !== 'binance-usdm-premium-index' || item.symbol !== symbol ||
      ![item.localAt, item.receivedAt, item.expiresAt].every(Number.isSafeInteger) ||
      item.localAt <= 0 || item.localAt > item.receivedAt || serverAsOf === undefined ||
      !Number.isSafeInteger(serverAsOf) || item.receivedAt > serverAsOf ||
      requestedAt === null || !Number.isFinite(requestedAt) || requestedAt > monotonicNow) return 0;
  return Math.max(0, item.expiresAt - serverAsOf - (monotonicNow - requestedAt));
}

function FuturesPremiumDetails({ result, serverAsOf, requestedAt }: {
  result: DeepResult; serverAsOf: number | undefined; requestedAt: number | null;
}) {
  const [, expire] = useState(0);
  const { markIndex, fundingSchedule } = result.marketContext ?? {};
  const monotonicNow = performance.now();
  const premiumRemaining = futuresContextRemaining(markIndex, result.symbol, serverAsOf, requestedAt, monotonicNow);
  const fundingRemaining = futuresContextRemaining(fundingSchedule, result.symbol, serverAsOf, requestedAt, monotonicNow);
  const remaining = Math.min(premiumRemaining || Infinity, fundingRemaining || Infinity);
  useEffect(() => {
    if (!Number.isFinite(remaining)) return;
    const timer = window.setTimeout(() => expire(value => value + 1), Math.min(2_147_483_647, Math.ceil(remaining)));
    return () => window.clearTimeout(timer);
  }, [remaining, markIndex, fundingSchedule, result.symbol, serverAsOf, requestedAt]);
  return <>
    {markIndex?.formulaId === 'F31' && markIndex.formulaVersion === '1' && premiumRemaining > 0
      && [markIndex.markPrice, markIndex.indexPrice].every(value => Number.isFinite(value) && value > 0)
      && Number.isFinite(markIndex.premiumBps) && <>
        <dt>Mark–index premium (F31 v1)</dt><dd>{fmt.num(markIndex.premiumBps, 2)} bps <Freshness at={markIndex.localAt} /></dd>
        <dt>Mark / index price</dt><dd>{fmt.px(markIndex.markPrice)} / {fmt.px(markIndex.indexPrice)}</dd>
      </>}
    {fundingSchedule && fundingRemaining > 0 && Number.isSafeInteger(fundingSchedule.nextFundingTime)
      && fundingSchedule.nextFundingTime > 0 && fundingSchedule.nextFundingTime <= 8.64e15 && <>
        <dt>Next scheduled funding</dt><dd>{fmt.time(fundingSchedule.nextFundingTime)} <Freshness at={fundingSchedule.localAt} /></dd>
      </>}
  </>;
}

function DeepEvidence({ result, serverAsOf, requestedAt }: {
  result: DeepResult; serverAsOf: number | undefined; requestedAt: number | null;
}) {
  const [horizon, setHorizon] = useState<Timeframe>('15m');
  const plan = result.plan;
  const funding = result.marketContext?.funding;
  const openInterest = result.marketContext?.openInterest;
  const now = Date.now();
  const scenario = result.scenarioAnalysis;
  const weights = scenario?.calibration === 'UNCALIBRATED' && scenario.tradingAuthority === false ? scenario.relativeWeights : null;
  const direction = result.directionForecasts?.[horizon];
  const forecast = direction?.calibrationStatus === 'MEASURED_NOT_CERTIFIED' && direction.tradingAuthority === false
    && direction.targetAt > now ? direction : null;
  return <div className="col mia-research-detail">
    <div className="row between"><strong>{result.symbol} perpetual</strong><Badge v={result.state} /></div>
    <div className="row">{timeframes.map((interval) => <Badge key={interval} v={interval + ' ' + result.chartEvidence[interval].trend} />)}</div>
    <dl className="mia-facts">
      <dt>Observed funding rate</dt><dd>{fmt.pct(funding ? funding.rate * 100 : null, 4)} {funding && <Freshness at={funding.localAt} />}</dd>
      <dt>Observed open interest</dt><dd>{fmt.num(openInterest?.quantity, 1)} {openInterest && <Freshness at={openInterest.localAt} />}</dd>
      <FuturesPremiumDetails result={result} serverAsOf={serverAsOf} requestedAt={requestedAt} />
    </dl>
    {!!result.directionForecasts && <label className="mia-network-filter">Forecast horizon
      <select value={horizon} onChange={(event) => setHorizon(event.target.value as Timeframe)}>
        {timeframes.map((interval) => <option key={interval}>{interval}</option>)}
      </select>
    </label>}
    {forecast ? <dl className="mia-facts" aria-label={`${horizon} direction forecast`}>
      <dt>{horizon} direction forecast · Measured, uncertified</dt>
      <dd>Bullish {percentage(forecast.probabilities.BULLISH, 1)} · Sideways {percentage(forecast.probabilities.SIDEWAYS, 1)} · Bearish {percentage(forecast.probabilities.BEARISH, 1)}</dd>
      <dt>10th–90th percentile price range</dt><dd>{fmt.px(forecast.empiricalPriceRange.lower)}–{fmt.px(forecast.empiricalPriceRange.upper)} · target {fmt.time(forecast.targetAt)}</dd>
      <dt>Sideways threshold</dt><dd>±{forecast.deadbandBps} bps from the reference close</dd>
      <dt>Historical Brier score</dt><dd>{fmt.num(forecast.historicalEvaluation.model.brierScore, 3)} model / {fmt.num(forecast.historicalEvaluation.uniform.brierScore, 3)} uniform · {forecast.historicalEvaluation.sampleCount} observations</dd>
      <dt>Historical log loss</dt><dd>{fmt.num(forecast.historicalEvaluation.model.logLoss, 3)} model / {fmt.num(forecast.historicalEvaluation.uniform.logLoss, 3)} uniform</dd>
    </dl> : <div className="hint">Awaiting a current {horizon} direction forecast.</div>}
    <AdaptiveEvidenceFacts horizon={horizon} evidence={result.adaptiveEvidence?.[horizon]} />
    {weights && <dl className="mia-facts">
      <dt>Scenario weights · Uncalibrated</dt><dd>Bullish {percentage(weights.bullish)} · Sideways {percentage(weights.sideways)} · Bearish {percentage(weights.bearish)}</dd>
    </dl>}
    {plan ? <>
      <dl className="mia-facts">
        <dt>Hypothesis</dt><dd>{plan.direction}</dd>
        <dt>Trigger</dt><dd>{reasonText(plan.entryTrigger)}</dd>
        <dt>Invalidation level</dt><dd>{fmt.px(plan.invalidationLevel)}</dd>
        <dt>Expiry</dt><dd>{fmt.time(plan.expiresAt)}</dd>
      </dl>
      <details><summary>Evidence still required</summary><ul>{plan.requiredMissing.map((reason) => <li key={reason}>{reasonText(reason)}</li>)}</ul></details>
    </> : <p className="muted">{reasonText(result.reason)}</p>}
    <div className="hint">{result.source} · <Freshness at={result.asOf} /></div>
  </div>;
}

function AdaptiveEvidenceFacts({ horizon, evidence }: { horizon: Timeframe; evidence: AdaptiveEvidence | undefined }) {
  if (!evidence || evidence.tradingAuthority !== false) return null;
  const { shock, fallingKnife: knife } = evidence;
  const touch = evidence.firstTouch?.tradingAuthority === false ? evidence.firstTouch : null;
  return <dl className="mia-facts" aria-label={`${horizon} adaptive evidence`}>
    <dt>{horizon} market shock - Shadow</dt>
    <dd>{shock ? shock.shock ? `${shock.direction === 'DOWN' ? 'Downward' : 'Upward'} shock (return z ${fmt.num(shock.returnZ, 1)})` : 'None on the latest closed bar' : 'Not enough history'}</dd>
    <dt>Falling-knife state</dt>
    <dd>{knife ? <>{reasonText(knife.state)}{knife.entryRestriction !== 'NONE' && <> - <Badge v={knife.entryRestriction} /> (advisory, not enforced)</>}
      {knife.anchors && <> - low {fmt.px(knife.anchors.low)}, midpoint {fmt.px(knife.anchors.midpoint)}</>}</> : 'Not enough history'}</dd>
    <dt>First barrier touched in {touch?.horizonBars ?? 4} bars - Measured, uncertified</dt>
    <dd>{!touch ? 'Awaiting a current forecast.' : touch.status === 'ABSTAIN'
      ? `Abstaining: ${touch.abstainReasons.map(reasonText).join(', ')}`
      : <>Upside {percentage(touch.probabilities.upsideFirst, 1)} - Downside {percentage(touch.probabilities.downsideFirst, 1)} - Neither {percentage(touch.probabilities.neither, 1)}
        {' '}(barriers {fmt.px(touch.barriers.lower)} to {fmt.px(touch.barriers.upper)}, until {fmt.time(touch.targetAt)}; Brier {fmt.num(touch.historicalEvaluation.model.brierScore, 3)} vs {fmt.num(touch.historicalEvaluation.uniform.brierScore, 3)} uniform)</>}</dd>
  </dl>;
}

function OrderFlowEvidence({ sample, skill, symbol, serverAsOf, requestedAt }: {
  sample: OrderFlowSample | null | undefined; skill: OrderFlowSkill | null | undefined; symbol: string | null | undefined;
  serverAsOf: number | undefined; requestedAt: number | null;
}) {
  const [, expire] = useState(0);
  const remaining = orderFlowRemainingMs(sample, symbol, serverAsOf, requestedAt, Date.now(), performance.now());
  useEffect(() => {
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => expire(value => value + 1), Math.max(1, Math.ceil(remaining)));
    return () => window.clearTimeout(timer);
  }, [remaining, sample, symbol, serverAsOf, requestedAt]);
  const matchingSkill = skill?.skillId === 'S51' && skill.instrumentId === 'futures:binance-usdm:' + symbol &&
    skill.financialAuthority === false && skill.stance === 'ABSTAIN' ? skill : null;
  const currentSkill = remaining > 0 && matchingSkill?.expiresAt === sample?.expiresAt &&
    matchingSkill?.integrity.sourceDigest && matchingSkill.integrity.sourceDigest === sample?.evidence?.sourceDigest ? matchingSkill : null;
  const evidence = remaining > 0 && (!skill || currentSkill) ? sample?.evidence : null;
  const sampleCvd = currentSkill?.features?.sampleCvd;
  const valueArea = currentSkill?.features?.valueArea;
  const matchedMicrostructure = currentSkill?.microstructure;
  const microstructure = matchedMicrostructure?.scope === 'BOUNDED_USDM_RESEARCH_SAMPLE' && matchedMicrostructure.book &&
    Number.isSafeInteger(matchedMicrostructure.book.sourceAgeMs) &&
    (!matchedMicrostructure.tape || (Number.isSafeInteger(matchedMicrostructure.tape.durationMs) &&
      Number.isSafeInteger(matchedMicrostructure.tape.aggregatePrints))) ? matchedMicrostructure : null;
  const expired = matchingSkill?.status === 'STALE' ||
    (sample?.symbol === symbol && sample?.status === 'OBSERVED' && remaining <= 0);
  const status = currentSkill?.status === 'WARMING_UP' ? 'Incomplete sample' : evidence ? 'Observed sample' :
    matchingSkill?.status === 'GAP' ? 'Feed gap' : expired ? 'Expired' : 'Unavailable';
  return <div className="col mia-research-detail" role="region" aria-label="DEEP order-flow sample">
    <div className="row between"><strong>S51 Order Flow Intelligence</strong><Badge v={status} /></div>
    {!evidence ? <div className="hint">{matchingSkill?.status === 'GAP' ? 'Feed sequence interrupted. ' : ''}
      Awaiting a fresh Binance USD-M sample. Observations expire within three seconds; this is not a continuous order book.</div> : <>
      <dl className="mia-facts">
        <dt>Tracked depth</dt><dd>{evidence.depth.bidLevels} bids / {evidence.depth.askLevels} asks · closest matched levels</dd>
        <dt>Bid / ask displayed base size</dt><dd>{formatFlowFixed(evidence.depth.bidBaseFp)} / {formatFlowFixed(evidence.depth.askBaseFp)}</dd>
        <dt>Depth imbalance</dt><dd>{fmt.num(evidence.depth.imbalanceBps / 100, 2)}% · bid minus ask</dd>
        <dt>Spread</dt><dd>{fmt.num(evidence.depth.spreadMilliBps / 1_000, 3)} bps</dd>
        <dt>Microprice</dt><dd>{formatFlowFixed(evidence.depth.micropriceFp)} USDT</dd>
      </dl>
      {evidence.flow ? <>
        <dl className="mia-facts">
          <dt>Finalized coverage</dt><dd>{evidence.flow.coveredSeconds}{currentSkill ? ` of ${currentSkill.integrity.finalizedSeconds}` : ''} seconds with prints · {evidence.flow.aggregatePrints} aggregate prints</dd>
          <dt>Buy / sell base volume</dt><dd>{formatFlowFixed(evidence.flow.buyBaseFp)} / {formatFlowFixed(evidence.flow.sellBaseFp)}</dd>
          <dt>Observed sample delta</dt><dd>{formatFlowFixed(evidence.flow.deltaBaseFp)} base</dd>
          <dt>Sample point of control</dt><dd>{formatFlowFixed(evidence.flow.pointOfControlPriceFp)} USDT</dd>
          {valueArea && <><dt>70% volume value area</dt><dd>{formatFlowFixed(valueArea.lowPriceFp)}–{formatFlowFixed(valueArea.highPriceFp)} USDT</dd></>}
        </dl>
        {!!sampleCvd?.length && <details><summary>Sample cumulative delta</summary>
          <div className="tablewrap"><table aria-label="Sample cumulative delta by second">
            <thead><tr><th>Second ending</th><th className="num">Cumulative delta (base)</th></tr></thead>
            <tbody>{sampleCvd.map(point => <tr key={point.startMs}>
              <td>{fmt.time(point.endMs)}</td><td className="num">{formatFlowFixed(point.cumulativeDeltaFp)}</td>
            </tr>)}</tbody>
          </table></div>
        </details>}
        {evidence.flow.profileStatus === 'OBSERVED' && Array.isArray(evidence.flow.levels) ?
          <details><summary>Executed volume at price ({evidence.flow.levels.length} levels)</summary>
            <div className="tablewrap"><table aria-label="Sample executed volume at price">
              <thead><tr><th>Price (USDT)</th><th className="num">Buy base</th><th className="num">Sell base</th><th className="num">Delta</th></tr></thead>
              <tbody>{evidence.flow.levels.map(level => <tr key={level.priceFp}>
                <td>{formatFlowFixed(level.priceFp)}</td><td className="num">{formatFlowFixed(level.buyBaseFp)}</td>
                <td className="num">{formatFlowFixed(level.sellBaseFp)}</td><td className="num">{formatFlowFixed(level.deltaBaseFp)}</td>
              </tr>)}</tbody>
            </table></div>
          </details> : <div className="hint">Footprint unavailable: {reasonText(evidence.flow.profileStatus)}. No partial levels are presented.</div>}
      </> : <div className="hint">No completely observed finalized trade seconds in this sample.</div>}
      {microstructure && <dl className="mia-facts">
        <dt>Observed best bid / ask</dt><dd>{formatFlowFixed(microstructure.book.bestBidFp)} / {formatFlowFixed(microstructure.book.bestAskFp)} USDT</dd>
        <dt>Oldest source age at projection</dt><dd>{fmt.num(microstructure.book.sourceAgeMs, 0)} ms</dd>
        <dt>Complete sampled trade tape</dt><dd>{microstructure.tape ? `${fmt.num(microstructure.tape.durationMs, 0)} ms · ${microstructure.tape.aggregatePrints} prints` : 'Unavailable'}</dd>
      </dl>}
      <div className="hint">Observed {fmt.time(sample?.observedAt)} · Binance USD-M · Research only{currentSkill && ' · Abstains'}. No executable liquidity or trading approval.</div>
    </>}
    <div className="hint">SMC confirmation unavailable: continuous CVD divergence, matched passive absorption and historical OI flush require additional verified data.</div>
  </div>;
}

function FuturesResearch({ research, requestedAt }: { research: ResearchSnapshot | null; requestedAt: number | null }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  if (research?.tradingAuthority !== false) return null;
  const instruments = research.deepInstruments;
  const selection = instruments?.find((instrument) => instrument.instrumentId === selectedId) ?? instruments?.[0];
  const row = instruments ? selection : research.deep;
  const result = row?.result;
  const now = Date.now();
  const instrument = row?.symbol ? `futures:binance-usdm:${row.symbol}` : null;
  const matchesInstrument = !selection || selection.instrumentId === instrument;
  const matchesMarket = result?.market === 'CRYPTO_PERPETUAL_FUTURES' && result.symbol === row?.symbol && result.tradingAuthority === false;
  const stale = row?.stale || (result && (result.asOf > now || (result.plan && result.plan.expiresAt <= now)));
  let status = 'Awaiting a futures research snapshot.';
  if (row?.error) status = 'Futures research source unavailable.';
  else if (result && !matchesMarket) status = 'Futures evidence unavailable for this instrument.';
  else if (result && stale) status = 'Futures evidence is stale or expired.';
  return <details className="mia-research-detail"><summary>Perpetual futures research</summary>
    {instruments?.length && selection ? <label className="mia-network-filter">Futures instrument
      <select value={selection.instrumentId} onChange={(event) => setSelectedId(event.target.value)}>
        {instruments.map((instrument) => <option key={instrument.instrumentId} value={instrument.instrumentId}>{instrument.symbol}</option>)}
      </select>
    </label> : null}
    {result && matchesMarket && !stale && !row?.error
      ? <DeepEvidence result={result} serverAsOf={research.asOf} requestedAt={requestedAt} />
      : <Empty>{status}</Empty>}
    <SmcStructureTelemetry sample={result && matchesMarket && matchesInstrument && !stale && !row?.error &&
      result.source === 'binance-usdm-public-klines' ? result.smcEvidence : null}
      instrument={instrument}
      resultAsOf={result?.asOf ?? 0} serverAsOf={research.asOf} requestedAt={requestedAt} />
    <OrderFlowEvidence sample={row?.marketTruth} skill={row?.orderFlow} symbol={row?.symbol} serverAsOf={research.asOf} requestedAt={requestedAt} />
  </details>;
}

function SpotEvidence({ snapshot, symbol, interval }: { snapshot: InstrumentSnapshot | null; symbol: string; interval: Timeframe }) {
  const report = snapshot?.chartIntelligence;
  if (!report) return <Empty>{snapshot?.reason ?? 'Awaiting closed spot candles.'}</Empty>;
  return <div className="col mia-research-detail">
    <div className="row between"><strong>{symbol} · {interval} spot</strong><Badge v={report.status} /></div>
    {report.status === 'VALID' ? <dl className="mia-facts">
      <dt>Structure</dt><dd>{report.trend}</dd>
      <dt>Support</dt><dd>{fmt.px(report.support)}</dd>
      <dt>Resistance</dt><dd>{fmt.px(report.resistance)}</dd>
    </dl> : <p className="muted">{report.issues.join('. ') || 'Closed candles are insufficient for a read.'}</p>}
    <Freshness at={report.asOf} label="Chart analysis" />
  </div>;
}

type InstrumentSnapshot = {
  candles?: unknown;
  emaSeries?: unknown;
  instrument?: { id: string; base: string; quote: string };
  ticker?: { last: number; receivedAt: number } | null;
  unavailable?: boolean;
  reason?: string;
  chartIntelligence?: { status: string; trend: string; asOf: number; support: number | null; resistance: number | null; issues: string[] };
};

function MarketWindow({ data, loading, symbol, interval, positionLevels }: {
  data: InstrumentSnapshot | null; loading: boolean; symbol: string; interval: Timeframe; positionLevels: MarketPriceLevel[];
}) {
  const candles = readMarketCandles(data?.candles);
  if (!candles?.length) return <div className="mia-chart-empty">
    <Icon name="chart" size={27} />
    <strong>{loading ? 'Loading candles…' : 'Market candles unavailable'}</strong>
    <span>{data?.reason ?? 'Candles appear once market data is available.'}</span>
  </div>;
  const ema = readMarketEma(data?.emaSeries, data?.instrument?.id, interval, candles);
  const lastClosed = candles.findLast((candle) => !candle.forming);
  const closeAt = lastClosed ? lastClosed.t + chartIntervalMs[interval] : null;
  const stale = closeAt === null || Date.now() - closeAt > 2 * chartIntervalMs[interval];
  return <>
    <div className="row between mia-chart-quote"><strong>{data?.instrument ? data.instrument.base + ' / ' + data.instrument.quote : symbol}</strong><span className="mono">{fmt.px(data?.ticker?.last)}</span><Freshness at={data?.ticker?.receivedAt} label="Quote" /></div>
    <LazyView label="chart" resetKey={symbol + interval}>
      <CandleChart candles={candles} ema={ema} priceLevels={positionLevels} />
    </LazyView>
    <div className="hint">
      {closeAt === null ? 'No closed candle is available.' : `Last closed candle ${fmt.time(closeAt)}`}
      {stale && <span className="warn"> · Candles are stale or unavailable.</span>}
    </div>
    {!!positionLevels.length && <div className="hint">Dashed levels show recorded paper entries, stops and pending targets.</div>}
    <div className="hint">The most recent candle may still be forming.</div>
    {!data?.instrument && <div className="hint">{PUBLIC_MARKET_LABEL} · Binance spot candles; analysis unavailable.</div>}
  </>;
}

type ResearchSource = 'command' | 'market' | undefined;
type SpotPosition = {
  instrument: string; entry_price: number; stop_price: number; targets: { targets: { price: number; done: boolean }[] };
};
type WorkspaceProps = { source: ResearchSource; positions: ReactNode; paperPositions?: readonly SpotPosition[] };
const dexFresh = (asOf: number) => asOf > 0 && asOf <= Date.now() && Date.now() - asOf <= 4 * 60_000;

export function ResearchWorkspace({ mind, ...props }: WorkspaceProps & { mind: Mind }) {
  return <div id="autopilot-research" tabIndex={-1} className="mia-cockpit-grid mia-dashboard-section">
    {mind === 'FAST' ? <FastWorkspace {...props} /> : <DeepWorkspace {...props} />}
  </div>;
}

function FastWorkspace({ source, positions }: WorkspaceProps) {
  const command = useApi<ResearchSnapshot>(source === 'command' ? '/api/choice/dual/status' : null,
    { topics: ['bot', 'health'], every: 30_000 });
  const dex = useApi<DexSnapshot>(source ? '/api/dex' : null, { every: 45_000 });
  const [selected, setSelected] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const snapshot = !dex.error && dex.data && dexFresh(dex.data.asOf) ? dex.data : null;
  const fast = !command.error && command.data?.tradingAuthority === false ? command.data.fast : null;
  const fallback = snapshot && source === 'market' ? {
    sourceAsOf: snapshot.asOf,
    candidates: snapshot.pairs
      .filter((pair) => pair.chainId === 'solana' && pair.pairCreatedAt !== null && pair.pairCreatedAt <= snapshot.asOf && snapshot.asOf - pair.pairCreatedAt <= 24 * 60 * 60_000)
      .map((pair) => ({
        symbol: pair.baseSymbol, chainId: pair.chainId, pairAddress: pair.pairAddress, liquidityUsd: pair.liquidityUsd,
        ageMs: snapshot.asOf - pair.pairCreatedAt!, safetyStatus: pair.safety.status, reasons: pair.safety.reasons,
      }))
      .sort((a, b) => a.ageMs - b.ageMs).slice(0, 20),
  } : null;
  const result: FastResult | null = source === 'command' ? fast && !fast.stale ? fast.result : null : fallback;
  const candidates = (result?.candidates ?? []).filter((item) => item.chainId === 'solana');
  const candidate = follow ? candidates[0] : candidates.find((item) => pairKey(item) === selected);
  const pair = candidate ? snapshot?.pairs.find((item) => pairKey(item) === pairKey(candidate)) : undefined;
  const route = candidate?.routeObservation;
  const quote = route?.status === 'OBSERVED' && route.observedAt <= Date.now() && Date.now() < route.expiresAt ? route.quote : null;
  const swaps = candidate?.swapObservation;
  return <>
    <Card title="FAST market view" className="mia-market-chart" right={<label className="mia-follow">
      <input type="checkbox" checked={follow} onChange={(event) => {
        if (!event.target.checked) setSelected(candidate ? pairKey(candidate) : null);
        setFollow(event.target.checked);
      }} /> Follow MIA
    </label>}>
      {candidate && <div className="row between mia-chart-quote">
        <strong>{pair ? `${pair.baseName} · ${pair.baseSymbol} / ${pair.quoteSymbol}` : candidate.symbol}</strong>
        <Badge v={candidate.chainId} />
      </div>}
      {candidate && <dl className="mia-facts">
        <dt>Price (USD)</dt><dd>{pair?.priceUsd != null ? '$' + fmt.px(pair.priceUsd) : '—'}</dd>
        <dt>Liquidity at review</dt><dd>{fmt.usd(candidate.liquidityUsd, 0)}</dd>
        <dt>Age at review</dt><dd>{candidate.ageMs === null ? '—' : `${Math.floor(candidate.ageMs / 60_000)} min`}</dd>
        <dt>Safety evidence</dt><dd><Badge v={candidate.safetyStatus} /></dd>
        {candidate.mintObservation && <>
          <dt>Finalized mint check</dt><dd><Badge v={candidate.mintObservation.status} /> · Slot {fmt.num(candidate.mintObservation.slot, 0)}</dd>
        </>}
        {route && <>
          <dt>Raydium mint route</dt><dd>{quote ? `${quote.sell.minimumOutputAmount} lamports minimum quoted return on ${quote.buy.inputAmount} in`
            : route.status === 'NO_ROUTE' && Date.now() < route.expiresAt ? 'No route found for the probe'
              : route.status === 'UNAVAILABLE' && Date.now() < route.expiresAt ? 'Quote unavailable' : 'Quote expired'}<br />Quote only · sell simulation pending</dd>
        </>}
        {swaps && <>
          <dt>Finalized Pump.fun swaps</dt><dd>{swaps.sample ? <>{swaps.sample.swaps.length} verified · bounded sample {swaps.status === 'INCOMPLETE' && '· incomplete'} · <Freshness at={swaps.sample.sampledAt} /></>
            : 'Sample unavailable'}</dd>
        </>}
      </dl>}
      <div className="mia-chart-empty">
        <Icon name="chart" size={27} />
        <strong>{candidate ? 'Verified token candles unavailable' : 'Select a discovered token'}</strong>
        <span>{candidate ? 'FAST shows the recorded DEX snapshot for this pair.' : 'Pair details appear here as MIA discovers new listings.'}</span>
      </div>
      <Freshness at={pair ? snapshot?.asOf : result?.sourceAsOf} label={pair ? 'Quote' : 'Discovery review'} />
    </Card>
    {positions}
    <Card title="Deployment radar" className="mia-research" right={<Badge v="Research only" />}>
      <div role="region" aria-label="Deployment radar">
        <ErrorLine e={source === 'command' ? command.error : dex.error} />
        {result?.mintSourceStatus === 'UNAVAILABLE' && <p className="hint">Solana mint checks are currently unavailable.</p>}
        {candidates.length ? <ul className="mia-candidate-list">
          {candidates.map((item) => <li key={pairKey(item)}>
            <button type="button" aria-pressed={item === candidate} onClick={() => { setSelected(pairKey(item)); setFollow(false); }}>
              <strong>{item.symbol}</strong>
              <span className="hint">{item.chainId} · {fmt.usd(item.liquidityUsd, 0)} liquidity</span>
              <Badge v={item.safetyStatus} />
            </button>
            {item === candidate && <details className="mia-research-detail"><summary>Review safety evidence</summary>
              <ul>{item.reasons.map((reason) => <li key={reason}>{reasonText(reason)}</li>)}</ul>
            </details>}
          </li>)}
        </ul> : <Empty>{result ? 'No new pairs in this research view.' : fast?.stale && fast.result ? 'DEX evidence is stale.' : 'Awaiting a DEX research snapshot.'}</Empty>}
      </div>
      <Link className="mia-panel-link" to="/scanner">Market scanner <Icon name="arrow" size={15} /></Link>
    </Card>
  </>;
}

type MarketList = { tickers: { symbol: string; instrumentId: string }[]; universe: string[] };

function DeepWorkspace({ source, positions, paperPositions }: WorkspaceProps) {
  const { preferences, update } = useWorkspacePreferences();
  const interval = preferences.researchTimeframe;
  const [symbol, setSymbol] = useState('BTCUSDT');
  const { data: markets, error } = useApi<MarketList>('/api/markets', { topics: ['ticker'], every: 60_000 });
  const universe = new Set(!error ? markets?.universe ?? [] : []);
  const trackedSymbols = (markets?.tickers ?? []).filter((ticker) => universe.has(ticker.instrumentId)).map((ticker) => ticker.symbol);
  const symbols = [...new Set(['BTCUSDT', symbol, ...trackedSymbols])];
  const command = useApi<ResearchSnapshot>(source === 'command' ? '/api/choice/dual/status' : null,
    { topics: ['bot', 'health'], every: 30_000 });
  return <DeepEvidenceWorkspace symbol={symbol} interval={interval}
    positions={positions} paperPositions={paperPositions}
    // useApi(null) keeps its last data; show command research only while the command source is active and healthy.
    research={source === 'command' && !command.error ? command.data : null} researchRequestedAt={command.requestedAt}
    marketPicker={<label className="mia-network-filter">Spot market
      <select value={symbol} onChange={(event) => setSymbol(event.target.value)}>
        {symbols.map((item) => <option key={item} value={item}>{item}</option>)}
      </select>
    </label>}
    timeframePicker={<div className="mia-segment mia-timeframes" role="group" aria-label="Chart timeframe">
      {timeframes.map((value) => <button type="button" key={value} aria-pressed={value === interval} onClick={() => update('researchTimeframe', value)}>{value}</button>)}
    </div>} />;
}

function DeepEvidenceWorkspace({ symbol, interval, positions, research, researchRequestedAt, marketPicker, timeframePicker, paperPositions }: {
  symbol: string; interval: Timeframe; positions: ReactNode; research: ResearchSnapshot | null; researchRequestedAt: number | null;
  marketPicker: ReactNode; timeframePicker: ReactNode; paperPositions?: readonly SpotPosition[];
}) {
  const { data, loading, error } = useApi<InstrumentSnapshot>(`/api/instrument/${encodeURIComponent(symbol)}?interval=${interval}`,
    { topics: ['scan'], every: 30_000, isolatePath: true });
  // Read-only public candles keep the chart usable while the trading API is unavailable (locked runtime).
  const pub = usePublicCandles(symbol, interval, !data && isRuntimeLocked(error));
  const fallback = error && !data && pub.data ? { candles: pub.data.candles } as InstrumentSnapshot : null;
  const instrument = error ? undefined : data?.instrument?.id;
  const positionLevels = useMemo(() => instrument ? (paperPositions ?? [])
    .filter((position) => position.instrument === instrument)
    .flatMap((position) => [
      { price: position.entry_price, title: 'Paper entry', color: '#49a9f6' },
      { price: position.stop_price, title: 'Paper stop', color: '#ec6e75' },
      ...position.targets.targets.filter((target) => !target.done).map((target) =>
        ({ price: target.price, title: 'Paper target', color: '#a78bfa' })),
    ]) : [], [instrument, paperPositions]);
  return <>
    <Card title="DEEP spot chart" className="mia-market-chart" right={timeframePicker}>
      {marketPicker}
      <ErrorLine e={error} />
      <MarketWindow data={error ? fallback : data} loading={loading} symbol={symbol} interval={interval} positionLevels={positionLevels} />
      <Link className="mia-panel-link" to={`/terminal/${encodeURIComponent(symbol)}`}>Market Terminal <Icon name="arrow" size={15} /></Link>
    </Card>
    {positions}
    <Card title="Strategy architect" className="mia-research" right={<Badge v="Research only" />}>
      <div role="region" aria-label="Strategy architect">
        <SpotEvidence snapshot={error ? null : data} symbol={symbol} interval={interval} />
        <FuturesResearch research={research} requestedAt={researchRequestedAt} />
      </div>
      <Link className="mia-panel-link" to="/ditas">Decision intelligence <Icon name="arrow" size={15} /></Link>
    </Card>
  </>;
}
