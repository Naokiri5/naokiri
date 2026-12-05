import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSession } from '../src/api/auth.js';
import { get, J, run } from '../src/db/db.js';
import { sha256 } from '../src/core/util.js';
import { recordOpportunity, verifyWorkerContextSnapshot } from '../src/ditas/memory.js';
import { buildApp } from '../src/index.js';
import { buildContext } from '../src/market/scanner.js';
import { workerContextHash } from '../src/market/workerContext.js';
import { commitConsensus, committedConsensus, type ConsensusRow } from '../src/qci/committedEvidence.js';
import { runConsensus } from '../src/qci/coordinator.js';
import { readConsensusDetail } from '../src/qci/perception.js';
import { CONSENSUS_VALIDITY_MS, EvidencePacket, type ConsensusRecord } from '../src/qci/schemas.js';
import type { Candidate, WorkerContext } from '../src/workers/types.js';
import { freshDb, seedInstrument } from './helpers.js';

const CAPTURED_AT = 1_800_000_000_000;
const CUTOFF = CAPTURED_AT + 100;
const EXPIRES = CUTOFF + 30_000;
const iso = (ms: number) => new Date(ms).toISOString();

function capturedContext(regime: Candidate['regime'] = 'TREND_UP', snapshotAt = CAPTURED_AT) {
  const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
  const candidate: Candidate = {
    id: 'cand_fixture', eventId: 'eth-closed-candle', traceId: 'trace_fixture', instrumentId: inst.id,
    symbol: inst.symbol, base: inst.base, market: 'crypto', venue: 'binance',
    strategyId: 'trend_pullback', strategyVersion: '1.0.0', interval: '1h', regime, createdAt: CAPTURED_AT,
    signal: { direction: 'long', entryRef: last, stop: last * 0.97, targets: [], maxHoldBars: 48, trailAfterR: 1,
      trigger: 'closed bars', invalidation: 'stop', reasons: [] },
  };
  const ctx = buildContext(candidate);
  vi.mocked(Date.now).mockReturnValue(snapshotAt);
  const snapshot = recordOpportunity({ kind: 'PROPOSAL', instrumentId: candidate.instrumentId,
    strategyId: candidate.strategyId, dedupeKey: 'perception-proposal', reason: 'fixture', candidate, ctx });
  if (!snapshot.snapshotId) throw new Error('expected frozen snapshot');
  return { ...ctx, memorySnapshotId: snapshot.snapshotId };
}

function packet(ctx: WorkerContext, id: string, overrides: Partial<EvidencePacket> = {}) {
  return EvidencePacket.parse({
    schema_version: '1.0', packet_id: 'packet_' + id, context_hash: workerContextHash(ctx),
    policy_version: 'test-v1', task_key: 'e'.repeat(64), evidence_class: 'PREDICTIVE',
    expires_at: iso(EXPIRES), event_id: ctx.candidate.eventId, candidate_id: ctx.candidate.id,
    instrument_id: ctx.candidate.instrumentId, venue_or_chain: ctx.candidate.venue,
    worker_id: 'W-TRD-01', worker_version: '1', model_or_algorithm_version: null, analysis_timestamp: iso(CUTOFF - 1),
    source_ids: ['klines-1h'], source_freshness_ms: 1, stance: 'SUPPORT', evidence_domain: 'trend', dependency_group: 'trend-1h',
    features: {}, confidence: 'NOT_CALIBRATED', uncertainty_notes: [], invalidation_conditions: [], reason_codes: [],
    veto: false, latency_ms: 1, trace_id: ctx.candidate.traceId, ...overrides,
  });
}

function sample(ctx: WorkerContext) {
  return [
    packet(ctx, 'trend-a'),
    packet(ctx, 'trend-b', { worker_id: 'W-TRD-02', stance: 'OPPOSE' }),
    packet(ctx, 'trend-c', { worker_id: 'W-TRD-03' }),
    packet(ctx, 'momentum', { worker_id: 'W-MOM-01', evidence_domain: 'momentum', dependency_group: 'momentum-1h' }),
    packet(ctx, 'risk', { worker_id: 'W-RSK-01', evidence_domain: 'risk', dependency_group: 'risk',
      source_ids: ['risk-policy'], evidence_class: 'POLICY' }),
  ];
}

