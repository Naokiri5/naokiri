import { setImmediate as nextTurn } from 'node:timers/promises';
import { recordOpportunity } from '../ditas/memory.js';
import { marketBreadth } from './bubbles.js';
import { detachWorkerContext, freezeWorkerContext } from './workerContext.js';
import { market } from './store.js';
import { config } from '../config.js';
import { durableSessionStatus } from '../ops/paperSpotEntry.js';
import { assessQuality, bookImpact, bookFreshForExecution } from './quality.js';
import { assessCexAsset, assessDexPair, type SafetyResult } from '../safety/safety.js';
import { classifyRegime, type Regime } from '../regime/regime.js';
import { assessRegimeStability, type RegimeStability } from '../regime/transition.js';
import { STRATEGIES } from '../lab/strategies.js';
import { runConsensus } from '../qci/coordinator.js';
import { decide, type DecisionReport } from '../decision/engine.js';
import { newsContext } from '../news/news.js';
import { printContext } from '../whales/prints.js';
import { correlation } from '../portfolio/correlation.js';
import { accountState, openPositions, type AccountState } from '../portfolio/ledger.js';
import { currentPolicy, DEFAULT_POLICY, type RiskPolicy } from '../risk/policy.js';
import { strategyStats, type StrategyStats } from '../lab/lab.js';
import { readIndicators } from '../workers/indicators.js';
import { getControl } from '../core/mode.js';
import { uid } from '../core/util.js';
import { ScanLedger } from './scanLedger.js';
import { paperSettlementCursor } from '../exec/fillEvents.js';
import { INTERVAL_MS } from './types.js';
import { timed, record } from '../core/latency.js';
import { bus } from '../core/bus.js';
import type { Candidate, WorkerContext } from '../workers/types.js';

/** Part 1 universal scanner + Part 16.8 rejection intelligence. One scanner; QHEF only schedules it. */
export interface BoardRow {
  instrumentId: string; symbol: string; base: string; price: number; changePct: number; quoteVolume: number;
  regime: Regime; regimeStability: RegimeStability; safety: SafetyResult['status']; quality: string; qualityIssues: string[]; spreadBps: number | null;
  rsi1h: number | null; trend1h: string; signals: string[]; lastDecision?: { id: string; decision: string; score: number; at: number };
  bullish: number; bearish: number;
}
export const board = new Map<string, BoardRow>();
export const rejections: { at: number; symbol: string; stage: string; reason: string }[] = [];
const ledger = new ScanLedger();
/** Signals denied only for capacity, held until a settlement frees capacity or their candle is superseded. */
export const waitingCandidates = (nowTs = Date.now()) => ledger.waitingList(nowTs);
export const _scanTest = { reset: () => ledger.clear() };
const lastDecisions: DecisionReport[] = [];
export const recentDecisions = () => lastDecisions.slice(-100).reverse();

export function rejectLog(symbol: string, stage: string, reason: string) {
  rejections.push({ at: Date.now(), symbol, stage, reason }); if (rejections.length > 500) rejections.splice(0, rejections.length - 500);
}

/** What a candidate's context reads from the store: the risk policy, the account, the strategy's backtest stats. */
export interface ScanStoreInputs { policy: RiskPolicy; account: AccountState; strategyStats: StrategyStats }
export const sqliteScanInputs = (cand: Candidate): ScanStoreInputs =>
  ({ policy: currentPolicy()?.policy ?? DEFAULT_POLICY, account: accountState(), strategyStats: strategyStats(cand.strategyId) });

/** Open positions that move with `instrumentId` at or above the policy threshold; an unknown correlation counts. */
export function correlatedOpenCount(positions: readonly { instrument: string }[], instrumentId: string, threshold: number): number {
  return positions.filter((p) => { const c = correlation(p.instrument, instrumentId); return c == null || c >= threshold; }).length;
}

