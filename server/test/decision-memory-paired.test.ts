// BrainOS G2: the decision row and its hash-chained DITAS memory event on the PostgreSQL rehearsal store match the
// incumbent SQLite write (engine.ts persistDecision / ditas/memory.ts recordOpportunity). Not wired to the runtime.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument } from './helpers.js';
import { all, closeDb, get } from '../src/db/db.js';
import { persistDecision, type DecisionReport } from '../src/decision/engine.js';
import { PostgresDecisionMemory } from '../src/decision/postgresDecisionMemory.js';
import { recordOpportunity, verifyMemory } from '../src/ditas/memory.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import type { Candidate, WorkerContext } from '../src/workers/types.js';

const key = Buffer.alloc(32, 101);
const evidence = Buffer.alloc(32, 103);
const schema = 'mia_rehearsal_decision_memory';
type Row = Record<string, unknown>;

describe('decision memory: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, instrument: string, last: number, snapshotId: string;
  beforeEach(async () => {
    freshDb(); market.reset();
    ({ inst: { id: instrument }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    // An earlier observation leaves one snapshot and one chained event in both stores.
    snapshotId = recordOpportunity({ kind: 'NO_SIGNAL', instrumentId: instrument, dedupeKey: 'seed-observation', reason: 'fixture' }).snapshotId!;
    root = mkdtempSync(join(tmpdir(), 'mia-decision-memory-'));
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  });
  afterEach(async () => { await pg?.close(); pg = undefined; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  const memory = () => new PostgresDecisionMemory(new PostgresRehearsalSession(query, schema));
  const candidate = (): Candidate => ({ id: `cand_${Math.random().toString(36).slice(2)}`, instrumentId: instrument, symbol: 'ETHUSDT',
    market: 'crypto', strategyId: 'trend_pullback', strategyVersion: '1.0.0', interval: '1h', regime: 'TREND_UP' } as unknown as Candidate);
  const report = (cand: Candidate): DecisionReport => ({ id: `dec_${cand.id}`, candidateId: cand.id, instrumentId: instrument, asset: 'ETH',
    direction: 'LONG', reason: 'fixture decision', decision: 'WATCHLIST', opportunity: { score: 61, version: 'v', factors: [], missing: [] },
    risk: null, entryRef: last, stopLoss: last * 0.97, consensus: { id: 'qci_fixture', state: 'NO_QUORUM', support: 0, opposition: 0,
      expiresAt: new Date(Date.now() + 60_000).toISOString() } } as unknown as DecisionReport);
  const decisionShape = (r: Row | undefined) => r && ({ ...r, created_at: undefined, score: Number(r.score) });
  const eventShape = (r: Row | undefined) => r && ({ dedupe_key: r.dedupe_key, kind: r.kind, instrument: r.instrument, strategy: r.strategy,
    decision_id: r.decision_id, snapshot_id: r.snapshot_id, parent_event_id: r.parent_event_id, payload: r.payload, prev_hash: r.prev_hash });
  const pgEvents = async () => (await query('SELECT * FROM ditas_events ORDER BY seq')).map(r => ({ ...r, created_at: Number(r.created_at) }));
  const pgSnapshots = async () => (await query('SELECT * FROM ditas_snapshots')).map(r => ({ ...r, created_at: Number(r.created_at) }));

  it('writes the same decision row and chained DECISION event, and keeps the chain verifiable', async () => {
    const cand = candidate(), r = report(cand);
    persistDecision(r, cand, { memorySnapshotId: snapshotId } as unknown as WorkerContext, 'qci_fixture');
    const event = await memory().recordDecision({ report: r, candidate: cand, consensusId: 'qci_fixture', snapshotId });
    expect(event).toMatchObject({ kind: 'DECISION', decisionId: r.id, snapshotId });
    expect(decisionShape((await query('SELECT * FROM decisions WHERE id=$1', [r.id]))[0]))
      .toEqual(decisionShape(get<Row>('SELECT * FROM decisions WHERE id=?', r.id)));
    // Same content and the same link to the previous event; only the event id and time differ.
    expect(eventShape((await query(`SELECT * FROM ditas_events WHERE dedupe_key=$1`, [`decision:${r.id}`]))[0]))
      .toEqual(eventShape(get<Row>('SELECT * FROM ditas_events WHERE dedupe_key=?', `decision:${r.id}`)));
    expect(verifyMemory(await pgEvents(), await pgSnapshots())).toEqual({ ok: true, entries: 2 });
    expect(verifyMemory()).toEqual({ ok: true, entries: 2 });
  });

  it('appends idempotently per dedupe key and refuses a snapshot of another instrument with nothing written', async () => {
    const first = await memory().recordOpportunity({ kind: 'REJECTED', instrumentId: instrument, dedupeKey: 'rejected-1', reason: 'fixture', snapshotId });
    expect(await memory().recordOpportunity({ kind: 'REJECTED', instrumentId: instrument, dedupeKey: 'rejected-1', reason: 'again', snapshotId }))
      .toEqual(first);
    const cand = { ...candidate(), instrumentId: 'crypto:binance:SOLUSDT' } as Candidate, r = report(cand);
    expect(() => persistDecision(r, cand, { memorySnapshotId: snapshotId } as unknown as WorkerContext, null)).toThrow('invalid original snapshot reference');
    await expect(memory().recordDecision({ report: r, candidate: cand, consensusId: null, snapshotId })).rejects.toThrow('invalid original snapshot reference');
    // The decision row rolled back with the refused event, in both stores.
    expect(get('SELECT 1 FROM decisions WHERE id=?', r.id)).toBeUndefined();
    expect(await query('SELECT 1 FROM decisions WHERE id=$1', [r.id])).toHaveLength(0);
    expect(verifyMemory(await pgEvents(), await pgSnapshots())).toEqual({ ok: true, entries: 2 });
  });

  it('stores a pre-captured snapshot content-addressed, once, and requires one when none is referenced', async () => {
    const snapshot = String(get<Row>('SELECT payload FROM ditas_snapshots WHERE id=?', snapshotId)!.payload).replace('"asOf":', '"asOf":1,"x":');
    const a = await memory().recordOpportunity({ kind: 'NO_SIGNAL', instrumentId: instrument, dedupeKey: 'captured-1', reason: 'fixture', snapshot });
    const b = await memory().recordOpportunity({ kind: 'NO_SIGNAL', instrumentId: instrument, dedupeKey: 'captured-2', reason: 'fixture', snapshot });
    expect(a.snapshotId).toBe(b.snapshotId);
    expect(await query('SELECT 1 FROM ditas_snapshots WHERE id=$1', [a.snapshotId])).toHaveLength(1);
    await expect(memory().recordOpportunity({ kind: 'NO_SIGNAL', instrumentId: instrument, dedupeKey: 'none', reason: 'fixture' }))
      .rejects.toThrow('MEMORY_SNAPSHOT_REQUIRED');
    expect(verifyMemory(await pgEvents(), await pgSnapshots())).toEqual({ ok: true, entries: 3 });
    expect(all('SELECT 1 FROM ditas_events')).toHaveLength(1);
  });
});
