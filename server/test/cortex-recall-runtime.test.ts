import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freshDb, seedInstrument, setBook } from './helpers.js';
import { all, closeDb, get, J, openDb, run } from '../src/db/db.js';
import { getControl, updateControl } from '../src/core/mode.js';
import { verifyAuditChain } from '../src/core/audit.js';
import { acceptPolicy, currentPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { cashBalance, ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { reconcile } from '../src/portfolio/calendar.js';
import { executeExit, submitEntry } from '../src/exec/oms.js';
import { decide, type DecisionReport } from '../src/decision/engine.js';
import { decisionEvidenceHash } from '../src/decision/commitment.js';
import { reconstructTradeChain } from '../src/ditas/evidenceChain.js';
import { canonical } from '../src/core/signing.js';
import { sha256 } from '../src/core/util.js';
import { FeatureEngine } from '../src/features/indicators.js';
import * as formulaCatalog from '../src/knowledge/cognitive/formulaCatalog.js';
import { memoryDetail, memoryEvents, recordOpportunity, verifyMemory } from '../src/ditas/memory.js';
import { captureF02Evidence, readCapturedF02Evidence, readCapturedWorkingMemory, readVerifiedWorkerContextSnapshot } from '../src/ditas/memoryEvidence.js';
import { linkClosedTrades, tradeOutcomes } from '../src/ditas/tradeOutcomes.js';
import type { recallPriorOutcomes } from '../src/ditas/recall.js';
import { strategyById } from '../src/lab/strategies.js';
import { market } from '../src/market/store.js';
import { ingestCandleBatch } from '../src/market/fabric.js';
import { _scanTest, analyzeInstrument, buildContext, scanOnce } from '../src/market/scanner.js';
import { freezeWorkerContext } from '../src/market/workerContext.js';
import { commitConsensus, type ConsensusRow } from '../src/qci/committedEvidence.js';
import { runConsensus } from '../src/qci/coordinator.js';
import { readConsensusDetail } from '../src/qci/perception.js';
import type { Candidate } from '../src/workers/types.js';

type Recall = ReturnType<typeof recallPriorOutcomes>;
const AT = Date.UTC(2026, 11, 1, 12);
const HOUR = 3_600_000;
const STRATEGY = 'trend_pullback';
let folder = '';
let database = '';

/** Closed synthetic candles really trigger the canonical capsule; no strategy/worker mock. */
function seedMarket(at: number) {
  vi.setSystemTime(at);
  market.reset();
  seedInstrument('BTCUSDT');
  const asset = seedInstrument('ETHUSDT', { drift: 0.001, vol: 0.004, seed: 21 });
  market.universe = [asset.inst.id];
  return asset;
}

function snapshotBytes(snapshotId: string) {
  const row = get<{ payload: string }>('SELECT payload FROM ditas_snapshots WHERE id=?', snapshotId);
  if (!row) throw new Error('Expected a persisted DITAS snapshot');
  return row.payload;
}

function snapshotRecall(snapshotId: string): Recall {
  const snapshot = JSON.parse(snapshotBytes(snapshotId)) as { recall: Recall };
  expect(snapshot.recall).toBeDefined();
  return snapshot.recall;
}

function consensusDetail(id: string) {
  const row = get<ConsensusRow>('SELECT * FROM consensus_records WHERE id=?', id);
  if (!row) throw new Error('Expected persisted scanner consensus');
  return readConsensusDetail(row);
}

function financialState() {
  return {
    cash: cashBalance(),
    orders: all('SELECT * FROM orders ORDER BY id'),
    fills: all('SELECT * FROM fills ORDER BY id'),
    positions: all('SELECT * FROM positions ORDER BY id'),
    ledger: all('SELECT * FROM ledger_entries ORDER BY id'),
    control: getControl(),
    policy: currentPolicy(),
  };
}

/**
 * Prior corpus trades use explicit synthetic committed QCI evidence, as the existing
 * PAPER flow fixture does. Risk, OMS, book walks, settlement, and the outcome linker
 * remain real. Subsequent scanner proposals use actual unmodified worker consensus.
 * These offline fixtures are not market-performance or hosted-runtime certification.
 */
async function closedPaperTrade(at: number, label: string, link = true) {
  const { inst, last } = seedMarket(at);
  const strategy = strategyById(STRATEGY)!;
  const signal = strategy.generate(market.deep.get(inst.id)!.engines['1h'].last!);
  if (!signal) throw new Error('The seeded closed candles must trigger the actual strategy');
  const candidate: Candidate = {
    id: `recall-${label}`, eventId: `recall-event-${label}`, traceId: `recall-trace-${label}`,
    instrumentId: inst.id, symbol: inst.symbol, base: inst.base, market: inst.market, venue: inst.venue,
    strategyId: strategy.id, strategyVersion: strategy.version, interval: strategy.interval,
    regime: 'TREND_UP', createdAt: at, signal,
  };
  const captured = buildContext(candidate);
  const proposal = recordOpportunity({ kind: 'PROPOSAL', instrumentId: inst.id, strategyId: strategy.id,
    dedupeKey: `proposal:${candidate.id}`, reason: 'Synthetic historical PAPER corpus', candidate, ctx: captured });
  if (!proposal.snapshotId) throw new Error('Expected the source proposal snapshot');
  const context = freezeWorkerContext({ ...captured, memorySnapshotId: proposal.snapshotId });
  const observed = await runConsensus(context);
  const fixture = {
    ...observed,
    consensus_id: `${observed.consensus_id}_fixture`, state: 'STRONG_CONSENSUS' as const,
    reason_codes: ['SYNTHETIC TEST FIXTURE — not observed strategy performance'],
    expires_at: new Date(at + 60_000).toISOString(), weighted_opposition: 0,
    domains: observed.domains.map(domain => ({ ...domain, score: 1, support: 1, oppose: 0, abstain: 0 })),
  };
  fixture.commit_receipt = commitConsensus(fixture, []);
  const report = decide(context.candidate, context, fixture, context.strategyStats, 0);
  expect(report, JSON.stringify(report.risk)).toMatchObject({ decision: 'PAPER_TRADE', risk: { decision: 'ALLOW' } });
  const decision = memoryEvents().find(event => event.decisionId === report.id)!;
  expect(decision.snapshotId).toBe(proposal.snapshotId);
  const entry = submitEntry(report, 'bot');
  expect(entry, JSON.stringify(entry)).toMatchObject({ ok: true });
  const position = openPositions().find(row => row.id === entry.positionId)!;
  expect(position).toBeDefined();
  vi.setSystemTime(at + 1_000);
  setBook(inst.id, last * 1.01);
  expect(executeExit(position.id, position.qty, 'RECALL_FIXTURE')).toMatchObject({ closed: true });
  expect(reconcile().ok).toBe(true);
  if (link) {
    vi.setSystemTime(at + 2_000);
    expect(linkClosedTrades()).toEqual({ linked: 1, verified: 1, mismatched: 0, failed: [] });
  }
  return { positionId: position.id, report, proposal, decision };
}

async function automatedProposal(at: number, quoteReceivedAt = at, options: { admitSignalHistory?: boolean } = {}) {
  const { inst } = seedMarket(at);
  if (options.admitSignalHistory) {
    const state = market.deep.get(inst.id)!;
    const candles = state.engines['1h'].candles;
    state.engines['1h'] = new FeatureEngine({ chartObservations: true });
    expect(ingestCandleBatch(state, '1h', candles, at)).toBe(candles.length);
  }
  market.tickers.get(inst.id)!.receivedAt = quoteReceivedAt;
  _scanTest.reset();
  const reports: DecisionReport[] = [];
  const result = await scanOnce(report => reports.push(report));
  expect(result.candidates).toBe(1);
  expect(reports).toHaveLength(1);
  const report = reports[0];
  expect(report.instrumentId).toBe(inst.id);
  expect(report.source).toBeUndefined();
  const proposal = memoryEvents().find(event => event.kind === 'PROPOSAL' && event.payload.candidate?.id === report.candidateId)!;
  const decision = memoryEvents().find(event => event.decisionId === report.id)!;
  expect(proposal?.snapshotId).toMatch(/^snap_[a-f0-9]{64}$/);
  expect(decision.snapshotId).toBe(proposal.snapshotId);
  const consensus = get<{ record: string }>('SELECT record FROM consensus_records WHERE id=?', report.consensus.id)!;
  expect(JSON.parse(consensus.record)).toMatchObject({ memory_snapshot_id: proposal.snapshotId });
  return { report, proposal, decision, snapshotId: proposal.snapshotId! };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AT - 4 * HOUR);
  folder = mkdtempSync(join(tmpdir(), 'mia-cortex-recall-runtime-'));
  database = join(folder, 'brainos.sqlite');
  freshDb(true, database);
  market.reset();
  _scanTest.reset();
  acceptPolicy('owner', DEFAULT_POLICY);
  updateControl('owner', { mode: 'PAPER' });
  ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
  market.reset();
  _scanTest.reset();
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = '';
});