export function buildCandidateContext(cand: Candidate, inputs: ScanStoreInputs = sqliteScanInputs(cand)) {
  const d = market.deep.get(cand.instrumentId)!;
  const observed = market.tickers.get(cand.instrumentId);
  const t = observed ? { ...observed } : null;
  const quoteSampledAtMs = Date.now();
  const btc = market.deep.get('crypto:binance:BTCUSDT');
  const pol = inputs.policy;
  const acct = inputs.account;
  const stopPct = (cand.signal.entryRef - cand.signal.stop) / cand.signal.entryRef;
  const equity = acct.equity > 0 ? acct.equity : 10_000;
  const intended = Math.min((equity * pol.riskPerTradePct) / 100 / stopPct, equity * pol.maxPositionNotionalPct / 100);
  const imp = bookImpact(d.book, 'buy', Math.max(intended, 10));
  const ss = inputs.strategyStats;
  const asOf = Date.now();
  const frameQuality = Object.fromEntries((['15m', '1h', '4h'] as const).map(iv => [iv, assessQuality(cand.instrumentId, iv, asOf)]));
  const btcQuality = { '1h': assessQuality('crypto:binance:BTCUSDT', '1h', asOf), '4h': assessQuality('crypto:binance:BTCUSDT', '4h', asOf) };
  const context = detachWorkerContext({
    candidate: cand,
    f: Object.fromEntries((['15m', '1h', '4h'] as const).map(iv => [iv, frameQuality[iv].status === 'FAIL' ? null : d.engines[iv].last])),
    frameQuality: { ...frameQuality, btc1h: btcQuality['1h'], btc4h: btcQuality['4h'] },
    btc1h: btcQuality['1h'].status === 'FAIL' ? null : btc?.engines['1h'].last ?? null, btc4h: btcQuality['4h'].status === 'FAIL' ? null : btc?.engines['4h'].last ?? null,
    ticker: t ? { last: t.last, changePct: t.changePct, quoteVolume: t.quoteVolume, trades: t.trades, high: t.high, low: t.low } : null,
    impact: imp ? { spreadBps: imp.spreadBps, impactBps: imp.impactBps, depth1pct: imp.depth1pct, filledFully: imp.filledFully, bookImbalance: imp.bookImbalance } : null,
    intendedNotional: intended, feeRate: pol.feeRate,
    quality: assessQuality(cand.instrumentId), safety: assessCexAsset(cand.instrumentId),
    news: newsContext(cand.base), prints: printContext(cand.instrumentId),
    corrToBtc: cand.instrumentId.endsWith('BTCUSDT') ? null : correlation(cand.instrumentId, 'crypto:binance:BTCUSDT'),
    breadth: marketBreadth(),
    strategyStats: ss ? { trades: ss.trades, expectancyR: ss.expectancyR, profitFactor: ss.profitFactor } : null,
  });
  return { context, proposalTicker: { ticker: t, quoteSampledAtMs } };
}

export function buildContext(cand: Candidate): WorkerContext {
  return buildCandidateContext(cand).context;
}

function captureProposalContext(candidate: Candidate, reason: string) {
  const { context, proposalTicker } = buildCandidateContext(candidate);
  const proposal = recordOpportunity({ kind: 'PROPOSAL', instrumentId: candidate.instrumentId, strategyId: candidate.strategyId,
    dedupeKey: `proposal:${candidate.id}`, reason, candidate: context.candidate, ctx: context, proposalTicker });
  if (!proposal.snapshotId) throw new Error('WORKER_SNAPSHOT_UNAVAILABLE');
  return freezeWorkerContext({ ...context, memorySnapshotId: proposal.snapshotId });
}

/**
 * Shared by every store's scan loop: the pure steps of one scan (reads only market memory and the given control), so
 * the incumbent SQLite loop below and the PostgreSQL loop (decision/postgresScan.ts) apply the same screening.
 */
export type ScanControl = { mode: string; disabledStrategies: readonly string[] };
export type ScanSession = { state: string; environment: string; mind: string } | null;

/** Online paper scans wait for a RUNNING PAPER spot session before consuming any candle as a decision. */
export function paperScanAwaitsSession(ctl: ScanControl, offline: boolean, session: () => ScanSession): boolean {
  const duringOnlinePaper = !offline && (ctl.mode === 'PAPER' || ctl.mode === 'APPROVAL');
  const live = duringOnlinePaper ? session() : null;
  return duringOnlinePaper && (live?.state !== 'RUNNING' || live.environment !== 'PAPER' || live.mind !== 'SPOT_PAPER');
}

/** One instrument's board row from market memory (published to the board), or null when its market data is absent. */
export function scanInstrument(id: string) {
  const inst = market.instruments.get(id); const d = market.deep.get(id); const t = market.tickers.get(id);
  if (!inst || !d || !t) return null;
  const f1 = d.engines['1h'].last;
  const q = assessQuality(id); const safety = assessCexAsset(id); const reg = classifyRegime(f1); const stab = assessRegimeStability(d.engines['1h'].history);
  const imp = bookImpact(d.book, 'buy', 1000);
  const ind = readIndicators({ '15m': d.engines['15m'].last, '1h': f1, '4h': d.engines['4h'].last });
  const row: BoardRow = {
    instrumentId: id, symbol: inst.symbol, base: inst.base, price: t.last, changePct: t.changePct, quoteVolume: t.quoteVolume, regime: reg.regime, regimeStability: stab.stability,
    safety: safety.status, quality: q.status, qualityIssues: q.issues, spreadBps: imp?.spreadBps ?? null, rsi1h: f1?.rsi14 ?? null,
    trend1h: !f1 ? 'n/a' : f1.ema20 > f1.ema50 ? 'up' : 'down', signals: [], lastDecision: board.get(id)?.lastDecision,
    bullish: ind.filter((x) => (x.signal ?? 0) > 0.25).length, bearish: ind.filter((x) => (x.signal ?? 0) < -0.25).length,
  };
  board.set(id, row);
  return { id, inst, d, f1, q, safety, reg, stab, row };
}
export type ScannedInstrument = NonNullable<ReturnType<typeof scanInstrument>>;
type Strategy = (typeof STRATEGIES)[number];

