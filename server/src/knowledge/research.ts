import { setImmediate } from 'node:timers/promises';
import { all, get, readSnapshot, run, tx, J, P } from '../db/db.js';
import { uid, sha256 } from '../core/util.js';
import { audit } from '../core/audit.js';
import { config } from '../config.js';
import { fetchHistory } from '../lab/lab.js';
import { assertStrategyHistory, backtest, type BtTrade } from '../lab/backtest.js';
import { STRATEGIES, strategyById, type StrategyDef } from '../lab/strategies.js';
import { classifyRegime } from '../regime/regime.js';
import { FeatureEngine } from '../features/indicators.js';
import { INTERVAL_MS, type Candle, type Interval } from '../market/types.js';
import { researchSpec, findConcept } from './concepts.js';
import { currentPolicy, DEFAULT_POLICY } from '../risk/policy.js';

/**
 * Quantitative Research Laboratory (Parts 6–7). Reuses MIA's backtester, strategy capsules, regime classifier and
 * candle provider. Every run is stored immutably with its data hash, parameters, seeds and code version so it can be
 * reproduced. Results are evidence for humans and the Strategy Lab — never a trade authorization.
 */
export const RESEARCH_VERSION = 'kb-research@1.1.0';
export type ExperimentKind = 'volatility_clustering' | 'return_autocorrelation' | 'strategy_walkforward';
const sha = sha256; // shared helper (core/util.ts)
const INTERVALS: Interval[] = ['15m', '1h', '4h'];
const EXPECTED_SHORTFALL_ALPHA = 0.95;

// ── Project 1: historical market-data store ─────────────────────────────────
export function storeCandles(instrument: string, interval: Interval, candles: Candle[], source = 'binance') {
  tx(() => { for (const c of candles) run('INSERT OR REPLACE INTO research_candles(instrument,interval,t,o,h,l,c,v,close_time,source,fetched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', instrument, interval, c.t, c.o, c.h, c.l, c.c, c.v, c.closeTime ?? null, source, Date.now()); });
}
export function storedCandles(instrument: string, interval: Interval, limit = 100_000, cutoff = Date.now()): Candle[] {
  return all<any>(`SELECT t,o,h,l,c,v,close_time FROM (
    SELECT t,o,h,l,c,v,close_time FROM research_candles WHERE instrument=? AND interval=?
      AND t<=? AND (close_time IS NULL OR close_time<?) ORDER BY t DESC LIMIT ?
  ) ORDER BY t`, instrument, interval, cutoff - INTERVAL_MS[interval], cutoff, limit)
    .map((r) => ({ t: r.t, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v, closeTime: r.close_time ?? undefined }));
}
/** Closed candles for research: refreshed from the provider when online, otherwise the stored history only. */
export async function researchCandles(symbol: string, interval: Interval, bars: number): Promise<{ candles: Candle[]; origin: 'PROVIDER+STORE' | 'STORE_ONLY' }> {
  if (!/^[A-Z0-9]{5,20}$/.test(symbol)) throw new Error('invalid symbol');
  if (!INTERVALS.includes(interval)) throw new Error('interval must be 15m, 1h or 4h');
  const cutoff = Date.now();
  let origin: 'PROVIDER+STORE' | 'STORE_ONLY' = 'STORE_ONLY';
  if (!config.offline) {
    try {
      const refreshed = await fetchHistory(symbol, interval, bars, cutoff);
      if (refreshed.length) {
        storeCandles(symbol, interval, refreshed);
        origin = 'PROVIDER+STORE';
      }
    } catch (error) {
      if (!storedCandles(symbol, interval, 1, cutoff).length) {
        const detail = error instanceof Error ? error.message : 'unknown error';
        throw new Error(`no stored history and provider failed: ${detail}`);
      }
    }
  }
  const candles = storedCandles(symbol, interval, bars, cutoff);
  const gaps = candles.slice(1).filter((c, i) => c.t - candles[i].t !== INTERVAL_MS[interval]).length;
  if (gaps) throw new Error(`stored history for ${symbol} ${interval} has ${gaps} gap(s); refresh it before research`);
  return { candles, origin };
}
export function candleInventory() { return all('SELECT instrument, interval, COUNT(*) bars, MIN(t) first, MAX(t) last, MAX(fetched_at) fetched FROM research_candles GROUP BY instrument, interval ORDER BY instrument, interval'); }
const dataHash = (c: Candle[]) => sha(c.map((x) => `${x.t},${x.o},${x.h},${x.l},${x.c},${x.v}`).join(';'));

