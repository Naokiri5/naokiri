// BrainOS G3: the scan's decision evidence (proposal snapshot, QCI consensus, decision) written to the PostgreSQL rehearsal
// store follows the incumbent SQLite path (market/scanner.ts, decision/engine.ts). Not wired to the runtime.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument } from './helpers.js';
import { all, closeDb } from '../src/db/db.js';
import { updateControl } from '../src/core/mode.js';
import { decide, type DecisionReport } from '../src/decision/engine.js';
import { decidePostgres, evaluatePostgresCandidate, recordPostgresProposal, runPostgresConsensus } from '../src/decision/postgresDecision.js';
import { recordOpportunity } from '../src/ditas/memory.js';
import { verifiedWorkerContextFrom, type SnapshotRow } from '../src/ditas/memoryEvidence.js';
import { buildCandidateContext } from '../src/market/scanner.js';
import { market } from '../src/market/store.js';
import { freezeWorkerContext } from '../src/market/workerContext.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { storageStatus } from '../src/ops/storage.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { commitConsensus } from '../src/qci/committedEvidence.js';
import { runConsensus } from '../src/qci/coordinator.js';
import { commitPostgresConsensus, postgresCommittedConsensus } from '../src/qci/postgresCommittedEvidence.js';
import type { ConsensusRecord } from '../src/qci/schemas.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import type { Candidate, WorkerContext } from '../src/workers/types.js';

const key = Buffer.alloc(32, 71);
const evidence = Buffer.alloc(32, 73);
const schema = 'mia_rehearsal_scan';
const riskGate = { storage: storageStatus };
type Row = Record<string, unknown>;
const EVIDENCE_TABLES = ['ditas_snapshots', 'ditas_events', 'consensus_records', 'decisions'];

function candidate(id: string, instrumentId: string, last: number): Candidate {
  return { id, eventId: `${id}-event`, traceId: `${id}-trace`, instrumentId, symbol: 'ETHUSDT', base: 'ETH', market: 'crypto', venue: 'binance',
    strategyId: 'trend_pullback', strategyVersion: '1.0.0', interval: '1h', regime: 'TREND_UP', createdAt: Date.now(),
    signal: { direction: 'long', entryRef: last, stop: last * 0.95, targets: [{ r: 2, fraction: 1 }], maxHoldBars: 48, trailAfterR: 1,
      trigger: 'deterministic test fixture', invalidation: 'stop hit', reasons: ['fixture signal'] } };
}

/** The decision in a store-neutral shape: everything but row identity and wall-clock stamps. */
function decisionShape(r: DecisionReport) {
  return { decision: r.decision, finalDecision: r.finalDecision, steps: steps(r), missing: r.missingInformation,
    risk: r.risk && { decision: r.risk.decision, reasonCodes: r.risk.reasonCodes, sizing: r.risk.sizing, policyVersion: r.risk.policyVersion },
    positionSize: r.positionSize, score: r.opportunity.score, consensusState: r.consensus.state };
}
/** Step details with their wall-clock ages (quote and candle age) removed: the two decisions run moments apart. */
function steps(r: DecisionReport) {
  return r.steps.map(s => ({ ...s, detail: s.detail.replace(/[0-9.]+s old/g, "Ns old") }));
}

/** The favourable consensus fixture of decision-mode-parity.test.ts, from a real observed record. */
function favourable(observed: ConsensusRecord): ConsensusRecord {
  return { ...observed, consensus_id: `${observed.consensus_id}_fixture`, state: 'STRONG_CONSENSUS', commit_receipt: undefined,
    expires_at: new Date(Date.now() + 60_000).toISOString(), weighted_opposition: 0,
    domains: observed.domains.map(d => ({ ...d, score: 1, support: 1, oppose: 0, abstain: 0 })) };
}