/** The skipped-signal record when an instrument has no closed 1h candle. */
export const noCandlesRecord = (id: string) => ({ kind: 'NO_SIGNAL' as const, instrumentId: id,
  dedupeKey: `scan:no-candles:${id}:${Math.floor(Date.now() / 3600000)}`, reason: 'No closed 1h candles available' });

/** A strategy's ledger key on the instrument's last closed candle, and when its signal may be acted on. */
export function scanKey(id: string, s: Strategy, candleT: number) {
  return { key: `${id}:${s.id}:${candleT}`, candleT, sinceTs: candleT + INTERVAL_MS[s.interval], expiresAt: candleT + 2 * INTERVAL_MS['1h'] };
}

/**
 * One strategy's screen on the instrument's closed candle, after the ledger chose to evaluate it: a skipped-signal
 * record to keep (with a rejection-log line for data and safety), nothing (a signal waiting for a paper session), or
 * a signal to take through the full pipeline. A signal is added to the board row as soon as it exists.
 */
export type StrategyScreen =
  | { kind: 'record'; record: { kind: 'NO_SIGNAL' | 'REJECTED'; instrumentId: string; strategyId: string; dedupeKey: string; reason: string }; reject?: { stage: string; reason: string } }
  | { kind: 'skip' }
  | { kind: 'signal'; signal: NonNullable<ReturnType<Strategy['generate']>> };
export function screenStrategy(x: ScannedInstrument, s: Strategy, key: string, awaitingPaperSession: boolean): StrategyScreen {
  const { id, q, safety, reg, stab, row } = x;
  const record = (kind: 'NO_SIGNAL' | 'REJECTED', reason: string, reject?: { stage: string; reason: string }): StrategyScreen =>
    ({ kind: 'record', record: { kind, instrumentId: id, strategyId: s.id, dedupeKey: `scan:${key}`, reason }, ...(reject ? { reject } : {}) });
  if (q.status === 'FAIL') return record('REJECTED', `Data quality: ${q.issues.join('; ')}`, { stage: 'data-quality', reason: q.issues.join('; ') });
  if (!s.suitableRegimes.includes(reg.regime)) return record('NO_SIGNAL', `Regime ${reg.regime} unsuitable for strategy ${s.version}`);
  // Hysteresis: a suitable regime must be confirmed, not just read on one candle or flipping (regime/transition.ts).
  if (stab.stability !== 'STABLE') return record('NO_SIGNAL', `Regime ${stab.stability}: ${stab.reason}`);
  const sig = s.generate(x.f1!);
  if (!sig) return record('NO_SIGNAL', `Strategy ${s.version}: no entry condition`);
  row.signals.push(s.id);
  // Board signals remain visible while awaiting authorization. Do not consume their candle as a decision.
  if (awaitingPaperSession) return { kind: 'skip' };
  if (!safety.eligibleForAutomation) return record('REJECTED', `Safety: ${safety.reasons.join('; ')}`,
    { stage: 'safety', reason: `${s.id}: ${safety.status} — ${safety.reasons.join('; ')}` });
  return { kind: 'signal', signal: sig };
}

/** The scan's candidate for a signal on the instrument's closed candle. */
export function scanCandidate(x: ScannedInstrument, s: Strategy, signal: NonNullable<ReturnType<Strategy['generate']>>): Candidate {
  const { id, inst, f1, reg } = x;
  return { id: uid('cand'), eventId: `${inst.symbol}:${s.interval}:${f1!.t}`, traceId: uid('trace'), instrumentId: id, symbol: inst.symbol, base: inst.base, market: 'crypto', venue: 'binance',
    strategyId: s.id, strategyVersion: s.version, interval: s.interval, signal, regime: reg.regime, createdAt: Date.now() };
}