async function loadResearchSnapshot(symbol: string, interval: Interval, bars: number, expectDataHash?: string) {
  const { candles, origin } = await researchCandles(symbol, interval, bars);
  const digest = dataHash(candles);
  if (expectDataHash && digest !== expectDataHash) {
    throw Object.assign(new Error('The available candle history does not match the saved data hash.'), { statusCode: 409 });
  }
  return {
    candles, dataHash: digest,
    dataset: { symbol, interval, bars: candles.length, from: candles[0]?.t, to: candles.at(-1)?.t, source: 'Binance public klines', origin },
  };
}
type ResearchSnapshot = Awaited<ReturnType<typeof loadResearchSnapshot>>;

// ── statistics ──────────────────────────────────────────────────────────────
export const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / (x.length || 1);
export function acf(x: number[], lag: number) {
  const m = mean(x); let num = 0, den = 0;
  for (let i = 0; i < x.length; i++) { den += (x[i] - m) ** 2; if (i >= lag) num += (x[i] - m) * (x[i - lag] - m); }
  return den ? num / den : 0;
}
function lnGamma(z: number): number {
  const g = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let x = z, y = z, tmp = x + 5.5; tmp -= (x + 0.5) * Math.log(tmp); let ser = 1.000000000190015; for (const c of g) ser += c / ++y; return -tmp + Math.log((2.5066282746310005 * ser) / x);
}
/** Regularized upper incomplete gamma Q(a, x) — chi-square survival function is Q(k/2, x/2). */
function gammaQ(a: number, x: number): number {
  if (x <= 0) return 1;
  if (x < a + 1) { let sum = 1 / a, del = sum, ap = a; for (let n = 0; n < 500; n++) { ap++; del *= x / ap; sum += del; if (Math.abs(del) < Math.abs(sum) * 1e-14) break; } return 1 - sum * Math.exp(-x + a * Math.log(x) - lnGamma(a)); }
  let b = x + 1 - a, c = 1e300, d = 1 / b, h = d;
  for (let i = 1; i < 500; i++) { const an = -i * (i - a); b += 2; d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300; c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300; d = 1 / d; const del = d * c; h *= del; if (Math.abs(del - 1) < 1e-14) break; }
  return Math.exp(-x + a * Math.log(x) - lnGamma(a)) * h;
}
export const chiSquareSurvival = (q: number, k: number) => gammaQ(k / 2, q / 2);
/** Ljung–Box Q statistic over lags 1..m and its chi-square(m) p-value (assumes i.i.d. under the null). */
export function ljungBox(x: number[], m: number) { const n = x.length; let q = 0; for (let k = 1; k <= m; k++) q += acf(x, k) ** 2 / (n - k); q *= n * (n + 2); return { q, df: m, p: chiSquareSurvival(q, m) }; }
export function rng(seed: number) { let s = seed >>> 0 || 1; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }
function shuffle<T>(a: T[], r: () => number) { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; }
const logReturns = (c: Candle[]) => c.slice(1).map((x, i) => Math.log(x.c / c[i].c)).filter(Number.isFinite);
const round = (x: number, d = 4) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : x);

/** F48 over equal-weight, signed losses. Include the fractional boundary scenario in the upper tail. */
function empiricalTailMass(count: number, alpha: number): number {
  const mass = count * (1 - alpha);
  const nearest = Math.round(mass);
  // Decimal cutoffs such as 0.95 can land a few ulps past a whole scenario.
  return nearest > 0 && Math.abs(mass - nearest) <= count * Number.EPSILON ? nearest : mass;
}

