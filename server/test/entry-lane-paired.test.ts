// BrainOS G3: the engine's entry lane on the PostgreSQL rehearsal store (exec/postgresEntryLane.ts) must do what the
// incumbent SQLite lane does for the same decision (bot.ts onDecision -> oms.ts submitEntry / queueForApproval):
// book the same entry, record the same refusals, write nothing on an authority conflict and queue the same approval.
import { storageStatus } from '../src/ops/storage.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { mirrorEntryEvidence, seedFixtureApprovalEvidence, seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { closeDb, get } from '../src/db/db.js';
import { config } from '../src/config.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { openPaperSpotSession } from '../src/ops/durableSession.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import type { EngineView } from '../src/ops/readiness.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { market } from '../src/market/store.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { queueForApproval, submitEntry } from '../src/exec/oms.js';
import { PostgresEntryLane, type PostgresEntryLaneContext } from '../src/exec/postgresEntryLane.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { decisionEvidenceHash } from '../src/decision/commitment.js';
import { PostgresDecisionMemory } from '../src/decision/postgresDecisionMemory.js';
import { commitPostgresConsensus } from '../src/qci/postgresCommittedEvidence.js';
import type { ConsensusRecord } from '../src/qci/schemas.js';
import type { Candidate } from '../src/workers/types.js';

const key = Buffer.alloc(32, 71);
const evidence = Buffer.alloc(32, 73);
const schema = 'mia_rehearsal_entry_lane';
type Row = Record<string, unknown>;
const num = (v: unknown) => (v == null ? v : Number(v));

