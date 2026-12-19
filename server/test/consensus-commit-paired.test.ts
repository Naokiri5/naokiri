// BrainOS G3: the QCI consensus commit on the PostgreSQL rehearsal store (qci/postgresCommittedEvidence.ts) stores the
// same row as the incumbent SQLite commitConsensus and verifies with the same fail-closed rule.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonical } from '../src/core/signing.js';
import { sha256 } from '../src/core/util.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb } from './helpers.js';
import { commitFixtureConsensus } from './entryFixtures.js';
import { closeDb, get } from '../src/db/db.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { committedConsensus, consensusCommitRow, type ConsensusRow } from '../src/qci/committedEvidence.js';
import { commitPostgresConsensus, postgresCommittedConsensus, readPostgresConsensusRow } from '../src/qci/postgresCommittedEvidence.js';
import type { ConsensusRecord, EvidencePacket } from '../src/qci/schemas.js';

const key = Buffer.alloc(32, 81);
const evidence = Buffer.alloc(32, 83);
const schema = 'mia_rehearsal_consensus';

function consensus(id: string, now = Date.now()): ConsensusRecord {
  return {
    schema_version: '1.0', consensus_id: id, candidate_id: `cand_${id}`, event_id: 'evt-consensus-paired',
    instrument_id: 'binance:spot:ETHUSDT', strategy_id: 'trend_pullback', strategy_version: '1.0.0', trace_id: 'tr-consensus',
    state: 'STRONG_CONSENSUS', reason_codes: ['PAIRED TEST'], created_at: new Date(now - 1_000).toISOString(),
    expires_at: new Date(now + 60_000).toISOString(), analysis_ms: 1,
    method: { id: 'domain-capped-weighted-v4', support_threshold: 0.5, max_opposition: 0.25, min_response_ratio: 0.6, calibration: 'NOT_CALIBRATED' },
    workers: { eligible: 0, responding: 0, abstaining: 0, failed: 0, quarantined: 0, rejected_packets: 0 },
    domains: [], dependency_groups: 0, weighted_support: 0.7, weighted_opposition: 0.1,
    vetoes: [], challenge: [], missing_inputs: [], coordinator_version: 'paired-test',
  } as ConsensusRecord;
}
const packets: EvidencePacket[] = [];
type Row = Record<string, unknown>;
/** The record bytes as the commit protocol defines them, written out independently of the shared row builder. */
function expectedRecord(record: ConsensusRecord, packets: EvidencePacket[], receipt: string) {
  const { commit_receipt: _r, ...summary } = record;
  const payload = { ...summary, packets, receipt_hash: sha256(receipt) };
  return JSON.stringify({ ...payload, evidence_hash: sha256(canonical(payload)) });
}
/** The stored record without the receipt digest and the hash over it, which differ by receipt. */
const recordBody = (row: Row | ConsensusRow | undefined) => {
  if (!row) return row;
  const { receipt_hash: _r, evidence_hash: _e, ...body } = JSON.parse(String(row.record));
  return { id: row.id, candidate_id: row.candidate_id, instrument: row.instrument, state: row.state,
    created_at: Number(row.created_at), expires_at: Number(row.expires_at), body };
};