describe('scan decision evidence: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, instrument: string, last: number;
  beforeEach(() => {
    freshDb(); market.reset();
    seedInstrument('BTCUSDT');
    ({ inst: { id: instrument }, last } = seedInstrument('ETHUSDT') as any);
    acceptPolicy('owner', DEFAULT_POLICY); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000); updateControl('owner', { mode: 'PAPER' });
    root = mkdtempSync(join(tmpdir(), 'mia-scan-evidence-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Row>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const session = () => new PostgresRehearsalSession(query, schema);
  const sqliteCounts = () => Object.fromEntries(EVIDENCE_TABLES.map(t => [t, all(`SELECT * FROM ${t}`).length]));
  const pgCounts = async () => Object.fromEntries(await Promise.all(EVIDENCE_TABLES.map(async t =>
    [t, Number((await query(`SELECT COUNT(*)::int AS n FROM ${t}`))[0].n)])));

  /** The scanner's proposal capture on SQLite (market/scanner.ts captureProposalContext). */
  function sqliteProposal(cand: Candidate): WorkerContext {
    const { context, proposalTicker } = buildCandidateContext(cand);
    const proposal = recordOpportunity({ kind: 'PROPOSAL', instrumentId: cand.instrumentId, strategyId: cand.strategyId,
      dedupeKey: `proposal:${cand.id}`, reason: 'fixture proposal', candidate: context.candidate, ctx: context, proposalTicker });
    return freezeWorkerContext({ ...context, memorySnapshotId: proposal.snapshotId! });
  }
  async function pgProposal(cand: Candidate): Promise<WorkerContext> {
    const { context, proposalTicker } = buildCandidateContext(cand);
    return recordPostgresProposal(session(), { context, reason: 'fixture proposal', proposalTicker });
  }

  it('stores the proposal snapshot at the database clock, verifiable, and once per candidate', async () => {
    const incumbent = sqliteProposal(candidate('cand-scan-proposal-s', instrument, last));
    await importSnapshot();
    const cand = candidate('cand-scan-proposal', instrument, last);
    const ctx = await pgProposal(cand);
    const rows = await query('SELECT id,created_at,instrument,payload,hash FROM ditas_snapshots WHERE id=$1', [ctx.memorySnapshotId]);
    expect(rows).toHaveLength(1);
    const row = rows[0] as unknown as SnapshotRow & { created_at: unknown };
    expect(JSON.parse(String(row.payload)).asOf).toBe(Number(row.created_at));
    const verified = verifiedWorkerContextFrom(row, ctx.memorySnapshotId!, instrument);
    expect(verified).not.toBeNull();
    // Same capture as the incumbent: the same payload fields, the same working memory and cohort.
    const sRow = all<SnapshotRow>('SELECT instrument,payload,hash FROM ditas_snapshots WHERE id=?', incumbent.memorySnapshotId)[0];
    const sVerified = verifiedWorkerContextFrom(sRow, incumbent.memorySnapshotId!, instrument)!;
    expect(Object.keys(JSON.parse(String(row.payload))).sort()).toEqual(Object.keys(JSON.parse(sRow.payload)).sort());
    expect(verified!.strategyRegimePolicy).toEqual(sVerified.strategyRegimePolicy);
    expect(verified!.recall).toMatchObject({ status: (sVerified.recall as { status: string }).status });
    // (Context ages differ: the two captures run moments apart.)
    const stable = (c: WorkerContext) => ({ ticker: c.ticker, feeRate: c.feeRate, intendedNotional: c.intendedNotional, strategyStats: c.strategyStats });
    expect(stable(verified!.context as WorkerContext)).toEqual(stable(sVerified.context as WorkerContext));
    const events = await query(`SELECT kind,dedupe_key,snapshot_id FROM ditas_events WHERE kind='PROPOSAL' AND dedupe_key=$1`, [`proposal:${cand.id}`]);
    expect(events).toEqual([{ kind: 'PROPOSAL', dedupe_key: `proposal:${cand.id}`, snapshot_id: ctx.memorySnapshotId }]);
    // The same candidate again returns the stored snapshot and writes nothing.
    const before = await pgCounts();
    expect((await pgProposal(cand)).memorySnapshotId).toBe(ctx.memorySnapshotId);
    expect(await pgCounts()).toEqual(before);
  });

  it('commits the consensus on PostgreSQL and verifies it only with its receipt', async () => {
    await importSnapshot();
    const ctx = await pgProposal(candidate('cand-scan-qci', instrument, last));
    const rec = await runPostgresConsensus(session(), ctx);
    expect(rec.commit_receipt).toEqual(expect.any(String));
    const at = Date.now();
    expect(await session().readSnapshot(q => postgresCommittedConsensus(q, rec.consensus_id, at, rec.commit_receipt))).not.toBeNull();
    const forged = rec.commit_receipt!.replace(/^./, c => (c === 'a' ? 'b' : 'a'));
    expect(await session().readSnapshot(q => postgresCommittedConsensus(q, rec.consensus_id, at, forged))).toBeNull();
    expect(await session().readSnapshot(q => postgresCommittedConsensus(q, rec.consensus_id, at, undefined))).toBeNull();
    // The incumbent consensus table is untouched.
    expect(all('SELECT * FROM consensus_records')).toEqual([]);
  });

  it('makes the same decision as SQLite for ENTER, WAIT and REJECT, with the risk gate run on each store', async () => {
    const sCtx = sqliteProposal(candidate('cand-scan-sqlite', instrument, last));
    const sObserved = await runConsensus(sCtx);
    await importSnapshot();
    const pCtx = await pgProposal(candidate('cand-scan-pg', instrument, last));
    const pObserved = await runPostgresConsensus(session(), pCtx);
    const stats = { trades: 100, expectancyR: 0.2 };
    for (const [state, expected] of [['STRONG_CONSENSUS', 'ENTER'], ['NO_QUORUM', 'WAIT'], ['VETOED', 'REJECT']] as const) {
      const sRec = { ...favourable(sObserved), consensus_id: `${sObserved.consensus_id}_${state}`, state };
      sRec.commit_receipt = commitConsensus(sRec, []);
      const pRec = { ...favourable(pObserved), consensus_id: `${pObserved.consensus_id}_${state}`, state };
      pRec.commit_receipt = await commitPostgresConsensus(session(), pRec, []);
      const sReport = decide(sCtx.candidate, sCtx, sRec, stats, 0);
      const pReport = await decidePostgres(session(), { cand: pCtx.candidate, ctx: pCtx, qci: pRec, stratStats: stats, correlatedOpen: 0 }, riskGate);
      expect(pReport.finalDecision).toBe(expected);
      expect(decisionShape(pReport)).toEqual(decisionShape(sReport));
      const stored = await query('SELECT decision,consensus_id FROM decisions WHERE id=$1', [pReport.id]);
      expect(stored).toEqual([{ decision: pReport.decision, consensus_id: pRec.consensus_id }]);
      expect(await query(`SELECT COUNT(*)::int AS n FROM ditas_events WHERE kind='DECISION' AND decision_id=$1`, [pReport.id])).toEqual([{ n: 1 }]);
    }
  });

  it('refuses an altered or forged consensus proof the same way on both stores', async () => {
    const sCtx = sqliteProposal(candidate('cand-scan-forged-s', instrument, last));
    const sRec = favourable(await runConsensus(sCtx));
    sRec.commit_receipt = commitConsensus(sRec, []);
    await importSnapshot();
    const pCtx = await pgProposal(candidate('cand-scan-forged-p', instrument, last));
    const pRec = favourable(await runPostgresConsensus(session(), pCtx));
    pRec.commit_receipt = await commitPostgresConsensus(session(), pRec, []);
    const stats = { trades: 100, expectancyR: 0.2 };
    const forge = (r: ConsensusRecord) => ({ ...r, commit_receipt: r.commit_receipt!.replace(/^./, c => (c === 'a' ? 'b' : 'a')) });
    const sReport = decide(sCtx.candidate, sCtx, forge(sRec), stats, 0);
    const pReport = await decidePostgres(session(), { cand: pCtx.candidate, ctx: pCtx, qci: forge(pRec), stratStats: stats, correlatedOpen: 0 }, riskGate);
    expect(pReport.finalDecision).not.toBe('ENTER');
    expect(pReport.missingInformation).toContain('QCI_COMMITTED_EVIDENCE_UNVERIFIED');
    expect(decisionShape(pReport)).toEqual(decisionShape(sReport));
    // A proof made on the incumbent store does not verify on PostgreSQL.
    const crossed = await decidePostgres(session(), { cand: pCtx.candidate, ctx: pCtx, qci: { ...pRec, commit_receipt: sRec.commit_receipt }, stratStats: stats, correlatedOpen: 0 }, riskGate);
    expect(crossed.missingInformation).toContain('QCI_COMMITTED_EVIDENCE_UNVERIFIED');
  });

  it('refuses to write evidence when the database and process clocks disagree, and writes nothing', async () => {
    await importSnapshot();
    const before = await pgCounts();
    const cand = candidate('cand-scan-skew', instrument, last);
    const { context, proposalTicker } = buildCandidateContext(cand);
    // The database clock runs 5 s ahead of the process (PGlite takes its clock from the process, so shift its answer).
    const skewed: PgQuery = async (sql, params) => {
      const rows = await query(sql, params);
      return sql.includes('clock_timestamp()') ? rows.map(r => ({ ...r, now: String(Number(r.now) + 5_000) })) : rows;
    };
    await expect(recordPostgresProposal(new PostgresRehearsalSession(skewed, schema), { context, reason: 'fixture proposal', proposalTicker }))
      .rejects.toThrow('EVIDENCE_CLOCK_SKEW');
    expect(await pgCounts()).toEqual(before);
  });

  it('keeps the evidence chronology recall requires: snapshot, report, decision row, then DECISION event', async () => {
    await importSnapshot();
    const cand = candidate('cand-scan-chrono', instrument, last);
    const out = await evaluatePostgresCandidate(session(), { candidate: cand, reason: 'fixture proposal', riskGate });
    const snap = Number((await query('SELECT created_at::text AS t FROM ditas_snapshots WHERE id=$1', [out.context.memorySnapshotId]))[0].t);
    const asOf = JSON.parse(String((await query('SELECT payload FROM ditas_snapshots WHERE id=$1', [out.context.memorySnapshotId]))[0].payload)).asOf;
    const decided = Number((await query('SELECT created_at::text AS t FROM decisions WHERE id=$1', [out.report.id]))[0].t);
    const event = Number((await query(`SELECT created_at::text AS t FROM ditas_events WHERE kind='DECISION' AND decision_id=$1`, [out.report.id]))[0].t);
    expect(asOf).toBe(snap);
    expect(snap).toBeLessThanOrEqual(Date.parse(out.report.createdAt));
    expect(Date.parse(out.report.createdAt)).toBeLessThanOrEqual(decided);
    expect(decided).toBeLessThanOrEqual(event);
  });

  it('writes one candidate end to end on PostgreSQL only', async () => {
    await importSnapshot();
    const sqliteBefore = sqliteCounts();
    const pgBefore = await pgCounts();
    const cand = candidate('cand-scan-e2e', instrument, last);
    const cursors: number[] = [];
    const out = await evaluatePostgresCandidate(session(), { candidate: cand, reason: 'fixture proposal', riskGate,
      scanCheckpoint: cursor => { cursors.push(cursor); return { version: 1, key: 'k', settlementCursor: cursor, expiresAt: Date.now() + 60_000, waitEligible: true }; } });
    // The checkpoint is made from PostgreSQL's own settlement cursor, read just before the decision.
    expect(cursors).toEqual([0]);
    expect(out.report.scanCheckpoint).toMatchObject({ settlementCursor: 0 });
    expect(out.context.memorySnapshotId).toEqual(expect.any(String));
    expect(out.consensus.commit_receipt).toEqual(expect.any(String));
    expect(out.report.consensus.id).toBe(out.consensus.consensus_id);
    const after = await pgCounts();
    expect(after).toEqual({ ditas_snapshots: pgBefore.ditas_snapshots + 1, ditas_events: pgBefore.ditas_events + 2,
      consensus_records: pgBefore.consensus_records + 1, decisions: pgBefore.decisions + 1 });
    expect(sqliteCounts()).toEqual(sqliteBefore);
  });
});