/** Never turn a waiting key's old signal into a new decision after its candle expired or was superseded during QCI. */
export const candleSuperseded = (id: string, candleT: number, expiresAt: number) =>
  Date.now() >= expiresAt || market.deep.get(id)?.engines['1h'].last?.t !== candleT;

/** Publish a decision to the board, the rejection log and the recent-decision list. */
export function publishScanDecision(x: ScannedInstrument, s: Strategy, rep: DecisionReport, qci: { reason_codes: string[] }) {
  x.row.lastDecision = { id: rep.id, decision: rep.decision, score: rep.opportunity.score, at: Date.now() };
  if (rep.decision === 'REJECTED' || rep.decision === 'INSUFFICIENT_DATA') rejectLog(x.inst.symbol, 'decision', `${s.id}: ${rep.decision} — ${[...qci.reason_codes, ...(rep.risk?.reasonCodes ?? [])].slice(0, 3).join('; ')}`);
  lastDecisions.push(rep); if (lastDecisions.length > 300) lastDecisions.shift();
}

/** A failing candidate never aborts the scan for the rest of the universe; it is retried next cycle. */
export function scanCandidateFailed(scanLedger: ScanLedger, key: string, symbol: string, s: Strategy, e: unknown) {
  scanLedger.forget(key); rejectLog(symbol, 'error', `${s.id}: ${String((e as { message?: unknown })?.message ?? e).slice(0, 200)}`);
}

/** Close a scan: prune the ledger, record the cycle, publish it. */
export function finishScan(scanLedger: ScanLedger, t0: number, candidates: number) {
  scanLedger.prune(Date.now());
  record('scan.cycle', performance.now() - t0);
  market.lastScanAt = Date.now();
  bus.publish('scan', { at: market.lastScanAt, universe: market.universe.length, candidates });
}

export async function scanOnce(onDecision?: (r: DecisionReport, snapshotId?: string) => void, continueScan?: () => boolean) {
  const t0 = performance.now();
  const ctl = getControl();
  const awaitingPaperSession = paperScanAwaitsSession(ctl, config.offline, durableSessionStatus);
  let candidates = 0;
  const settlementCursor = paperSettlementCursor();
  ledger.beginScan();
  for (const id of market.universe) {
    // Scheduled scans give due protection timers a turn between instruments.
    if (continueScan) {
      await nextTurn();
      if (!continueScan()) return { candidates, universe: market.universe.length, settlementCursor };
    }
    const x = scanInstrument(id);
    if (!x) continue;
    const { inst, f1 } = x;
    if (!f1) { recordOpportunity(noCandlesRecord(id)); continue; }
    for (const s of STRATEGIES) {
      if (ctl.disabledStrategies.includes(s.id)) continue;
      const { key, candleT, sinceTs, expiresAt } = scanKey(id, s, f1.t);
      const observedAt = Date.now();
      ledger.restore(key, { instrumentId: id, strategyId: s.id }, sinceTs, expiresAt, observedAt, settlementCursor);
      const verdict = ledger.verdict(key, observedAt, settlementCursor);
      if (verdict !== 'EVALUATE') continue;
      const screen = screenStrategy(x, s, key, awaitingPaperSession);
      if (screen.kind === 'record') { recordOpportunity(screen.record); if (screen.reject) rejectLog(inst.symbol, screen.reject.stage, screen.reject.reason); continue; }
      if (screen.kind === 'skip') continue;
      candidates++;
      try {
      const cand = scanCandidate(x, s, screen.signal);
      const ctx = captureProposalContext(cand, screen.signal.reasons.join('; '));
      const qci = await runConsensus(ctx);
      if (continueScan && !continueScan()) return { candidates, universe: market.universe.length, settlementCursor };
      if (candleSuperseded(id, candleT, expiresAt)) { ledger.markProcessed(key); continue; }
      const correlatedOpen = correlatedOpenCount(openPositions(), id, (currentPolicy()?.policy ?? DEFAULT_POLICY).correlationThreshold);
      // A settlement may commit while QCI awaited; record the cursor actually observed just before the decision.
      const decisionCheckpoint = ledger.checkpoint(key, paperSettlementCursor(), expiresAt);
      const rep = decide(ctx.candidate, ctx, qci, ctx.strategyStats, correlatedOpen, undefined, decisionCheckpoint);
      record('pipeline.candidate_to_decision', Date.now() - cand.createdAt);
      publishScanDecision(x, s, rep, qci);
      // A capacity-only denial waits for a settlement; any other outcome ends this key for the candle.
      ledger.record(key, { instrumentId: id, strategyId: s.id }, rep.risk, decisionCheckpoint.settlementCursor, expiresAt, Date.now());
      onDecision?.(rep, ctx.memorySnapshotId);
      } catch (e: any) {
        scanCandidateFailed(ledger, key, inst.symbol, s, e);
      }
    }
  }
  finishScan(ledger, t0, candidates);
  return { candidates, universe: market.universe.length, settlementCursor };
}