function rowFor(id: string) {
  const row = get<ConsensusRow>('SELECT * FROM consensus_records WHERE id=?', id);
  if (!row) throw new Error('expected stored consensus');
  return row;
}

function store(ctx: WorkerContext, id: string, packets: EvidencePacket[], overrides: Partial<ConsensusRecord> = {}) {
  const rec: ConsensusRecord = {
    schema_version: '1.0', consensus_id: id, candidate_id: ctx.candidate.id, event_id: ctx.candidate.eventId,
    instrument_id: ctx.candidate.instrumentId, strategy_id: ctx.candidate.strategyId,
    strategy_version: ctx.candidate.strategyVersion, trace_id: ctx.candidate.traceId,
    context_hash: workerContextHash(ctx), memory_snapshot_id: ctx.memorySnapshotId, state: 'STRONG_CONSENSUS',
    created_at: iso(CUTOFF), expires_at: iso(EXPIRES), analysis_ms: 1,
    method: { id: 'domain-capped-weighted-v4', support_threshold: 0.5, max_opposition: 0.25,
      min_response_ratio: 0.6, calibration: 'NOT_CALIBRATED' },
    reason_codes: [], missing_inputs: [], vetoes: [], challenge: [], coordinator_version: 'fixture',
    support_discounts: [{ worker_id: 'W-TRD-03', worker_version: '1' }],
    workers: { eligible: 5, responding: 5, abstaining: 0, failed: 0, quarantined: 0, rejected_packets: 0 },
    domains: [
      { domain: 'trend', groups: 1, support: 1, oppose: 1, abstain: 1, score: 0, weight: 0.16, required: false },
      { domain: 'momentum', groups: 1, support: 1, oppose: 0, abstain: 0, score: 1, weight: 0.1, required: false },
      { domain: 'risk', groups: 1, support: 1, oppose: 0, abstain: 0, score: null, weight: 0, required: true },
    ],
    dependency_groups: 3, weighted_support: 0.51, weighted_opposition: 0.04, ...overrides,
  };
  return { receipt: commitConsensus(rec, packets), row: rowFor(id) };
}

function project(row: ConsensusRow) {
  const detail = readConsensusDetail(row);
  if (!detail) throw new Error('expected consensus detail');
  return detail.perception;
}

function storeDecision(id: string, row: ConsensusRow) {
  const report = { id, candidateId: row.candidate_id, instrumentId: row.instrument, consensus: { id: row.id } };
  run(`INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,consensus_id,created_at,report)
    VALUES (?,?,?,'crypto','LONG','trend_pullback','WAIT_FOR_CONFIRMATION',?,?,?)`,
    id, row.candidate_id, row.instrument, row.id, CUTOFF, J(report));
  return report;
}