describe('consensus commit: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, session: PostgresRehearsalSession;
  beforeEach(async () => {
    freshDb();
    root = mkdtempSync(join(tmpdir(), 'mia-consensus-'));
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
    // Warm the connection so the first commit measures the store, not WASM start-up.
    await query('SELECT 1 FROM consensus_records LIMIT 1');
    session = new PostgresRehearsalSession(query, schema);
  });
  afterEach(async () => { await pg?.close(); pg = undefined; closeDb(); if (root) rmSync(root, { recursive: true, force: true }); });

  it('stores the same row as SQLite and both verify the same consensus with their own receipt', async () => {
    const record = consensus('qci_paired_same');
    const sqliteReceipt = commitFixtureConsensus(record, packets);
    const pgReceipt = await commitPostgresConsensus(session, record, packets);
    expect(pgReceipt).toMatch(/^[0-9a-f]{64}$/);
    expect(pgReceipt).not.toBe(sqliteReceipt);
    const pgRow = await readPostgresConsensusRow(query, record.consensus_id);
    expect(recordBody(pgRow)).toEqual(recordBody(get<Row>('SELECT * FROM consensus_records WHERE id=?', record.consensus_id)));
    // Each store holds exactly the protocol's bytes for its own receipt, checked against an independent rebuild.
    const sqliteRow = get<Row>('SELECT * FROM consensus_records WHERE id=?', record.consensus_id)!;
    expect(sqliteRow.record).toBe(expectedRecord(record, packets, sqliteReceipt));
    expect(pgRow!.record).toBe(expectedRecord(record, packets, pgReceipt));
    expect(consensusCommitRow(record, packets, pgReceipt)[6]).toBe(pgRow!.record);
    expect([pgRow!.created_at, pgRow!.expires_at]).toEqual([Date.parse(record.created_at), Date.parse(record.expires_at)]);
    const at = Date.now();
    const pgProof = await postgresCommittedConsensus(query, record.consensus_id, at, pgReceipt);
    const sqliteProof = committedConsensus(record.consensus_id, at, sqliteReceipt);
    expect(pgProof?.consensus).toEqual(sqliteProof?.consensus);
    expect(pgProof?.hash).toBe(JSON.parse(String(pgRow!.record)).evidence_hash);
  });

  it('never verifies with the wrong receipt, after expiry, before creation, or with altered bytes', async () => {
    const record = consensus('qci_paired_refusals');
    const receipt = await commitPostgresConsensus(session, record, packets);
    const at = Date.now();
    expect(await postgresCommittedConsensus(query, record.consensus_id, at, receipt)).not.toBeNull();
    expect(await postgresCommittedConsensus(query, record.consensus_id, at, '0'.repeat(64))).toBeNull();
    expect(await postgresCommittedConsensus(query, record.consensus_id, at)).toBeNull();
    expect(await postgresCommittedConsensus(query, record.consensus_id, Date.parse(record.expires_at), receipt)).toBeNull();
    expect(await postgresCommittedConsensus(query, record.consensus_id, Date.parse(record.created_at) - 1, receipt)).toBeNull();
    expect(await postgresCommittedConsensus(query, 'qci_missing', at, receipt)).toBeNull();
    const stored = JSON.parse(String((await readPostgresConsensusRow(query, record.consensus_id))!.record));
    await query('UPDATE consensus_records SET record=$1 WHERE id=$2', [JSON.stringify({ ...stored, weighted_support: 0.99 }), record.consensus_id]);
    expect(await postgresCommittedConsensus(query, record.consensus_id, at, receipt)).toBeNull();
  });

  it('a failed commit returns no receipt and leaves the original row untouched', async () => {
    const record = consensus('qci_paired_duplicate');
    const receipt = await commitPostgresConsensus(session, record, packets);
    const before = await readPostgresConsensusRow(query, record.consensus_id);
    await expect(commitPostgresConsensus(session, { ...record, weighted_support: 0.9 }, packets)).rejects.toThrow('QCI_EVIDENCE_NOT_DURABLY_COMMITTED');
    expect(await readPostgresConsensusRow(query, record.consensus_id)).toEqual(before);
    expect(await postgresCommittedConsensus(query, record.consensus_id, Date.now(), receipt)).not.toBeNull();
  });

  it('a commit that finishes after the budget returns no receipt', async () => {
    const record = consensus('qci_paired_late');
    let calls = 0;
    // The clock reads at the start, then far past the 250 ms budget once the commit has returned.
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (calls++ === 0 ? 1_000 : 1_000 + 251));
    try {
      await expect(commitPostgresConsensus(session, record, packets)).rejects.toThrow('QCI_EVIDENCE_NOT_DURABLY_COMMITTED');
    } finally { clock.mockRestore(); }
    // The row may have reached disk, but no receipt was ever returned, so it can never verify.
    const row = await readPostgresConsensusRow(query, record.consensus_id);
    expect(row).toBeDefined();
    expect(await postgresCommittedConsensus(query, record.consensus_id, Date.now())).toBeNull();
  });

  it('a slow commit returns no receipt; the insert runs under the 250 ms statement timeout, scoped to its transaction', async () => {
    const record = consensus('qci_paired_slow');
    // PGlite does not cancel statements, so the cancellation itself is proven on PostgreSQL 16
    // (postgres-distributed.test.ts); here the timeout is in force for the insert and the late commit still fails closed.
    let timeoutAtInsert: unknown;
    const slow: PgQuery = async (sql, params) => {
      if (sql.startsWith('INSERT INTO consensus_records')) {
        timeoutAtInsert = (await query('SHOW statement_timeout'))[0].statement_timeout;
        await query('SELECT pg_sleep(0.3)');
      }
      return query(sql, params);
    };
    await expect(commitPostgresConsensus(new PostgresRehearsalSession(slow, schema), record, packets)).rejects.toThrow('QCI_EVIDENCE_NOT_DURABLY_COMMITTED');
    expect(timeoutAtInsert).toBe('250ms');
    expect((await query('SHOW statement_timeout'))[0].statement_timeout).toBe('0');
    expect(await postgresCommittedConsensus(query, record.consensus_id, Date.now())).toBeNull();
  });
});