/** Manual owner/Scanner "analyze now" for any instrument & strategy. Runs the full pipeline even with no live signal → evaluation only. */
/** What manual analysis reads from market memory, refreshing the deep data on demand when it is absent or stale. */
export async function analysisMarket(id: string) {
  const inst = market.instruments.get(id); if (!inst) throw new Error('unknown instrument');
  const held = market.deep.get(id);
  if (!held || !held.engines['1h'].last || !bookFreshForExecution(held.book)) {
    const { refreshDeep } = await import('./fabric.js'); await timed('analyze.ondemand', () => refreshDeep([id]));
  }
  const d = market.deep.get(id)!; const f1 = d.engines['1h'].last; const reg = classifyRegime(f1); const stab = assessRegimeStability(d.engines['1h'].history);
  const ind = readIndicators({ '15m': d.engines['15m'].last, '1h': f1, '4h': d.engines['4h'].last });
  return { id, inst, f1, reg, stab, ind };
}
export type AnalysisMarket = Awaited<ReturnType<typeof analysisMarket>>;
export type ManualNoSignal = { instrumentId: string; status: string; reason: string; indicators: ReturnType<typeof readIndicators>; regime: Regime; safety: SafetyResult; quality: ReturnType<typeof assessQuality> };

/** The first strategy (or the named one) whose entry condition holds, as a MANUAL candidate; null when none does. */
export function manualCandidate(a: AnalysisMarket, strategyId?: string): { cand: Candidate; reason: string } | null {
  const { id, inst, f1, reg, stab } = a;
  const strategies = strategyId ? STRATEGIES.filter((s) => s.id === strategyId) : STRATEGIES;
  for (const s of strategies) {
    const sig = f1 && s.suitableRegimes.includes(reg.regime) && stab.stability === 'STABLE' ? s.generate(f1) : null;
    if (!sig) continue;
    const cand: Candidate = { id: uid('cand'), eventId: `${inst.symbol}:manual:${Date.now()}`, traceId: uid('trace'), instrumentId: id, symbol: inst.symbol, base: inst.base, market: 'crypto', venue: 'binance', strategyId: s.id, strategyVersion: s.version, interval: s.interval, signal: sig, regime: reg.regime, createdAt: Date.now() };
    return { cand, reason: sig.reasons.join('; ') };
  }
  return null;
}

/** Manual analysis with no entry condition: the NO_SIGNAL record to store and the answer to return. */
export function manualNoSignal(a: AnalysisMarket, strategyId?: string): { record: { kind: 'NO_SIGNAL'; instrumentId: string; strategyId?: string; dedupeKey: string; reason: string }; result: ManualNoSignal } {
  const { id, reg, stab, ind } = a;
  return {
    record: { kind: 'NO_SIGNAL', instrumentId: id, strategyId, dedupeKey: `manual:${id}:${uid('analysis')}`, reason: `No strategy entry condition (regime ${reg.regime})` },
    result: { instrumentId: id, status: 'NO_SIGNAL', reason: `No strategy entry condition is met (regime ${reg.regime}, ${stab.stability.toLowerCase()}: ${stab.reason}). Nothing to trade - monitoring.`, indicators: ind, regime: reg.regime, safety: assessCexAsset(id), quality: assessQuality(id) },
  };
}

/** A manual decision joins the recent-decisions view the scanner publishes. */
export function publishManualDecision(rep: DecisionReport) {
  lastDecisions.push(rep); if (lastDecisions.length > 300) lastDecisions.shift();
}

export async function analyzeInstrument(id: string, strategyId?: string): Promise<DecisionReport | ManualNoSignal> {
  const a = await analysisMarket(id);
  const found = manualCandidate(a, strategyId);
  if (found) {
    const ctx = captureProposalContext(found.cand, found.reason);
    const qci = await runConsensus(ctx);
    const rep = decide(ctx.candidate, ctx, qci, ctx.strategyStats, 0, 'MANUAL');
    publishManualDecision(rep);
    return rep;
  }
  const { record: noSignal, result } = manualNoSignal(a, strategyId);
  recordOpportunity(noSignal);
  return result;
}
export function dexBoard() { return market.dex.map((p) => ({ ...p, safety: assessDexPair(p) })).sort((a, b) => (b.volume24h ?? -1) - (a.volume24h ?? -1)); }