export function empiricalExpectedShortfall(losses: readonly number[], alpha: number): number | null {
  if (!(alpha > 0 && alpha < 1) || !losses.length) return null;
  const sorted = [...losses];
  if (!sorted.every(Number.isFinite)) return null;
  sorted.sort((a, b) => b - a);
  const tailMass = empiricalTailMass(losses.length, alpha);
  let average = 0;
  for (let i = 0; i < Math.ceil(tailMass); i++) {
    const weight = Math.min(1, tailMass - i) / tailMass;
    average += sorted[i] * weight;
  }
  return Number.isFinite(average) ? average : null;
}

// ── Projects 4/5/8: experiments ─────────────────────────────────────────────
function volatilityClustering(c: Candle[], seed: number) {
  const r = logReturns(c); if (r.length < 300) throw new Error(`need ≥300 returns, have ${r.length}`);
  const abs = r.map(Math.abs); const lags = Array.from({ length: 10 }, (_, i) => i + 1);
  const absAcf = lags.map((k) => acf(abs, k)); const stat = absAcf.reduce((a, b) => a + b, 0);
  const rand = rng(seed); const nullStats = Array.from({ length: 200 }, () => { const s = shuffle(abs, rand); return lags.reduce((t, k) => t + acf(s, k), 0); });
  const pEmp = (nullStats.filter((s) => s >= stat).length + 1) / (nullStats.length + 1);
  const half = Math.floor(abs.length / 2); const halfStat = [abs.slice(0, half), abs.slice(half)].map((h) => lags.reduce((t, k) => t + acf(h, k), 0));
  const lbAbs = ljungBox(abs, 10), lbSq = ljungBox(r.map((x) => x * x), 10), lbRaw = ljungBox(r, 10);
  const supported = pEmp < 0.01 && lbAbs.p < 0.01 && halfStat.every((h) => h > 0);
  return {
    results: { n: r.length, absReturnAcf: absAcf.map((v, i) => ({ lag: i + 1, acf: round(v) })), sumAcfLag1to10: round(stat), shuffledNull: { runs: 200, seed, p95: round([...nullStats].sort((a, b) => a - b)[189]), empiricalP: round(pEmp, 5) },
      ljungBoxAbs: { q: round(lbAbs.q, 2), p: lbAbs.p }, ljungBoxSquared: { q: round(lbSq.q, 2), p: lbSq.p }, ljungBoxRawReturns: { q: round(lbRaw.q, 2), p: lbRaw.p, note: 'raw-return autocorrelation shown for contrast' },
      firstHalfStat: round(halfStat[0]), secondHalfStat: round(halfStat[1]) },
    verdict: supported ? 'SUPPORTED' : pEmp < 0.05 ? 'INCONCLUSIVE' : 'NOT_SUPPORTED',
    limitations: ['Ljung–Box p-values assume i.i.d. under the null and finite variance; the shuffle test is the primary evidence.', 'Clustering describes volatility persistence, not price direction — it is not by itself a trading edge.'],
  };
}
function returnAutocorrelation(c: Candle[], seed: number) {
  const r = logReturns(c); if (r.length < 300) throw new Error(`need ≥300 returns, have ${r.length}`);
  const lags = [1, 2, 3, 4, 5]; const ac = lags.map((k) => acf(r, k)); const rand = rng(seed);
  const nullLag1 = Array.from({ length: 200 }, () => acf(shuffle(r, rand), 1)); const pTwo = (nullLag1.filter((v) => Math.abs(v) >= Math.abs(ac[0])).length + 1) / 201;
  const half = Math.floor(r.length / 2); const halves = [r.slice(0, half), r.slice(half)].map((h) => acf(h, 1)); const lb = ljungBox(r, 5);
  const stable = Math.sign(halves[0]) === Math.sign(halves[1]) && Math.sign(halves[0]) === Math.sign(ac[0]);
  const verdict = pTwo < 0.01 && stable ? (ac[0] < 0 ? 'SUPPORTED_MEAN_REVERSION' : 'SUPPORTED_MOMENTUM') : pTwo < 0.05 ? 'INCONCLUSIVE' : 'NOT_SUPPORTED';
  return { results: { n: r.length, acf: ac.map((v, i) => ({ lag: lags[i], acf: round(v) })), lag1ShuffleTwoSidedP: round(pTwo, 5), seed, ljungBox: { q: round(lb.q, 2), p: lb.p }, lag1FirstHalf: round(halves[0]), lag1SecondHalf: round(halves[1]) },
    verdict, limitations: ['Small autocorrelations are usually smaller than round-trip costs; significance is not profitability.', 'Shuffle null destroys volatility clustering too, which can widen the null.'] };
}