function entryReport(id: string, last: number, decision: DecisionReport['decision'] = 'PAPER_TRADE', stopRatio = 0.97): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  const seed = decision === 'APPROVED_FOR_USER_CONFIRMATION' ? seedFixtureApprovalEvidence : seedFixtureEntryEvidence;
  return seed({ createdAt: new Date(Date.now() - 1).toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-lane', asset: id.split(':')[2],
    instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * stopRatio, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision, opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}
/** The booked rows that must agree (ids differ by construction). */
const orderFields = (o: Row | undefined) => o && ({ client_order_id: o.client_order_id, side: o.side, type: o.type, qty: num(o.qty), status: o.status,
  purpose: o.purpose, filled_qty: num(o.filled_qty), avg_price: num(o.avg_price), fees: num(o.fees), decision_id: o.decision_id,
  reject_reason: o.reject_reason, limit_price: num(o.limit_price), stop_price: num(o.stop_price), account: o.account, venue: o.venue });
const positionFields = (p: Row | undefined) => p && ({ instrument: p.instrument, qty: num(p.qty), entry_price: num(p.entry_price),
  stop_price: num(p.stop_price), status: p.status, strategy: p.strategy, planned_risk: num(p.planned_risk), decision_id: p.decision_id });

describe('entry lane: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence, instrument: string, last: number, monitorAt: number;
  const offline = config.offline;
  beforeEach(() => {
    freshDb(); market.reset();
    ({ inst: { id: instrument }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    setupOwner('entry lane paired fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'pg-lane-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    const now = Date.now();
    monitorAt = Number(laneCheckpoint('protection')!.finished_at);
    const engine: EngineView = { running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now,
      lastMonitorAt: monitorAt, monitorFailing: false };
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    try { config.offline = false; expect(openPaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' }); }
    finally { config.offline = offline; }
    root = mkdtempSync(join(tmpdir(), 'mia-entry-lane-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined; config.offline = offline; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const lane = () => new PostgresEntryLane(new PostgresRehearsalSession(query, schema));
  const ctx = (at: number, over: Partial<PostgresEntryLaneContext> = {}): PostgresEntryLaneContext =>
    ({ fence, riskGate: { storage: storageStatus }, clock: () => at, monitor: { lastMonitorAt: monitorAt, monitorFailing: false }, ...over });
  /** The lane run at a pinned clock, the decision's evidence copied first (reports are created after the import). */
  const pgDecide = async (report: DecisionReport, at: number) => {
    await mirrorEntryEvidence(query, report);
    return lane().onDecision(report, ctx(at));
  };
  function sqliteAt<T>(at: number, fn: () => T): T {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(at);
    try { return fn(); } finally { spy.mockRestore(); }
  }
  const sqliteOrder = (coid: string) => orderFields(get<Row>('SELECT * FROM orders WHERE client_order_id=?', coid));
  const pgOrder = async (coid: string) => orderFields((await query('SELECT * FROM orders WHERE client_order_id=$1', [coid]))[0]);
  const pgCounts = async () => ({
    orders: Number((await query('SELECT count(*)::text AS n FROM orders'))[0].n),
    positions: Number((await query('SELECT count(*)::text AS n FROM positions'))[0].n),
    ledger: Number((await query('SELECT count(*)::text AS n FROM ledger_entries'))[0].n),
  });

  it('a bot PAPER_TRADE decision books the same order and position as SQLite submitEntry', async () => {
    const report = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now(), coid = `entry-${report.candidateId}`;
    expect(submitEntry(report, 'bot', at, fence)).toMatchObject({ ok: true });
    const out = await pgDecide(report, at);
    expect(out).toMatchObject({ kind: 'ENTRY', result: { ok: true } });
    expect(await pgOrder(coid)).toEqual(sqliteOrder(coid));
    const sqlitePos = get<Row>('SELECT * FROM positions WHERE instrument=?', instrument);
    expect(positionFields((await query('SELECT * FROM positions WHERE instrument=$1', [instrument]))[0])).toEqual(positionFields(sqlitePos));
  });

  it('a gate refusal is recorded as the same REJECTED entry order', async () => {
    const first = entryReport(instrument, last), second = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now();
    expect(submitEntry(first, 'bot', at, fence)).toMatchObject({ ok: true });
    const sqlite = submitEntry(second, 'bot', at, fence) as { ok: boolean; reason?: string };
    expect(sqlite).toMatchObject({ ok: false });
    expect(await pgDecide(first, at)).toMatchObject({ kind: 'ENTRY', result: { ok: true } });
    const out = await pgDecide(second, at) as any;
    expect(out).toMatchObject({ kind: 'ENTRY', result: { ok: false, recorded: true, reason: sqlite.reason } });
    expect(out.result.reason).toMatch(/^LAST_MOMENT_RISK_DENY: .*DUPLICATE_INSTRUMENT_POSITION/);
    const coid = `entry-${second.candidateId}`;
    expect(await pgOrder(coid)).toEqual(sqliteOrder(coid));
    // A retried decision never books twice.
    expect((await pgDecide(second, at) as any).result).toMatchObject({ ok: false });
    expect(await query('SELECT 1 FROM positions')).toHaveLength(1);
  });

  it('an authority conflict on this store (emergency stop, lost lease) writes nothing', async () => {
    await importSnapshot();
    const at = Date.now(), before = await pgCounts();
    const control = String((await query(`SELECT value FROM settings WHERE key='control'`))[0].value);
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [JSON.stringify({ ...JSON.parse(control), emergency: true })]);
    const stopped = await pgDecide(entryReport(instrument, last), at) as any;
    expect(stopped).toMatchObject({ kind: 'ENTRY', result: { ok: false } });
    expect(stopped.result.recorded).toBeUndefined();
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [control]);
    const stale = { ...fence, epoch: fence.epoch + 1 };
    const fenced = await lane().onDecision(entryReport(instrument, last), ctx(at, { fence: stale }))
      .catch((e: Error) => ({ thrown: e.message }));
    expect(fenced).not.toMatchObject({ result: { ok: true } });
    expect(fenced).not.toMatchObject({ result: { recorded: true } });
    expect(await pgCounts()).toEqual(before);
  });

  it('an approval decision queues the same pending order as SQLite queueForApproval', async () => {
    const report = entryReport(instrument, last, 'APPROVED_FOR_USER_CONFIRMATION');
    await importSnapshot();
    const at = Date.now(), coid = `entry-${report.candidateId}`;
    expect(sqliteAt(at, () => queueForApproval(report, fence))).toBeTruthy();
    expect(await pgDecide(report, at)).toMatchObject({ kind: 'APPROVAL', result: { ok: true } });
    expect(await pgOrder(coid)).toEqual(sqliteOrder(coid));
    expect(await lane().onDecision({ ...report, source: 'MANUAL' } as DecisionReport, ctx(at)))
      .toEqual({ kind: 'IGNORED', reason: 'MANUAL_ANALYSIS_HAS_NO_ENTRY_AUTHORITY' });
  });

  it('a stale or failing protection monitor, or a monitor beat from another checkpoint, writes nothing', async () => {
    await importSnapshot();
    const at = Date.now(), before = await pgCounts();
    const report = entryReport(instrument, last);
    await mirrorEntryEvidence(query, report);
    expect(await lane().onDecision(report, ctx(at, { monitor: { lastMonitorAt: monitorAt, monitorFailing: true } })))
      .toEqual({ kind: 'IGNORED', reason: 'PROTECTION_MONITOR_NOT_CURRENT' });
    expect(await lane().onDecision(report, ctx(at, { monitor: { lastMonitorAt: Number(laneCheckpoint('protection')!.started_at) - 1, monitorFailing: false } })))
      .toEqual({ kind: 'IGNORED', reason: 'PROTECTION_NOT_CURRENT' });
    expect(await pgCounts()).toEqual(before);
  });

  it('a decision whose stored evidence is missing on this store records nothing, as SQLite (entry and approval)', async () => {
    await importSnapshot();
    const at = Date.now(), before = await pgCounts();
    // Evidence created after the import and never copied: the gate would deny the duplicate, but evidence answers first.
    const entry = await lane().onDecision(entryReport(instrument, last), ctx(at)) as any;
    expect(entry).toMatchObject({ kind: 'ENTRY', result: { ok: false } });
    expect(entry.result.recorded).toBeUndefined();
    const approval = await lane().onDecision(entryReport(instrument, last, 'APPROVED_FOR_USER_CONFIRMATION'), ctx(at)) as any;
    expect(approval).toMatchObject({ kind: 'APPROVAL', result: { ok: false } });
    expect(await pgCounts()).toEqual(before);
  });

  it('an existing order for the candidate answers DUPLICATE first, as SQLite, without a second row', async () => {
    const report = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now();
    expect(submitEntry(report, 'bot', at, fence)).toMatchObject({ ok: true });
    const sqliteRetry = submitEntry(report, 'bot', at, fence) as { reason?: string };
    expect(await pgDecide(report, at)).toMatchObject({ kind: 'ENTRY', result: { ok: true } });
    const retry = await pgDecide(report, at) as any;
    expect(retry.result.reason).toMatch(/^DUPLICATE: order .* already FILLED$/);
    expect(sqliteRetry.reason).toMatch(/^DUPLICATE: order .* already FILLED$/);
    expect(await query(`SELECT 1 FROM orders WHERE purpose='ENTRY'`)).toHaveLength(1);
  });

  it('a decision whose evidence was committed only on PostgreSQL (consensus, decision row, memory event) books', async () => {
    await importSnapshot();
    const now = Date.now(), cid = `cand_native_${Math.random().toString(36).slice(2)}`;
    const expiresAt = new Date(now + 60_000).toISOString();
    const record = { schema_version: '1.0', consensus_id: `qci_native_${cid}`, candidate_id: cid, event_id: 'evt-native',
      instrument_id: instrument, strategy_id: 'trend_pullback', strategy_version: '1.0.0', trace_id: 'tr-native', state: 'STRONG_CONSENSUS',
      reason_codes: ['NATIVE POSTGRES EVIDENCE'], created_at: new Date(now - 1_000).toISOString(), expires_at: expiresAt, analysis_ms: 1,
      method: { id: 'domain-capped-weighted-v4', support_threshold: 0.5, max_opposition: 0.25, min_response_ratio: 0.6, calibration: 'NOT_CALIBRATED' },
      workers: { eligible: 0, responding: 0, abstaining: 0, failed: 0, quarantined: 0, rejected_packets: 0 },
      domains: [], dependency_groups: 0, weighted_support: 0.7, weighted_opposition: 0.1, vetoes: [], challenge: [], missing_inputs: [],
      coordinator_version: 'native-test' } as ConsensusRecord;
    const session = new PostgresRehearsalSession(query, schema);
    const receipt = await commitPostgresConsensus(session, record, []);
    const proof = JSON.parse(String((await query('SELECT record FROM consensus_records WHERE id=$1', [record.consensus_id]))[0].record));
    const report = { createdAt: new Date(now - 1).toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-native', asset: 'ETHUSDT',
      instrumentId: instrument, market: 'crypto', venue: 'binance', direction: 'LONG', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
      entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
      consensus: { id: record.consensus_id, state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt, evidenceHash: proof.evidence_hash, commitReceipt: receipt },
      decision: 'PAPER_TRADE', reason: 'native evidence', opportunity: { score: 70, version: 'v', factors: [], missing: [] } } as unknown as DecisionReport;
    report.evidenceHash = decisionEvidenceHash(report);
    const candidate = { id: cid, instrumentId: instrument, market: 'crypto', strategyId: 'trend_pullback', strategyVersion: '1.0.0' } as Candidate;
    await new PostgresDecisionMemory(session).recordDecision({ report, candidate, consensusId: record.consensus_id,
      snapshot: JSON.stringify({ instrument, note: 'native evidence snapshot' }) });
    // SQLite holds none of this evidence: only PostgreSQL can authorize the entry.
    expect(get('SELECT 1 FROM consensus_records WHERE id=?', record.consensus_id)).toBeUndefined();
    // The same decision presented with any other receipt is not the committed evidence: refused, nothing written.
    const before = await pgCounts();
    const forged = { ...report, consensus: { ...report.consensus, commitReceipt: '0'.repeat(64) } } as DecisionReport;
    expect(await lane().onDecision(forged, ctx(Date.now()))).toEqual({ kind: 'ENTRY', result: { ok: false, reason: 'QCI_COMMITTED_EVIDENCE_UNVERIFIED' } });
    expect(await pgCounts()).toEqual(before);
    const out = await lane().onDecision(report, ctx(Date.now()));
    expect(out).toMatchObject({ kind: 'ENTRY', result: { ok: true } });
    expect(await query(`SELECT status, decision_id FROM orders WHERE client_order_id=$1`, [`entry-${cid}`])).toEqual([{ status: 'FILLED', decision_id: report.id }]);
  });
});
