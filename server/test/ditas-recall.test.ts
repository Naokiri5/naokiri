import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { all, get, J, run } from '../src/db/db.js';
import { canonical } from '../src/core/signing.js';
import { sha256 } from '../src/core/util.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { fingerprint, type MarketFingerprint } from '../src/ditas/fingerprint.js';
import { recordOpportunity } from '../src/ditas/memory.js';
import { recallPriorOutcomes, readCapturedRecall } from '../src/ditas/recall.js';
import { storedContentHash, type TradeOutcomePayload } from '../src/ditas/tradeOutcomes.js';
import { buildContext } from '../src/market/scanner.js';
import { market } from '../src/market/store.js';
import { workerContextHash } from '../src/market/workerContext.js';
import { PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { readIndicators } from '../src/workers/indicators.js';
import type { Candidate } from '../src/workers/types.js';
import { freshDb, seedInstrument } from './helpers.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { postgresRecallPriorOutcomes } from '../src/ditas/postgresRecall.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';

const BASE = 1_800_000_000_000;
const CUTOFF = BASE + 60_000;
let serial = 0;

/** Synthetic immutable evidence for adversarial reader tests. Actual OMS/ledger
 * production is covered separately by cortex-recall-runtime.test.ts. */
function source(options: { at?: number; netPnl?: number; closedAt?: number; linkedAt?: number } = {}) {
  const n = ++serial, at = options.at ?? BASE + n * 100;
  vi.mocked(Date.now).mockReturnValue(at);
  const { inst, last } = seedInstrument('ETHUSDT', { seed: 11, nowTs: at });
  const candidate: Candidate = { id: `cand_recall_${n}`, eventId: `source_${n}`, traceId: `trace_${n}`,
    instrumentId: inst.id, symbol: inst.symbol, base: inst.base, market: 'crypto', venue: 'binance',
    strategyId: 'trend_pullback', strategyVersion: '1.0.0', interval: '1h', regime: 'TREND_UP', createdAt: at,
    signal: { direction: 'long', entryRef: last, stop: last * 0.97, targets: [], maxHoldBars: 4, trailAfterR: 1,
      trigger: 'synthetic unit evidence', invalidation: 'stop', reasons: [] } };
  const ctx = buildContext(candidate);
  const proposal = recordOpportunity({ kind: 'PROPOSAL', instrumentId: inst.id, strategyId: candidate.strategyId,
    dedupeKey: `recall-proposal-${n}`, reason: 'synthetic unit evidence', candidate, ctx });
  ctx.memorySnapshotId = proposal.snapshotId!;
  const report: DecisionReport = { id: `dec_recall_${n}`, candidateId: candidate.id, traceId: candidate.traceId,
    createdAt: new Date(at + 1).toISOString(), asset: inst.symbol, instrumentId: inst.id, market: 'crypto', venue: 'binance',
    direction: 'LONG', strategy: { id: candidate.strategyId, version: candidate.strategyVersion }, regime: candidate.regime,
    reason: 'synthetic unit evidence', supportingEvidence: [], opposingEvidence: [], entryCondition: 'fixture', invalidation: 'stop',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [], positionSize: null,
    expectedCosts: { feesUsd: null, spreadBps: null, slippageBps: null, costR: null, funding: 'N/A (spot)' },
    riskAssessment: [], missingInformation: [], dataFreshness: { quoteAgeMs: 0, candleAgeMs: 0, bookAgeMs: 0, status: 'OK' },
    opportunity: { score: 70, version: 'synthetic', factors: [], missing: [] },
    consensus: { id: `qci_recall_${n}`, state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0,
      expiresAt: new Date(at + 30_000).toISOString(), contextHash: workerContextHash(ctx), memorySnapshotId: ctx.memorySnapshotId },
    risk: null, decision: 'PAPER_TRADE', finalDecision: 'ENTER', steps: [], indicators: readIndicators(ctx.f),
    disclaimer: 'Synthetic unit test evidence, never market performance.' };
  vi.mocked(Date.now).mockReturnValue(at + 1);
  run(`INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, report.id, candidate.id, inst.id, 'crypto', 'LONG', candidate.strategyId,
    report.decision, 70, 'ALLOW', report.consensus.id, at + 1, J(report));
  const event = recordOpportunity({ kind: 'DECISION', instrumentId: inst.id, strategyId: candidate.strategyId,
    dedupeKey: `recall-decision-${n}`, reason: 'synthetic unit evidence', report, snapshotId: proposal.snapshotId! });
  const netPnl = options.netPnl ?? 2, openedAt = at + 2;
  const closedAt = options.closedAt ?? at + 3, linkedAt = options.linkedAt ?? at + 4;
  const payload: TradeOutcomePayload = { schema: 'ditas.tradeOutcome.v1',
    decision: { id: report.id, score: 70, regime: candidate.regime, consensus: { state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0 }, entryRef: last, stopLoss: last * 0.97 },
    snapshotId: proposal.snapshotId,
    execution: { entryOrderIds: ['synthetic-entry'], exitOrderIds: ['synthetic-exit'], entryQty: 1, exitQty: 1,
      entryAvgPrice: last, exitAvgPrice: last + netPnl, entryNotional: last, exitProceeds: last + netPnl,
      fees: 0, entrySlippageBps: 0, exitReason: 'TEST', holdMs: closedAt - openedAt },
    settlement: { status: 'VERIFIED', issues: [], ledgerNet: netPnl, recordedPnl: netPnl },
    attribution: { grossPnl: netPnl, costs: 0, netR: netPnl, maxFavorableR: Math.max(0, netPnl), maxAdverseR: Math.min(0, netPnl),
      movedFavourably: netPnl > 0, costsRemovedEdge: false, reachedOneRBeforeStop: false, lossBeyondPlannedRisk: netPnl < -1 },
    evidence: 'SINGLE_TRADE_DOES_NOT_CHANGE_STRATEGY', tradingAuthority: false };
  const row = { position_id: `position_${n}`, decision_id: report.id, strategy: candidate.strategyId,
    strategy_version: candidate.strategyVersion, instrument: inst.id, decision_event_id: event.id,
    opened_at: openedAt, closed_at: closedAt, linked_at: linkedAt, settlement: 'VERIFIED', net_pnl: netPnl, net_r: netPnl, payload: J(payload) };
  insertOutcome(row);
  return { row, report, event, snapshotId: proposal.snapshotId!, ctx, target: fingerprint(ctx, CUTOFF) };
}

function insertOutcome(row: Parameters<typeof storedContentHash>[0]): void {
  run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,
    opened_at,closed_at,decision_id,planned_risk) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    row.position_id, PAPER_ACCOUNT, row.instrument, 'crypto', 'LONG', row.strategy, 0, 100, 97, 97, '[]', 'CLOSED',
    row.opened_at, row.closed_at, row.decision_id, 1);
  run(`INSERT INTO ditas_trade_outcomes(position_id,decision_id,strategy,strategy_version,instrument,decision_event_id,
    opened_at,closed_at,linked_at,settlement,net_pnl,net_r,payload,hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    row.position_id, row.decision_id, row.strategy, row.strategy_version, row.instrument, row.decision_event_id,
    row.opened_at, row.closed_at, row.linked_at, row.settlement, row.net_pnl, row.net_r, row.payload, storedContentHash(row));
}

function recall(target: MarketFingerprint) {
  return recallPriorOutcomes({ fingerprint: target, strategyId: 'trend_pullback', strategyVersion: '1.0.0', cutoffMs: CUTOFF });
}

function capturedExpected(target: MarketFingerprint) {
  return { asOf: CUTOFF, instrumentId: target.instrumentId, strategyId: 'trend_pullback', strategyVersion: '1.0.0',
    timeframe: target.timeframe, regime: target.regime };
}

describe('CORTEX-03 outcome recall', () => {
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(BASE); freshDb(); market.reset(); serial = 0; });
  afterEach(() => vi.restoreAllMocks());

  it('recalls only linked immutable PAPER evidence without using later market state', () => {
    const s = source({ netPnl: -2 });
    const result = recall(s.target);
    expect(result).toMatchObject({ status: 'READY', asOf: CUTOFF, tradingAuthority: false, automaticPromotion: false, similarityIsProbability: false });
    expect(result.episodes).toEqual([expect.objectContaining({ positionId: s.row.position_id, decisionId: s.report.id,
      eventId: s.event.id, snapshotId: s.snapshotId, outcomeHash: storedContentHash(s.row), similarity: 1,
      availableAt: s.row.linked_at, outcome: 'LOSS_OR_FLAT', netPnl: -2, attribution: { costsRemovedEdge: false, lossBeyondPlannedRisk: true } })]);
    expect(readCapturedRecall(result, capturedExpected(s.target))).toEqual(result);
    const before = all('SELECT * FROM ditas_trade_outcomes');
    vi.mocked(Date.now).mockReturnValue(CUTOFF + 1_000_000);
    seedInstrument('ETHUSDT', { seed: 89 });
    expect(recall(s.target)).toEqual(result);
    expect(all('SELECT * FROM ditas_trade_outcomes')).toEqual(before);
  });

  it('excludes outcomes that closed earlier but were linked after the captured cutoff', () => {
    const s = source({ linkedAt: CUTOFF + 1 });
    source({ closedAt: CUTOFF + 1, linkedAt: CUTOFF + 2 });
    const result = recall(s.target);
    expect(result).toMatchObject({ status: 'INSUFFICIENT_EVIDENCE', episodes: [], scan: { scanned: 1,
      excluded: [{ reason: 'SOURCE_TIME_MISMATCH', count: 1 }] } });
  });

  it('rejects mismatched cohorts and unavailable target fingerprints without reading live data', () => {
    const s = source();
    expect(recall({ ...s.target, regime: 'RANGE' }).episodes).toEqual([]);
    expect(recall({ ...s.target, timeframe: '15m' }).episodes).toEqual([]);
    expect(recallPriorOutcomes({ fingerprint: s.target, strategyId: 'trend_pullback', strategyVersion: '2.0.0', cutoffMs: CUTOFF }))
      .toMatchObject({ status: 'INSUFFICIENT_EVIDENCE', episodes: [], scan: { excluded: [{ reason: 'SOURCE_SCOPE_MISMATCH', count: 1 }] } });
    for (const target of [{ ...s.target, regime: 'UNKNOWN' }, { ...s.target, dataQuality: 'FAIL' }, { ...s.target, asOf: CUTOFF + 1 },
      { ...s.target, metrics: { one: 0.5, two: null }, missing: ['two'] }])
      expect(recall(target)).toMatchObject({ status: 'ABSTAIN', episodes: [], scan: { scanned: 0 } });
  });

  it.each(['outcome', 'event', 'snapshot', 'decision', 'predecessor'] as const)('excludes %s corruption instead of promoting its outcome', (kind) => {
    const s = source();
    if (kind === 'outcome') {
      run('DROP TRIGGER ditas_trade_outcomes_no_update');
      run('UPDATE ditas_trade_outcomes SET net_pnl=999 WHERE position_id=?', s.row.position_id);
    } else if (kind === 'event' || kind === 'predecessor') {
      run('DROP TRIGGER ditas_events_no_update');
      if (kind === 'event') run('UPDATE ditas_events SET payload=? WHERE id=?', '{}', s.event.id);
      else run('UPDATE ditas_events SET hash=? WHERE seq=1', 'a'.repeat(64));
    } else if (kind === 'snapshot') {
      run('DROP TRIGGER ditas_snapshots_no_update');
      run('UPDATE ditas_snapshots SET payload=? WHERE id=?', '{}', s.snapshotId);
    } else run('UPDATE decisions SET report=? WHERE id=?', J({ ...s.report, regime: 'RANGE' }), s.report.id);
    expect(recall(s.target)).toMatchObject({ status: 'INSUFFICIENT_EVIDENCE', episodes: [] });
  });

  it('checks the PAPER position identity and complete evidence chronology', () => {
    const s = source();
    run("UPDATE positions SET account='another-account' WHERE id=?", s.row.position_id);
    expect(recall(s.target).episodes).toEqual([]);
    run('UPDATE positions SET account=? WHERE id=?', PAPER_ACCOUNT, s.row.position_id);
    run('UPDATE decisions SET created_at=? WHERE id=?', CUTOFF + 1, s.report.id);
    expect(recall(s.target)).toMatchObject({ episodes: [], scan: { excluded: [{ reason: 'SOURCE_TIME_MISMATCH', count: 1 }] } });
  });

  it('deduplicates shared snapshots and ranks tied evidence by availability then stable position identity', () => {
    const a = source({ at: BASE + 100, linkedAt: BASE + 500, netPnl: 100 });
    const b = source({ at: BASE + 200, linkedAt: BASE + 500, netPnl: -1 });
    insertOutcome({ ...a.row, position_id: 'duplicate_source', closed_at: BASE + 300, linked_at: BASE + 501 });
    const result = recall(a.target);
    expect(result.episodes.map(e => e.positionId)).toEqual(['duplicate_source', b.row.position_id]);
    expect(result.scan.excluded).toContainEqual({ reason: 'DUPLICATE_SNAPSHOT', count: 1 });
    // PnL is factual output and never enters the ranking function.
    const c = source({ at: BASE + 400, linkedAt: BASE + 500, netPnl: 1_000 });
    expect(recall(a.target).episodes.map(e => e.positionId)).toEqual(['duplicate_source', b.row.position_id, c.row.position_id]);
  });

  it('caps the recent strategy scan before exact-cohort filtering and reports truncation', () => {
    const s = source();
    for (let i = 0; i < 105; i++) insertOutcome({ ...s.row, position_id: `other_${i}`, strategy_version: 'different-version',
      closed_at: BASE + 1_000 + i, linked_at: BASE + 2_000 + i });
    const result = recall(s.target);
    expect(result).toMatchObject({ status: 'INSUFFICIENT_EVIDENCE', episodes: [], scan: { scanned: 100, truncated: true,
      sourceBytes: 0, excluded: [{ reason: 'SOURCE_SCOPE_MISMATCH', count: 100 }] } });
  });

  it('omits an incomplete close-time boundary group instead of selecting physical rowid winners', () => {
    const s = source({ closedAt: BASE + 1_000, linkedAt: BASE + 1_001 });
    for (let i = 0; i < 100; i++) insertOutcome({ ...s.row, position_id: `tied_${i}` });
    const tied = recall(s.target);
    expect(tied).toMatchObject({ status: 'INSUFFICIENT_EVIDENCE', episodes: [], scan: { scanned: 100,
      truncated: true, sourceBytes: 0, excluded: [{ reason: 'WINDOW_BOUNDARY_TIE', count: 100 }] } });
    insertOutcome({ ...s.row, position_id: 'complete_newer_group', closed_at: BASE + 1_002, linked_at: BASE + 1_003 });
    const mixed = recall(s.target);
    expect(mixed.episodes.map(e => e.positionId)).toEqual(['complete_newer_group']);
    expect(mixed.scan).toMatchObject({ scanned: 100, truncated: true, excluded: [{ reason: 'WINDOW_BOUNDARY_TIE', count: 99 }] });
  });

  it('bounds source text before fetching oversized outcome, event, decision or snapshot records', () => {
    const s = source();
    run('DROP TRIGGER ditas_trade_outcomes_no_update');
    run('UPDATE ditas_trade_outcomes SET payload=? WHERE position_id=?', 'x'.repeat(16 * 1024 + 1), s.row.position_id);
    expect(recall(s.target)).toMatchObject({ episodes: [], scan: { sourceBytes: 0, excluded: [{ reason: 'SOURCE_TOO_LARGE', count: 1 }] } });
    run('UPDATE ditas_trade_outcomes SET payload=? WHERE position_id=?', s.row.payload, s.row.position_id);
    for (const [table, column, id, limit] of [
      ['ditas_events', 'payload', s.event.id, 64 * 1024],
      ['decisions', 'report', s.report.id, 64 * 1024],
      ['ditas_snapshots', 'payload', s.snapshotId, 512 * 1024],
    ] as const) {
      const original = get<Record<string, string>>(`SELECT ${column} FROM ${table} WHERE id=?`, id)![column];
      if (table !== 'decisions') run(`DROP TRIGGER ${table}_no_update`);
      run(`UPDATE ${table} SET ${column}=? WHERE id=?`, 'x'.repeat(limit + 1), id);
      expect(recall(s.target).scan.excluded).toContainEqual({ reason: 'SOURCE_TOO_LARGE', count: 1 });
      run(`UPDATE ${table} SET ${column}=? WHERE id=?`, original, id);
    }
  });

  it('stops fetching source payloads at the aggregate byte budget and retains compact unique evidence', () => {
    let target: MarketFingerprint | null = null;
    for (let i = 0; i < 25; i++) target = source().target;
    const result = recall(target!);
    expect(result.scan.scanned).toBe(25);
    expect(result.scan.truncated).toBe(true);
    expect(result.scan.sourceBytes).toBeLessThanOrEqual(result.scan.byteLimit);
    expect(result.scan.excluded).toContainEqual({ reason: 'BYTE_BUDGET', count: expect.any(Number) });
    expect(result.episodes.length).toBeGreaterThan(0);
    expect(result.episodes.length).toBeLessThanOrEqual(10);
    expect(new Set(result.episodes.map(e => e.snapshotId)).size).toBe(result.episodes.length);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(16 * 1024);
    expect(readCapturedRecall(result, capturedExpected(target!))).toEqual(result);
  });

  it('validates captured recall scope, digest, chronology, bounds and unique episode identities', () => {
    const s = source(), result = recall(s.target), expected = capturedExpected(s.target);
    expect(readCapturedRecall(result, { ...expected, asOf: CUTOFF + 1 })).toBeNull();
    expect(readCapturedRecall({ ...result, recallHash: 'b'.repeat(64) }, expected)).toBeNull();
    const resign = (change: object) => {
      const { recallHash: _hash, ...payload } = { ...result, ...change };
      return { ...payload, recallHash: sha256(canonical(payload)) };
    };
    expect(readCapturedRecall(resign({ episodes: [...result.episodes, ...result.episodes] }), expected)).toBeNull();
    expect(readCapturedRecall(resign({ episodes: [{ ...result.episodes[0], availableAt: CUTOFF + 1 }] }), expected)).toBeNull();
    expect(readCapturedRecall(resign({ status: 'INSUFFICIENT_EVIDENCE' }), expected)).toBeNull();
    expect(readCapturedRecall(resign({ scope: { ...result.scope, regime: 'RANGE' } }), expected)).toBeNull();
    expect(readCapturedRecall(resign({ scan: { ...result.scan, candidateLimit: 1_000_000 } }), expected)).toBeNull();
    expect(readCapturedRecall(resign({ tradingAuthority: true }), expected)).toBeNull();
    const unavailable = recall({ ...s.target, regime: 'UNKNOWN' });
    expect(readCapturedRecall(unavailable, expected)).toEqual(unavailable);
    expect(readCapturedRecall({ ...unavailable, reasons: [] }, expected)).toBeNull();
  });

  it('propagates database failures instead of recording a clean empty memory', () => {
    const s = source();
    run('DROP TABLE ditas_trade_outcomes');
    expect(() => recall(s.target)).toThrow(/no such table/);
  });
});