/** Part 7 performance metrics from trade R-multiples at fixed fractional risk. */
export function performanceMetrics(trades: BtTrade[], riskPct: number, bars: number, interval: Interval, seed = 7) {
  const rs = trades.map((t) => t.r); const risk = riskPct / 100; let eq = 1, peak = 1, mdd = 0; const rets: number[] = [];
  for (const r of rs) { const ret = risk * r; rets.push(ret); eq *= 1 + ret; peak = Math.max(peak, eq); mdd = Math.max(mdd, (peak - eq) / peak); }
  const m = mean(rets); const sd = Math.sqrt(mean(rets.map((x) => (x - m) ** 2))); const down = Math.sqrt(mean(rets.map((x) => Math.min(0, x) ** 2)));
  const years = (bars * INTERVAL_MS[interval]) / (365.25 * 86400_000); const perYear = years > 0 ? rs.length / years : 0;
  const netReturn = eq - 1; const cagr = years > 0 && eq > 0 ? eq ** (1 / years) - 1 : NaN;
  const gains = rs.filter((r) => r > 0).reduce((a, b) => a + b, 0), losses = -rs.filter((r) => r <= 0).reduce((a, b) => a + b, 0);
  const sorted = [...rets].sort((a, b) => a - b); const tail = sorted.slice(0, Math.max(1, Math.floor(sorted.length * 0.05)));
  // Accumulate each resample in draw order without allocating a trade-sized array 1,000 times.
  const rand = rng(seed);
  const boots: number[] = [];
  if (rs.length) {
    for (let sample = 0; sample < 1000; sample++) {
      let sum = 0;
      for (let i = 0; i < rs.length; i++) sum += rs[Math.floor(rand() * rs.length)] ?? 0;
      boots.push(sum / rs.length);
    }
    boots.sort((a, b) => a - b);
  }
  const exposureBars = trades.reduce((s, t) => s + Math.max(1, t.bars), 0);
  const expectedShortfall = empiricalExpectedShortfall(rs.map(r => -r), EXPECTED_SHORTFALL_ALPHA);
  return {
    trades: rs.length, netReturn: round(netReturn), cagr: round(cagr), volatilityPerTrade: round(sd), sharpePerTrade: round(sd ? m / sd : NaN), sharpeAnnualized: round(sd ? (m / sd) * Math.sqrt(perYear) : NaN),
    sortinoAnnualized: round(down ? (m / down) * Math.sqrt(perYear) : NaN), maxDrawdown: round(mdd), calmar: round(mdd ? cagr / mdd : NaN), profitFactor: round(losses ? gains / losses : gains ? Infinity : NaN),
    winRate: round(rs.length ? rs.filter((r) => r > 0).length / rs.length : NaN), expectancyR: round(rs.length ? mean(rs) : NaN), expectancyR95CI: rs.length ? [round(boots[25]), round(boots[974])] : null,
    turnoverTradesPerYear: round(perYear, 1), exposure: round(bars ? exposureBars / bars : NaN), cvar5: round(mean(tail)), costsIncluded: 'fees both sides + spread + slippage (lab/backtest.ts cost model)',
    expectedShortfall: {
      formulaId: 'F48', formulaVersion: '1', method: 'EQUAL_WEIGHT_EMPIRICAL',
      alpha: EXPECTED_SHORTFALL_ALPHA, unit: 'R', lossConvention: 'NEGATIVE_NET_R',
      population: 'RETAINED_CLOSED_BACKTEST_TRADES', scenarioCount: rs.length,
      tailScenarioMass: empiricalTailMass(rs.length, EXPECTED_SHORTFALL_ALPHA), value: expectedShortfall,
      availability: expectedShortfall !== null ? 'ESTIMATED' : rs.length ? 'UNAVAILABLE' : 'NO_SCENARIOS',
      note: 'Each retained simulated closed trade contributes its net R at equal weight. Historical scenarios may be dependent and omit severe outcomes.',
      financialAuthority: false as const,
    },
    calibration: 'not applicable to rule-based R outcomes — probability forecasts are calibrated in DITAS (ditas/calibration.ts)',
    uncertainty: rs.length < 30 ? `only ${rs.length} trades: metrics are highly uncertain` : 'bootstrap 95% CI shown for expectancy',
  };
}