describe('CORTEX-02 perception', () => {
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(CAPTURED_AT); freshDb(); });
  afterEach(() => vi.restoreAllMocks());

  it('reads the frozen snapshot and real coordinator record without changing the receipt', async () => {
    const ctx = capturedContext();
    const result = await runConsensus(ctx);
    const row = rowFor(result.consensus_id);
    const diagnostic = project(row);
    expect(diagnostic.frame).toMatchObject({
      snapshotId: ctx.memorySnapshotId, contextHash: result.context_hash, asOf: result.created_at,
      observedAt: iso(CAPTURED_AT), snapshotCapturedAt: iso(CAPTURED_AT),
      expiresAt: result.expires_at, consensus: { state: result.state, weightedSupport: result.weighted_support,
        weightedOpposition: result.weighted_opposition },
    });
    expect(diagnostic.frame).not.toHaveProperty('workingMemory');
    expect(diagnostic.tradingAuthority).toBe(false);
    expect(rowFor(result.consensus_id).record).toBe(row.record);
  });

  it('preserves correlated evidence and dissent under packet permutation and future market updates', () => {
    const ctx = capturedContext();
    const packets = sample(ctx);
    const first = store(ctx, 'qci-first', packets).row;
    const reordered = store(ctx, 'qci-reordered', packets.slice().reverse()).row;
    const actual = project(first);
    expect(actual.status).toBe('READY');
    expect(actual).toEqual(project(reordered));
    expect(actual.frame?.frameHash).toMatch(/^[a-f0-9]{64}$/);
    expect(actual.frame?.groups.find(g => g.domain === 'trend')).toMatchObject({ predictiveSupport: 1, opposition: 1 });
    expect(actual.frame?.groups.find(g => g.domain === 'risk')).toMatchObject({ predictiveSupport: 0 });
    expect(actual.frame?.conflictDomains).toEqual(['trend']);
    expect(actual.frame?.sharedSources).toEqual([{ sourceId: 'klines-1h', groups: [
      { domain: 'momentum', groupId: 'momentum-1h' }, { domain: 'trend', groupId: 'trend-1h' },
    ] }]);
    vi.mocked(Date.now).mockReturnValue(EXPIRES + 60_000);
    seedInstrument('ETHUSDT', { seed: 47 });
    expect(project(first)).toEqual(actual);
  });

  it('abstains on duplicate, future, expired, and cross-scope packet evidence', () => {
    const ctx = capturedContext();
    const [first, second] = sample(ctx);
    const altered = [
      { ...second, worker_id: first.worker_id },
      { ...second, packet_id: first.packet_id },
      { ...second, analysis_timestamp: iso(CUTOFF + 1) },
      { ...second, expires_at: iso(CUTOFF) },
      { ...second, event_id: 'another-event' },
    ];
    for (const [index, p] of altered.entries()) {
      const { row } = store(ctx, 'qci-invalid-' + index, [first, p]);
      expect(project(row)).toEqual({ status: 'ABSTAIN', reasons: ['PACKET_UNVERIFIED'], frame: null, tradingAuthority: false });
    }
  });

  it('rejects packets dated before their snapshot and malformed v4 metadata', () => {
    const snapshotAt = CAPTURED_AT + 25;
    const ctx = capturedContext('TREND_UP', snapshotAt);
    const [first, second] = sample(ctx);
    const altered = [
      { ...second, analysis_timestamp: iso(snapshotAt - 1) },
      { ...second, expires_at: iso(CAPTURED_AT + CONSENSUS_VALIDITY_MS + 1) },
      { ...second, task_key: undefined },
      { ...second, policy_version: undefined },
      { ...second, dependency_group: '' },
      { ...second, source_ids: [''] },
      { ...second, evidence_class: 'SAFETY_VETO' as const },
    ];
    for (const [index, p] of altered.entries()) {
      expect(project(store(ctx, 'qci-invalid-v4-' + index, [first, p]).row).reasons).toEqual(['PACKET_UNVERIFIED']);
    }
    expect(project(store(ctx, 'qci-empty-strong', [], { expires_at: iso(CUTOFF + CONSENSUS_VALIDITY_MS) }).row).reasons)
      .toEqual(['PACKET_DETAIL_UNAVAILABLE']);
  });

  it('surfaces recorded mandatory failures, stale inputs and a veto with an unknown regime', () => {
    const ctx = capturedContext('UNKNOWN');
    const packets = sample(ctx);
    packets[4] = { ...packets[4], stance: 'OPPOSE', evidence_class: 'SAFETY_VETO', veto: true };
    const { row } = store(ctx, 'qci-veto', packets, {
      state: 'VETOED', missing_inputs: ['mandatory worker without decisive evidence: W-EXE-01',
        'mandatory worker opposing entry: W-RSK-01', 'snapshot 1h candles unavailable or expired before consensus'],
      domains: [
        { domain: 'trend', groups: 1, support: 1, oppose: 1, abstain: 1, score: 0, weight: 0.16, required: true },
        { domain: 'momentum', groups: 1, support: 1, oppose: 0, abstain: 0, score: 1, weight: 0.1, required: true },
        { domain: 'risk', groups: 1, support: 0, oppose: 1, abstain: 0, score: -1, weight: 0, required: true },
        { domain: 'execution', groups: 0, support: 0, oppose: 0, abstain: 0, score: null, weight: 0, required: true },
      ],
    });
    expect(project(row)).toMatchObject({
      status: 'ABSTAIN', reasons: ['QCI_VETOED', 'REGIME_UNKNOWN', 'MANDATORY_EVIDENCE_MISSING',
        'MANDATORY_OPPOSITION_OR_VETO', 'MARKET_EVIDENCE_STALE'], tradingAuthority: false,
      frame: { regime: 'UNKNOWN', unusualRegime: true, outOfDistribution: null,
        missingDomains: ['execution'],
        missingMandatoryWorkers: ['W-EXE-01'], opposingMandatoryWorkers: ['W-RSK-01'],
        staleInputs: ['snapshot 1h candles unavailable or expired before consensus'] },
    });
  });

  it('refuses corrupt or compacted evidence while retaining historical receipt compatibility', () => {
    const ctx = capturedContext();
    const { row, receipt } = store(ctx, 'qci-historical', sample(ctx), {
      method: { id: 'domain-capped-weighted-v3', support_threshold: 0.5, max_opposition: 0.25,
        min_response_ratio: 0.6, calibration: 'NOT_CALIBRATED' },
    });
    const proof = committedConsensus(row.id, CUTOFF, receipt);
    expect(proof).not.toBeNull();
    expect(project(row).reasons).toEqual(['CONSENSUS_METHOD_UNSUPPORTED']);
    expect(committedConsensus(row.id, CUTOFF, receipt)).toEqual(proof);
    const record = JSON.parse(row.record);
    expect(readConsensusDetail({ ...row, record: '{' })).toBeNull();
    expect(project({ ...row, record: J({ ...record, weighted_support: 0.9 }) }).reasons).toEqual(['CONSENSUS_EVIDENCE_UNVERIFIED']);
    const { packets: detail, ...compacted } = record;
    expect(detail).toHaveLength(5);
    expect(project({ ...row, record: J(compacted) }).reasons).toEqual(['PACKET_DETAIL_UNAVAILABLE']);
  });

  it('serves owner-only perception without changing committed evidence', async () => {
    const ctx = capturedContext();
    const { row, receipt } = store(ctx, 'qci-owner-read', sample(ctx));
    const before = committedConsensus(row.id, CUTOFF, receipt);
    expect(before).not.toBeNull();
    const app = await buildApp();
    try {
      const url = '/api/consensus/' + row.id;
      expect((await app.inject({ url })).statusCode).toBe(401);
      const token = createSession('127.0.0.1', 'passphrase');
      const reply = await app.inject({ url, headers: { cookie: 'mia_session=' + token } });
      expect(reply.statusCode).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.json().perception).toEqual(project(row));
      expect(reply.json().perception.frame).not.toBeNull();
      expect(JSON.stringify(reply.json().perception)).not.toContain(receipt);
      expect(rowFor(row.id).record).toBe(row.record);
      expect(committedConsensus(row.id, CUTOFF, receipt)).toEqual(before);
    } finally { await app.close(); }
  });

  it('projects the same scoped perception on the owner decision route without writing evidence', async () => {
    const ctx = capturedContext();
    const { row, receipt } = store(ctx, 'qci-decision-read', sample(ctx));
    const report = storeDecision('decision-with-perception', row);
    const proof = committedConsensus(row.id, CUTOFF, receipt);
    const app = await buildApp();
    try {
      const url = '/api/decisions/' + report.id;
      expect((await app.inject({ url })).statusCode).toBe(401);
      const cookie = 'mia_session=' + createSession('127.0.0.1', 'passphrase');
      const before = get<{ n: number }>('SELECT total_changes() n')!.n;
      const direct = await app.inject({ url: '/api/consensus/' + row.id, headers: { cookie } });
      const decision = await app.inject({ url, headers: { cookie } });
      expect(direct.statusCode).toBe(200);
      expect(decision.statusCode).toBe(200);
      expect(decision.headers['cache-control']).toBe('no-store');
      expect(decision.json()).toEqual({ report, consensus: direct.json() });
      expect(decision.json().consensus.perception).toMatchObject({ status: 'READY', tradingAuthority: false });
      expect(JSON.stringify(decision.json().consensus.perception)).not.toContain(receipt);
      expect(get<{ n: number }>('SELECT total_changes() n')!.n).toBe(before);
      expect(rowFor(row.id)).toEqual(row);
      expect(committedConsensus(row.id, CUTOFF, receipt)).toEqual(proof);
    } finally { await app.close(); }
  });

  it('keeps the decision readable with an unavailable or mismatched consensus link', async () => {
    const ctx = capturedContext();
    const { row } = store(ctx, 'qci-linked', sample(ctx));
    const missing = storeDecision('decision-missing', { ...row, id: 'qci-missing' });
    const candidate = storeDecision('decision-wrong-candidate', { ...row, candidate_id: 'other-candidate' });
    const instrument = storeDecision('decision-wrong-instrument', { ...row, instrument: 'crypto:binance:BTCUSDT' });
    const changedLink = storeDecision('decision-wrong-consensus', row);
    const anotherRound = store(ctx, 'qci-another-round', sample(ctx)).row;
    expect(project(anotherRound).status).toBe('READY');
    run('UPDATE decisions SET consensus_id=? WHERE id=?', anotherRound.id, changedLink.id);
    const missingBinding = { ...storeDecision('decision-missing-consensus-binding', anotherRound), consensus: {} };
    run('UPDATE decisions SET report=? WHERE id=?', J(missingBinding), missingBinding.id);
    const corrupt = storeDecision('decision-corrupt', row);
    const legacy = store(ctx, 'qci-decision-legacy', sample(ctx), {
      method: { id: 'domain-capped-weighted-v3', support_threshold: 0.5, max_opposition: 0.25,
        min_response_ratio: 0.6, calibration: 'NOT_CALIBRATED' },
    }).row;
    const historic = storeDecision('decision-legacy', legacy);
    const app = await buildApp();
    try {
      const cookie = 'mia_session=' + createSession('127.0.0.1', 'passphrase');
      const read = (id: string) => app.inject({ url: '/api/decisions/' + id, headers: { cookie } });
      expect((await read('unavailable-decision')).statusCode).toBe(404);
      for (const report of [missing, candidate, instrument, changedLink, missingBinding]) {
        const response = await read(report.id);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ report, consensus: null });
      }
      run('UPDATE consensus_records SET record=? WHERE id=?', '{', row.id);
      const invalid = await read(corrupt.id);
      expect(invalid.statusCode).toBe(200);
      expect(invalid.json()).toEqual({ report: corrupt, consensus: null });
      const historical = await read(historic.id);
      expect(historical.statusCode).toBe(200);
      expect(historical.json()).toMatchObject({ report: historic, consensus: {
        perception: { status: 'ABSTAIN', reasons: ['CONSENSUS_METHOD_UNSUPPORTED'], frame: null, tradingAuthority: false },
      } });
    } finally { await app.close(); }
  });

  it('distinguishes absent historical recall from invalid captured memory without recomputing it', () => {
    const ctx = capturedContext();
    // The authorization verifier still requires an explicit, matching QCI hash.
    expect(verifyWorkerContextSnapshot(ctx.memorySnapshotId, ctx.candidate.instrumentId,
      undefined as unknown as string)).toBe(false);
    expect(verifyWorkerContextSnapshot(ctx.memorySnapshotId, ctx.candidate.instrumentId, workerContextHash(ctx))).toBe(true);
    const original = get<{ payload: string }>('SELECT payload FROM ditas_snapshots WHERE id=?', ctx.memorySnapshotId)!;
    for (const kind of ['legacy', 'altered'] as const) {
      const payload = JSON.parse(original.payload);
      if (kind === 'legacy') delete payload.recall;
      else payload.recall.recallHash = 'f'.repeat(64);
      // Valid snapshot bytes alone must not turn malformed recall into verified memory.
      const bytes = J(payload), hash = sha256(bytes), snapshotId = 'snap_' + hash;
      run('INSERT INTO ditas_snapshots(id,created_at,instrument,payload,hash) VALUES (?,?,?,?,?)',
        snapshotId, CAPTURED_AT, ctx.candidate.instrumentId, bytes, hash);
      const historical = { ...ctx, memorySnapshotId: snapshotId };
      const { row, receipt } = store(historical, 'qci-recall-' + kind, sample(historical));
      const before = committedConsensus(row.id, CUTOFF, receipt);
      expect(before).not.toBeNull();
      expect(project(row)).toMatchObject({ status: 'READY', tradingAuthority: false,
        frame: { recall: null, recallUnavailableReason: kind === 'legacy' ? 'NOT_CAPTURED' : 'CAPTURED_RECALL_UNVERIFIED' } });
      expect(get<{ payload: string }>('SELECT payload FROM ditas_snapshots WHERE id=?', snapshotId)!.payload).toBe(bytes);
      expect(committedConsensus(row.id, CUTOFF, receipt)).toEqual(before);
    }
  });
});