describe('CORTEX recall in the canonical PAPER runtime', () => {
  it('freezes the original signal timeframe EMA through the scanner and coordinator', async () => {
    const before = financialState();
    const scanned = await automatedProposal(AT, AT, { admitSignalHistory: true });
    const perception = consensusDetail(scanned.report.consensus.id)?.perception;
    expect(perception).toMatchObject({ formulaEvidenceStatus: 'CAPTURED', tradingAuthority: false });
    const frame = perception?.frame;
    const evidence = frame?.formulaEvidence;
    const engine = market.deep.get(scanned.report.instrumentId)!.engines['1h'];
    const point = engine.chartEmaObservations(1)[0];
    expect(evidence).toMatchObject({
      schemaVersion: 'mia.ditas.f02.v1', formulaId: 'F02', formulaVersion: '1', timeframe: '1h',
      contextHash: frame?.contextHash, instrumentId: scanned.report.instrumentId, capturedAtMs: AT,
      barOpenAtMs: point.t, barReceivedAtMs: AT, inputAvailableThroughMs: AT, financialAuthority: false,
      definitionHash: expect.stringMatching(/^[a-f0-9]{64}$/), manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      outputs: [{ period: 20, value: engine.last!.ema20 }, { period: 50, value: engine.last!.ema50 }],
    });
    expect(evidence!.outputs[0].parameterHash).not.toBe(evidence!.outputs[1].parameterHash);
    const originalBytes = snapshotBytes(scanned.snapshotId);
    expect(JSON.parse(originalBytes).f02Evidence).toEqual(evidence);
    await automatedProposal(AT + HOUR);
    expect(snapshotBytes(scanned.snapshotId)).toBe(originalBytes);
    closeDb();
    openDb(database);
    expect(consensusDetail(scanned.report.consensus.id)?.perception).toEqual(perception);
    expect(financialState()).toEqual(before);
  });

  it('refuses unavailable inputs and rehashed formula evidence with a wrong scope, value, or cutoff', async () => {
    const scanned = await automatedProposal(AT, AT, { admitSignalHistory: true });
    const snapshot = readVerifiedWorkerContextSnapshot(scanned.snapshotId, scanned.report.instrumentId)!;
    const accepted = readCapturedF02Evidence(snapshot, scanned.report.instrumentId)!;
    expect(accepted).toBeTruthy();
    const { evidenceHash: _digest, ...original } = accepted;
    const definitionHash = '0'.repeat(64);
    const manifestHash = sha256(canonical({
      id: 'F02', version: '1', definitionHash, seed: 'SMA_SEED', unit: 'QUOTE_PER_BASE',
      parameters: original.outputs.map(({ period, parameterHash }) => ({ period, parameterHash })),
    }));
    for (const change of [
      { instrumentId: 'crypto:binance:BTCUSDT' }, { timeframe: '4h' }, { contextHash: 'f'.repeat(64) },
      { inputAvailableThroughMs: AT + 1 }, { definitionHash, manifestHash },
      { outputs: [{ ...original.outputs[0], value: original.outputs[0].value + 1 }, original.outputs[1]] },
    ]) {
      const body = { ...original, ...change };
      expect(readCapturedF02Evidence({ ...snapshot, f02Evidence: { ...body, evidenceHash: sha256(canonical(body)) } },
        scanned.report.instrumentId)).toBeNull();
    }

    const point = market.deep.get(scanned.report.instrumentId)!.engines['1h'].chartEmaObservations(1)[0];
    const input = { ...snapshot, point, instrumentId: scanned.report.instrumentId, inputAvailableThrough: AT };
    expect(captureF02Evidence(input)).toEqual(accepted);
    const formula = formulaCatalog.math50Formula('F02')!;
    const changedCatalog = vi.spyOn(formulaCatalog, 'math50Formula').mockReturnValue({ ...formula, definitionHash });
    try { expect(captureF02Evidence(input)).toBeNull(); }
    finally { changedCatalog.mockRestore(); }
    expect(captureF02Evidence({ ...input, point: { ...point, knownAt: null } })).toBeNull();
    expect(captureF02Evidence({ ...input, inputAvailableThrough: null })).toBeNull();
    expect(captureF02Evidence({ ...input, inputAvailableThrough: AT + 1 })).toBeNull();

    const amended = JSON.parse(snapshotBytes(scanned.snapshotId));
    amended.f02Evidence.outputs[0].value += 1;
    run('DROP TRIGGER ditas_snapshots_no_update');
    run('UPDATE ditas_snapshots SET payload=? WHERE id=?', J(amended), scanned.snapshotId);
    expect(consensusDetail(scanned.report.consensus.id)?.perception).toMatchObject({
      status: 'ABSTAIN', frame: null, reasons: ['SNAPSHOT_UNVERIFIED'],
    });
  });

  it('uses the captured strategy regimes after the registry changes and the original vote expires', async () => {
    const { positionId } = await closedPaperTrade(AT - 2 * HOUR, 'original-strategy');
    const before = reconstructTradeChain(positionId)!;
    expect(before.reflection).toMatchObject({
      strategyEvidence: { strategyId: STRATEGY, strategyVersion: '1.0.0', suitableRegimes: ['TREND_UP'],
        definitionHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
    const strategy = strategyById(STRATEGY)!;
    const prior = strategy.suitableRegimes;
    try {
      vi.setSystemTime(AT);
      strategy.suitableRegimes = ['RANGE'];
      const after = reconstructTradeChain(positionId)!;
      expect(after.reflection).toEqual(before.reflection);
      expect(after.settledOutcome).toEqual(before.settledOutcome);
      expect(reconstructTradeChain(positionId, { includeReflection: false })).toEqual({ ...after, reflection: null });
    } finally { strategy.suitableRegimes = prior; }
  });

  it.each(['altered snapshot', 'substituted snapshot'])('refuses original strategy attribution from an %s', async fault => {
    const { positionId, report, proposal } = await closedPaperTrade(AT - 2 * HOUR, 'unverified-strategy');
    const before = reconstructTradeChain(positionId)!;
    expect(before.reflection?.strategyEvidence).toBeTruthy();
    if (fault === 'altered snapshot') {
      const payload = JSON.parse(snapshotBytes(proposal.snapshotId!));
      payload.strategyRegimePolicy.suitableRegimes = ['RANGE'];
      run('DROP TRIGGER ditas_snapshots_no_update');
      run('UPDATE ditas_snapshots SET payload=? WHERE id=?', J(payload), proposal.snapshotId);
    } else {
      const next = await automatedProposal(AT);
      report.consensus.memorySnapshotId = next.snapshotId;
      report.evidenceHash = decisionEvidenceHash(report);
      run('UPDATE decisions SET report=? WHERE id=?', J(report), report.id);
    }
    const after = reconstructTradeChain(positionId)!;
    expect(after.settledOutcome).toEqual(before.settledOutcome);
    expect(after.reflection?.strategyEvidence).toBeNull();
    expect(after.reflection?.unassessed).toContainEqual({ category: 'STRATEGY', missing: 'verified original strategy regime policy' });
  });

  it('automatically captures a ledger-verified earlier trade before actual scanner QCI and reuses its snapshot for the decision', async () => {
    const source = await closedPaperTrade(AT - 2 * HOUR, 'source');
    expect(tradeOutcomes()).toMatchObject([{ positionId: source.positionId, settlement: 'VERIFIED',
      decisionEventId: source.decision.id, payload: { snapshotId: source.proposal.snapshotId } }]);
    const before = financialState();
    const scanned = await automatedProposal(AT);
    const recall = snapshotRecall(scanned.snapshotId);
    expect(recall).toMatchObject({ schemaVersion: 'mia.ditas.recall.v1', asOf: AT, status: 'READY',
      tradingAuthority: false, automaticPromotion: false, similarityIsProbability: false });
    expect(recall.episodes.map(episode => episode.positionId)).toEqual([source.positionId]);
    expect(recall.recallHash).toMatch(/^[a-f0-9]{64}$/);
    const frame = consensusDetail(scanned.report.consensus.id)?.perception.frame;
    expect(frame?.recall).toEqual(recall);
    expect(consensusDetail(scanned.report.consensus.id)?.perception).toMatchObject({ formulaEvidenceStatus: 'NOT_CAPTURED' });
    expect(frame).not.toHaveProperty('formulaEvidence');
    const seed = frame?.workingMemory;
    expect(seed).toMatchObject({ schemaVersion: 'mia.ditas.working-memory.v1', cutoffMs: AT, quoteSampledAtMs: AT,
      scope: { candidateId: scanned.report.candidateId, instrumentId: scanned.report.instrumentId,
        strategyId: STRATEGY, strategyVersion: scanned.report.strategy.version, venue: 'binance', timeframe: '1h' },
      capturedRecallHash: recall.recallHash, workerContextHash: frame?.contextHash, tradingAuthority: false,
      quote: { state: 'CAPTURED', source: 'BINANCE_SPOT_TICKER', occurredAtMs: AT, receivedAtMs: AT,
        workerInputHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
    expect(seed).not.toHaveProperty('snapshotId');
    const snapshot = readVerifiedWorkerContextSnapshot(scanned.snapshotId, scanned.report.instrumentId, frame?.contextHash);
    if (!snapshot) throw new Error('Expected verified scanner snapshot');
    expect(readCapturedWorkingMemory(snapshot, recall.recallHash)).toEqual(seed);
    expect(readCapturedWorkingMemory(snapshot, 'a'.repeat(64))).toBeNull();
    expect(readCapturedWorkingMemory({ ...snapshot, workingMemory: { ...seed, snapshotId: scanned.snapshotId } }, recall.recallHash)).toBeNull();
    expect(memoryDetail(scanned.decision.id)!.snapshot).toEqual(memoryDetail(scanned.proposal.id)!.snapshot);
    expect(() => updateControl('owner', { mode: 'BOUNDED_LIVE' })).toThrow(/BOUNDED_LIVE blocked/);
    expect(financialState()).toEqual(before);
    expect(getControl().mode).toBe('PAPER');
    expect(openPositions()).toEqual([]);
    expect(verifyMemory().ok).toBe(true);
    expect(verifyAuditChain().ok).toBe(true);
  });

  it('keeps late ticker receipts out of pre-QCI working memory', async () => {
    const before = financialState();
    const scanned = await automatedProposal(AT, AT + 1);
    // The incumbent market clock skew tolerance still permits an observational QCI record.
    // The working-memory source clock is stricter and cannot backdate the arrival of this same quote.
    const frame = consensusDetail(scanned.report.consensus.id)?.perception.frame;
    expect(frame?.workingMemory).toMatchObject({ cutoffMs: AT, quoteSampledAtMs: AT, tradingAuthority: false,
      quote: { state: 'UNAVAILABLE', reason: 'QUOTE_AFTER_CAPTURE' },
    });
    expect(frame?.workingMemory?.quote).not.toHaveProperty('receivedAtMs');
    expect(financialState()).toEqual(before);
  });

  it('keeps late-linked and later-closed trades out of captured recall across new scans, market changes, and a real WAL reopen', async () => {
    const available = await closedPaperTrade(AT - 4 * HOUR, 'available');
    const late = await closedPaperTrade(AT - 2 * HOUR, 'late-link', false);
    const scanned = await automatedProposal(AT);
    const original = snapshotBytes(scanned.snapshotId);
    const originalDetail = memoryDetail(scanned.decision.id);
    const originalConsensus = consensusDetail(scanned.report.consensus.id);
    expect(snapshotRecall(scanned.snapshotId).episodes.map(episode => episode.positionId)).toEqual([available.positionId]);

    // The trade had closed before capture but was not yet linked/available to memory.
    vi.setSystemTime(AT + 1_000);
    expect(linkClosedTrades()).toEqual({ linked: 1, verified: 1, mismatched: 0, failed: [] });
    const next = await analyzeInstrument(scanned.report.instrumentId, STRATEGY);
    if (!('id' in next)) throw new Error('Expected an actual manual proposal, QCI review, and decision');
    expect(next.source).toBe('MANUAL');
    const nextEvent = memoryEvents().find(event => event.decisionId === next.id)!;
    expect(snapshotRecall(nextEvent.snapshotId!).episodes.map(episode => episode.positionId).sort())
      .toEqual([available.positionId, late.positionId].sort());
    expect(consensusDetail(next.consensus.id)?.perception.frame?.workingMemory).toMatchObject({
      scope: { candidateId: next.candidateId }, cutoffMs: AT + 1_000, quoteSampledAtMs: AT + 1_000,
      quote: { state: 'CAPTURED', occurredAtMs: AT, receivedAtMs: AT }, tradingAuthority: false,
    });
    const beforeManualEntry = financialState();
    expect(submitEntry(next, 'bot')).toEqual({ ok: false, reason: 'MANUAL_ANALYSIS_HAS_NO_ENTRY_AUTHORITY' });
    expect(financialState()).toEqual(beforeManualEntry);
    expect(snapshotBytes(scanned.snapshotId)).toBe(original);

    const future = await closedPaperTrade(AT + HOUR, 'future-close');
    const newest = await automatedProposal(AT + 2 * HOUR);
    expect(snapshotRecall(newest.snapshotId).episodes.map(episode => episode.positionId).sort())
      .toEqual([available.positionId, late.positionId, future.positionId].sort());
    expect(snapshotBytes(scanned.snapshotId)).toBe(original);

    market.tickers.get(scanned.report.instrumentId)!.last *= 2;
    market.deep.get(scanned.report.instrumentId)!.book!.bids[0][0] *= 3;
    closeDb();
    market.reset();
    openDb(database);
    expect(snapshotBytes(scanned.snapshotId)).toBe(original);
    expect(memoryDetail(scanned.decision.id)).toEqual(originalDetail);
    expect(consensusDetail(scanned.report.consensus.id)).toEqual(originalConsensus);
    expect(snapshotRecall(scanned.snapshotId).episodes.map(episode => episode.positionId)).toEqual([available.positionId]);
    expect(openPositions()).toEqual([]);
    expect(reconcile().ok).toBe(true);
    expect(verifyMemory().ok).toBe(true);
    expect(verifyAuditChain().ok).toBe(true);
  });
});