const WALK_FORWARD_TEST_WINDOWS = 5;
const WALK_FORWARD_EMBARGO_BARS = 24;

/** Prepare a single set of causal windows and market benchmarks for all tested strategies. */
function walkForwardWindows(snapshot: ResearchSnapshot) {
  const { candles, dataset: { interval } } = snapshot;
  if (candles.length < 1500) {
    throw Object.assign(new Error(`need ≥1500 bars for 1 training + ${WALK_FORWARD_TEST_WINDOWS} test windows, have ${candles.length}`), { statusCode: 422 });
  }
  assertStrategyHistory(interval, candles);
  const segmentBars = Math.floor(candles.length / (WALK_FORWARD_TEST_WINDOWS + 1));
  const features = new FeatureEngine();
  return Array.from({ length: WALK_FORWARD_TEST_WINDOWS + 1 }, (_, window) => {
    const start = window * segmentBars;
    const end = window === WALK_FORWARD_TEST_WINDOWS ? candles.length : start + segmentBars;
    const regimeBars: Record<string, number> = {};
    for (let i = start; i < end; i++) {
      features.ingest([candles[i]]);
      const { regime } = classifyRegime(features.last);
      regimeBars[regime] = (regimeBars[regime] ?? 0) + 1;
    }
    const last = candles[end - 1];
    return {
      window, from: candles[start].t, to: candles[end]?.t ?? last.t + INTERVAL_MS[interval], bars: end - start,
      role: window === 0 ? 'TRAINING (warm-up, fixed parameters — reported, not used to select)' : 'OUT_OF_SAMPLE',
      benchmarkBuyHold: round(last.c / candles[start].o - 1), regimeBars,
    };
  });
}

function walkForwardAssumptions() {
  const { feeRate, riskPerTradePct } = currentPolicy()?.policy ?? DEFAULT_POLICY;
  return { costs: { feeRate, slippageBps: 3, spreadBps: 2 }, riskPerTradePct };
}

