/**
 * PostgreSQL rehearsal port of the decision write (engine.ts persistDecision) and the DITAS opportunity append
 * (ditas/memory.ts recordOpportunity), BrainOS G2. Not wired to the runtime: SQLite stays the only writer.
 *
 * Same rows as SQLite: the decision row (decisionRowParams) and the hash-chained memory event (opportunityEventContent),
 * committed together. The memory chain is serialized with an exclusive table lock, so two writers can never link to
 * the same previous event. Appends are idempotent per dedupe key. A snapshot must already exist (its id) or be
 * supplied pre-captured by the caller: capture reads in-memory market state, never done inside a transaction.
 */
import { sha256, uid } from '../core/util.js';
import { opportunityEventContent, memoryEventFromRow, type MemoryKind } from '../ditas/memory.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresClock, type PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import type { Candidate } from '../workers/types.js';
import { decisionRowParams } from './decisionRecord.js';
import type { DecisionReport } from './engine.js';

export interface PostgresOpportunityInput {
  kind: Exclude<MemoryKind, 'CORRECTION' | 'CHOICE_SHADOW' | 'DIRECTION_FORECAST' | 'FIRST_TOUCH_FORECAST'>;
  instrumentId: string; strategyId?: string; dedupeKey: string; reason: string; candidate?: Candidate; report?: DecisionReport;
  /** An existing snapshot for this instrument, or a pre-captured snapshot JSON to store (content-addressed). */
  snapshotId?: string; snapshot?: string;
}

const EVENT_COLUMNS = 'seq::text AS seq,id,dedupe_key,created_at::text AS created_at,kind,instrument,strategy,decision_id,snapshot_id,parent_event_id,payload,prev_hash,hash';
const eventFrom = (row: Record<string, unknown>) => memoryEventFromRow({ ...row, created_at: Number(row.created_at) });

/** recordOpportunity in the caller's transaction. */
export async function recordPostgresOpportunity(query: PgQuery, input: PostgresOpportunityInput, ts: number) {
  // One writer at a time extends the chain; readers are not blocked.
  await query('LOCK TABLE ditas_events IN EXCLUSIVE MODE');
  const exists = (await query(`SELECT ${EVENT_COLUMNS} FROM ditas_events WHERE dedupe_key=$1`, [input.dedupeKey]))[0];
  if (exists) return eventFrom(exists);
  let snapshotId = input.snapshotId;
  if (snapshotId) {
    const original = (await query('SELECT instrument FROM ditas_snapshots WHERE id=$1', [snapshotId]))[0];
    if (!original || original.instrument !== input.instrumentId) throw new Error('invalid original snapshot reference');
  } else {
    if (typeof input.snapshot !== 'string') throw new Error('MEMORY_SNAPSHOT_REQUIRED');
    const hash = sha256(input.snapshot);
    snapshotId = `snap_${hash}`;
    await query('INSERT INTO ditas_snapshots(id,created_at,instrument,payload,hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING',
      [snapshotId, ts, input.instrumentId, input.snapshot, hash]);
  }
  const prevHash = String((await query('SELECT hash FROM ditas_events ORDER BY seq DESC LIMIT 1'))[0]?.hash ?? 'GENESIS');
  const row = opportunityEventContent(input, { id: uid('evt'), ts, snapshotId, prevHash });
  await query(`INSERT INTO ditas_events(id,dedupe_key,created_at,kind,instrument,strategy,decision_id,snapshot_id,parent_event_id,payload,prev_hash,hash)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [row.id, row.dedupe_key, row.created_at, row.kind, row.instrument, row.strategy,
    row.decision_id, row.snapshot_id, row.parent_event_id, row.payload, row.prev_hash, row.hash]);
  return memoryEventFromRow(row);
}

/** persistDecision in the caller's transaction: the decision row and its DECISION memory event. */
export async function recordPostgresDecision(query: PgQuery, input: { report: DecisionReport; candidate: Candidate;
  consensusId: string | null; snapshotId?: string; snapshot?: string }, ts: number) {
  const { report, candidate } = input;
  await query(`INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [...decisionRowParams(report, candidate, input.consensusId, ts)]);
  return recordPostgresOpportunity(query, { kind: 'DECISION', instrumentId: candidate.instrumentId, strategyId: candidate.strategyId,
    dedupeKey: `decision:${report.id}`, reason: report.reason, candidate, report, snapshotId: input.snapshotId, snapshot: input.snapshot }, ts);
}

export class PostgresDecisionMemory {
  constructor(private readonly session: PostgresRehearsalSession) {}

  async recordDecision(input: Parameters<typeof recordPostgresDecision>[1]) {
    return this.session.transaction(async query => recordPostgresDecision(query, input, await postgresClock(query)));
  }

  async recordOpportunity(input: PostgresOpportunityInput) {
    return this.session.transaction(async query => recordPostgresOpportunity(query, input, await postgresClock(query)));
  }
}
