/**
 * BrainOS G3: prior-outcome recall (ditas/recall.ts) answered from PostgreSQL. The same core (recallSteps) runs; this
 * file only answers its reads, so the exclusions, byte budgets and episode order match SQLite. Integer columns are read
 * as text and checked, byte sizes with octet_length (SQLite: length(CAST(x AS BLOB))). Within one close time the
 * candidates are ordered by position id; recall drops a close-time group that crosses its window, and re-sorts the
 * rest by (closed_at, position_id), so SQLite's rowid tie-break never changes the result.
 */
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresInteger } from '../ops/postgresRehearsalSession.js';
import { recallSteps, type PriorOutcomeRecall, type RecallInput, type RecallRead } from './recall.js';

const int = (v: unknown) => postgresInteger(String(v));
const optionalInt = (v: unknown) => (v === null || v === undefined ? null : int(v));
const first = async (query: PgQuery, sql: string, params: unknown[]) => (await query(sql, params))[0];

async function postgresRecallRead(query: PgQuery, r: RecallRead): Promise<unknown> {
  switch (r.read) {
    case 'candidates': {
      const rows = await query(`SELECT position_id,decision_id,strategy,strategy_version,instrument,decision_event_id,
          opened_at::text AS opened_at,closed_at::text AS closed_at,linked_at::text AS linked_at,settlement,net_pnl,net_r,hash,
          octet_length(payload)::text AS bytes
        FROM ditas_trade_outcomes WHERE strategy=$1 AND closed_at<=$2 ORDER BY closed_at DESC, position_id DESC LIMIT $3`,
        [r.strategy, r.cutoffMs, r.limit]);
      return rows.map(row => ({ ...row, opened_at: int(row.opened_at), closed_at: int(row.closed_at), linked_at: optionalInt(row.linked_at),
        net_pnl: row.net_pnl === null ? null : Number(row.net_pnl), net_r: row.net_r === null ? null : Number(row.net_r), bytes: int(row.bytes) }));
    }
    case 'outcomePayload': return (await first(query, 'SELECT payload FROM ditas_trade_outcomes WHERE position_id=$1', [r.positionId]))?.payload;
    case 'event': {
      const row = await first(query, `SELECT seq::text AS seq,id,dedupe_key,created_at::text AS created_at,kind,instrument,strategy,decision_id,
        snapshot_id,parent_event_id,prev_hash,hash,octet_length(payload)::text AS bytes FROM ditas_events WHERE id=$1`, [r.id]);
      return row && { ...row, seq: int(row.seq), created_at: int(row.created_at), bytes: int(row.bytes) };
    }
    case 'eventPayload': return (await first(query, 'SELECT payload FROM ditas_events WHERE id=$1', [r.id]))?.payload;
    case 'predecessorHash': return (await first(query, 'SELECT hash FROM ditas_events WHERE seq=$1', [r.seq]))?.hash;
    case 'decisionMeta': {
      const row = await first(query, `SELECT candidate_id,instrument,strategy,created_at::text AS created_at,octet_length(report)::text AS bytes
        FROM decisions WHERE id=$1`, [r.id]);
      return row && { ...row, created_at: int(row.created_at), bytes: int(row.bytes) };
    }
    case 'report': return (await first(query, 'SELECT report FROM decisions WHERE id=$1', [r.id]))?.report;
    case 'position': {
      const row = await first(query, `SELECT account,status,instrument,strategy,direction,decision_id,opened_at::text AS opened_at,
        closed_at::text AS closed_at FROM positions WHERE id=$1`, [r.id]);
      return row && { ...row, opened_at: int(row.opened_at), closed_at: optionalInt(row.closed_at) };
    }
    case 'snapshotMeta': {
      const row = await first(query, 'SELECT created_at::text AS created_at,octet_length(payload)::text AS bytes FROM ditas_snapshots WHERE id=$1', [r.id]);
      return row && { created_at: int(row.created_at), bytes: int(row.bytes) };
    }
    case 'snapshotRow': return first(query, 'SELECT instrument,payload,hash FROM ditas_snapshots WHERE id=$1', [r.id]);
  }
}

/** recallPriorOutcomes on PostgreSQL in the caller's unit; callers read it in one REPEATABLE READ snapshot (session.readSnapshot). */
export async function postgresRecallPriorOutcomes(query: PgQuery, input: RecallInput): Promise<PriorOutcomeRecall> {
  const steps = recallSteps(input);
  let next = steps.next();
  while (!next.done) next = steps.next(await postgresRecallRead(query, next.value));
  return next.value;
}