/** Partition closed trades by entry time, purge boundary crossings and apply the entry embargo. */
function strategyWalkforward(snapshot: ResearchSnapshot, strategy: StrategyDef, seed: number, windows: ReturnType<typeof walkForwardWindows>, assumptions: ReturnType<typeof walkForwardAssumptions>) {
  const { candles, dataset: { symbol, interval } } = snapshot;
  const { costs, riskPerTradePct } = assumptions;
  const bt = backtest(strategy, `crypto:binance:${symbol}`, candles, costs, 1);
  const embargoMs = WALK_FORWARD_EMBARGO_BARS * INTERVAL_MS[interval];
  let purged = 0, embargoed = 0;
  const oosTrades: BtTrade[] = [];
  const evaluated = windows.map((window) => {
    const kept = bt.trades.filter((trade) => {
      if (trade.entryT < window.from || trade.entryT >= window.to) return false;
      if (trade.exitT >= window.to) { purged++; return false; }
      if (window.window > 0 && trade.entryT < window.from + embargoMs) { embargoed++; return false; }
      return true;
    });
    if (window.window > 0) oosTrades.push(...kept);
    return { ...window, metrics: performanceMetrics(kept, riskPerTradePct, window.bars, interval, seed + window.window) };
  });
  const oos = evaluated.slice(1);
  // Aggregate, verdict and regime breakdown use exactly the trades that survived purge AND embargo in each OOS window.
  const positiveWindows = oos.filter((w) => w.metrics.trades > 0 && w.metrics.expectancyR > 0).length;
  const agg = performanceMetrics(oosTrades, riskPerTradePct, candles.length - windows[0].bars, interval, seed);
  const verdict = agg.trades < 30 ? 'INSUFFICIENT_EVIDENCE' : positiveWindows === oos.length && (agg.expectancyR95CI?.[0] ?? -1) > 0 ? 'SUPPORTED' : agg.expectancyR > 0 ? 'INCONCLUSIVE' : 'NOT_SUPPORTED';
  const byRegime: Record<string, { trades: number; expectancyR: number }> = {};
  for (const t of oosTrades) { const g = (byRegime[t.regime] ??= { trades: 0, expectancyR: 0 }); g.expectancyR = (g.expectancyR * g.trades + t.r) / (g.trades + 1); g.trades++; }
  return { results: { strategy: { id: strategy.id, version: strategy.version }, backtestModelVersion: bt.modelVersion, costs, riskPerTradePct, windows: evaluated, outOfSampleAggregate: agg, positiveOosWindows: `${positiveWindows}/${oos.length}`, byRegime, purgedTrades: purged, embargoedTrades: embargoed, embargoBars: WALK_FORWARD_EMBARGO_BARS },
    verdict, limitations: ['Strategy parameters are fixed research defaults (no optimisation), so the training window only warms indicators.', 'Survivorship bias: tested on a currently listed instrument.', 'Paper/backtest fills; real fills may be worse.'] };
}

export interface RunInput {
  conceptId?: string;
  kind: ExperimentKind;
  symbol: string;
  interval: Interval;
  bars?: number;
  strategyId?: string;
  seed?: number;
  expectDataHash?: string;
}

const DEFAULT_RESEARCH_SEED = 42;

function requireResearchOwner(actor: string) {
  if (actor !== 'owner') throw new Error('only the owner may run research experiments');
}

function linkedResearchSpec(kind: ExperimentKind, conceptId: string | undefined, symbol: string, interval: Interval, strategyId?: string) {
  if (!conceptId) return null;
  const concept = findConcept(conceptId);
  if (!concept) throw new Error('concept not found');
  const experiment = P<{ experiment?: ExperimentKind }>(concept.card).experiment;
  if (experiment !== kind) throw new Error(`concept "${concept.name}" is tested by ${experiment ?? 'no defined experiment'}, not ${kind}`);
  return researchSpec(concept.id, { symbol, interval, strategyId });
}

interface ResearchResult {
  results: object;
  verdict: string;
  limitations: string[];
}