// BrainOS G3: the same recall read on the PostgreSQL rehearsal store (ditas/postgresRecall.ts) returns exactly the
// incumbent answer over an imported copy of the same evidence.
describe('CORTEX-03 outcome recall on the PostgreSQL rehearsal store', () => {
  const schema = 'mia_rehearsal_recall';
  let root: string, pg: PGlite | undefined;
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(BASE); freshDb(); market.reset(); serial = 0; root = mkdtempSync(join(tmpdir(), 'mia-recall-')); });
  afterEach(async () => { vi.restoreAllMocks(); await pg?.close(); pg = undefined; rmSync(root, { recursive: true, force: true }); });

  async function imported(): Promise<PgQuery> {
    const key = Buffer.alloc(32, 31), evidence = Buffer.alloc(32, 37);
    const backup = createBackup({ dir: root, key, nowTs: CUTOFF + 10_000 });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    const query: PgQuery = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
    return query;
  }
  async function agree(query: PgQuery, targets: MarketFingerprint[], versions = ['1.0.0', '2.0.0']) {
    for (const fingerprint of targets) for (const strategyVersion of versions) for (const cutoffMs of [CUTOFF, BASE + 450]) {
      const input = { fingerprint, strategyId: 'trend_pullback', strategyVersion, cutoffMs };
      expect(await postgresRecallPriorOutcomes(query, input)).toEqual(recallPriorOutcomes(input));
    }
  }

  it('ranks, deduplicates and excludes the same evidence', async () => {
    const a = source({ at: BASE + 100, linkedAt: BASE + 500, netPnl: 100 });
    source({ at: BASE + 200, linkedAt: BASE + 500, netPnl: -1 });
    insertOutcome({ ...a.row, position_id: 'duplicate_source', closed_at: BASE + 300, linked_at: BASE + 501 });
    source({ at: BASE + 400, linkedAt: BASE + 500, netPnl: 1_000 });
    const late = source({ linkedAt: CUTOFF + 1 });
    const query = await imported();
    expect(recall(a.target).episodes.length).toBeGreaterThan(1);
    await agree(query, [a.target, late.target, { ...a.target, regime: 'RANGE' }, { ...a.target, timeframe: '15m' }]);
  });

  it('applies the same scan cap, boundary-tie and byte-budget rules', async () => {
    const s = source({ closedAt: BASE + 1_000, linkedAt: BASE + 1_001 });
    for (let i = 0; i < 100; i++) insertOutcome({ ...s.row, position_id: `tied_${i}` });
    insertOutcome({ ...s.row, position_id: 'complete_newer_group', closed_at: BASE + 1_002, linked_at: BASE + 1_003 });
    for (let i = 0; i < 105; i++) insertOutcome({ ...s.row, position_id: `other_${i}`, strategy_version: 'different-version',
      closed_at: BASE + 900 - i, linked_at: BASE + 901 });
    let target = s.target;
    for (let i = 0; i < 25; i++) target = source({ at: BASE + 2_000 + i * 100 }).target;
    const query = await imported();
    await agree(query, [s.target, target]);
  });
});