/** Record an experiment and its audit event in the caller's write transaction. */
function insertResearchExperiment(actor: string, snapshot: ResearchSnapshot, entry: ResearchResult & {
  kind: ExperimentKind | 'strategy_comparison';
  conceptId?: string;
  hypothesis: string;
  spec: object;
}) {
  const rec = {
    id: uid('exp'), created_at: Date.now(), kind: entry.kind, concept_id: entry.conceptId ?? null,
    hypothesis: entry.hypothesis, spec: J(entry.spec), dataset: J(snapshot.dataset), data_hash: snapshot.dataHash,
    results: J(entry.results), verdict: entry.verdict, limitations: J(entry.limitations),
    code_version: `${RESEARCH_VERSION}+${process.env.MIA_GIT_SHA ?? 'local'}`,
  };
  run('INSERT INTO research_experiments(id,created_at,kind,concept_id,hypothesis,spec,dataset,data_hash,results,verdict,limitations,code_version,hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    rec.id, rec.created_at, rec.kind, rec.concept_id, rec.hypothesis, rec.spec, rec.dataset, rec.data_hash, rec.results, rec.verdict, rec.limitations, rec.code_version, sha(J(rec)));
  audit(actor, 'research.experiment', { id: rec.id, kind: rec.kind, verdict: rec.verdict });
  return rec.id;
}

function insertTrial(actor: string, snapshot: ResearchSnapshot, input: {
  kind: ExperimentKind;
  strategyId?: string;
  seed: number;
  spec: ReturnType<typeof linkedResearchSpec>;
}, out: ResearchResult) {
  const { symbol, interval } = snapshot.dataset;
  const { kind, strategyId, seed, spec } = input;
  const priorTrials = get<{ n: number }>("SELECT COUNT(*) n FROM research_experiments WHERE kind=? AND json_extract(dataset,'$.symbol')=? AND json_extract(dataset,'$.interval')=? AND COALESCE(json_extract(spec,'$.strategyId'),'')=?",
    kind, symbol, interval, strategyId ?? '')!.n;
  const limitations = [...out.limitations, 'Confirm historical results on independent data before drawing conclusions about future performance.'];
  if (priorTrials) limitations.push(`${priorTrials} earlier run(s) of this test on the same market and interval. Repeated testing raises false-discovery risk.`);
  return insertResearchExperiment(actor, snapshot, {
    kind, conceptId: spec?.conceptId, hypothesis: spec?.hypothesis ?? `${kind} on ${symbol} ${interval}`,
    spec: { ...spec, strategyId: strategyId ?? null, seed }, verdict: out.verdict,
    results: { ...out.results, trialNumber: priorTrials + 1 }, limitations,
  });
}

export async function runExperiment(actor: string, input: RunInput) {
  requireResearchOwner(actor);
  const { kind, interval } = input;
  const symbol = input.symbol.toUpperCase();
  const seed = input.seed ?? DEFAULT_RESEARCH_SEED;
  const bars = Math.min(8000, Math.max(500, input.bars ?? 3000));
  const strategyId = kind === 'strategy_walkforward' ? input.strategyId ?? 'trend_pullback' : undefined;
  const { spec, assumptions } = readSnapshot(() => ({
    spec: linkedResearchSpec(kind, input.conceptId, symbol, interval, strategyId),
    assumptions: walkForwardAssumptions(),
  }));
  const snapshot = await loadResearchSnapshot(symbol, interval, bars, input.expectDataHash);
  let out: ResearchResult;
  if (kind === 'volatility_clustering') out = volatilityClustering(snapshot.candles, seed);
  else if (kind === 'return_autocorrelation') out = returnAutocorrelation(snapshot.candles, seed);
  else {
    const strategy = strategyById(strategyId!);
    if (!strategy) throw new Error('unknown strategy');
    if (strategy.interval !== interval) throw new Error(`strategy ${strategy.id} runs on ${strategy.interval} candles`);
    out = strategyWalkforward(snapshot, strategy, seed, walkForwardWindows(snapshot), assumptions);
  }
  const id = tx(() => insertTrial(actor, snapshot, { kind, strategyId, seed, spec }, out));
  return experimentDetail(id)!;
}

export function listExperiments(limit = 100) {
  return all<any>('SELECT e.id, e.created_at, e.kind, e.concept_id, c.name concept, e.hypothesis, e.verdict, e.dataset, e.data_hash FROM research_experiments e LEFT JOIN kb_concepts c ON c.id = e.concept_id ORDER BY e.created_at DESC, e.rowid DESC LIMIT ?', limit)
    .map((e) => ({ ...e, dataset: P(e.dataset) }));
}
export function experimentDetail(id: string) {
  const e = get<any>('SELECT * FROM research_experiments WHERE id=?', id); if (!e) return null;
  const rec = { ...e, spec: P(e.spec), dataset: P(e.dataset), results: P(e.results), limitations: P(e.limitations) };
  const { hash, ...body } = e; const intact = sha(J({ id: body.id, created_at: body.created_at, kind: body.kind, concept_id: body.concept_id, hypothesis: body.hypothesis, spec: body.spec, dataset: body.dataset, data_hash: body.data_hash, results: body.results, verdict: body.verdict, limitations: body.limitations, code_version: body.code_version })) === hash;
  const datasetInput = { symbol: rec.dataset.symbol, interval: rec.dataset.interval, bars: Math.max(500, rec.dataset.bars), expectDataHash: e.data_hash };
  const reproduce = e.kind === 'strategy_comparison' ? datasetInput : {
    ...datasetInput, kind: e.kind, seed: rec.spec.seed, strategyId: rec.spec.strategyId ?? undefined, conceptId: e.concept_id ?? undefined,
  };
  return { ...rec, integrity: intact ? 'VERIFIED' : 'MISMATCH', reproduce };
}

/** Evaluate registered strategies on a shared historical dataset and commit the comparison as a unit. */
export async function compareStrategies(actor: string, symbol: string, interval: Interval = '1h', bars = 4000, expectDataHash?: string) {
  requireResearchOwner(actor);
  if (!Number.isInteger(bars) || bars < 1500 || bars > 8000) {
    throw Object.assign(new Error('Choose between 1500 and 8000 bars for a strategy comparison.'), { statusCode: 422 });
  }
  const strategies = STRATEGIES.filter((strategy) => strategy.interval === interval);
  if (!strategies.length) {
    throw Object.assign(new Error(`No registered strategies use ${interval} candles.`), { statusCode: 422 });
  }
  const snapshot = await loadResearchSnapshot(symbol.toUpperCase(), interval, bars, expectDataHash);
  const seed = DEFAULT_RESEARCH_SEED;
  const kind = 'strategy_walkforward';
  const { assumptions, linked } = readSnapshot(() => ({
    assumptions: walkForwardAssumptions(),
    linked: strategies.map((strategy) => ({
      strategy, spec: linkedResearchSpec(kind, 'con_walk_forward_validation', snapshot.dataset.symbol, interval, strategy.id),
    })),
  }));
  const windows = walkForwardWindows(snapshot);
  const evaluated: { strategyId: string; spec: ReturnType<typeof linkedResearchSpec>; out: ReturnType<typeof strategyWalkforward> }[] = [];
  for (const { strategy, spec } of linked) {
    await setImmediate();
    evaluated.push({ strategyId: strategy.id, spec, out: strategyWalkforward(snapshot, strategy, seed, windows, assumptions) });
  }
  return tx(() => {
    const rows = evaluated.map(({ strategyId, spec, out }) => ({
      strategyId, experimentId: insertTrial(actor, snapshot, { kind, strategyId, seed, spec }, out),
      verdict: out.verdict, oos: out.results.outOfSampleAggregate, positiveOosWindows: out.results.positiveOosWindows,
    }));
    const note = 'Each strategy uses the same closed candles, walk-forward windows and execution cost assumptions.';
    const comparisonId = insertResearchExperiment(actor, snapshot, {
      kind: 'strategy_comparison', verdict: 'COMPLETED',
      hypothesis: `Compare the registered strategies after costs on ${snapshot.dataset.symbol} ${interval} candles.`,
      spec: { seed, strategyIds: strategies.map((strategy) => strategy.id), ...assumptions },
      results: { rows, note },
      limitations: ['These tests share one market and time period. Confirm favorable results on independent data before evaluating a strategy for qualification.'],
    });
    return { comparisonId, symbol: snapshot.dataset.symbol, interval, bars, rows, note };
  });
}
/** Project 10: 90-day paper-trading experiment status from the real paper ledger (no simulation). */
export function paperExperimentStatus() {
  const first = get<{ t: number | null }>('SELECT MIN(opened_at) t FROM positions')!.t; const closed = all<any>("SELECT realized_pnl, planned_risk, closed_at FROM positions WHERE status='CLOSED' ORDER BY closed_at");
  const days = first ? (Date.now() - first) / 86400_000 : 0; const rs = closed.map((p) => (p.planned_risk > 0 ? p.realized_pnl / p.planned_risk : 0));
  return { started: first, daysElapsed: Math.floor(days), targetDays: 90, closedTrades: closed.length, expectancyR: rs.length ? round(mean(rs)) : null, winRate: rs.length ? round(rs.filter((r) => r > 0).length / rs.length) : null,
    status: !first ? 'NOT_STARTED' : days >= 90 ? 'COMPLETE' : 'RUNNING', note: 'Measured from actual paper positions. Requires the app to run continuously (hosting, Phase 8).' };
}
