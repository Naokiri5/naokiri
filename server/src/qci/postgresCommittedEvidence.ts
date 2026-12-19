/**
 * PostgreSQL rehearsal port of the QCI evidence commit (qci/committedEvidence.ts commitConsensus), BrainOS G3: the scan
 * lane's consensus record, the last piece of decision evidence the PostgreSQL entry lane needs on its own store (the
 * decision row and its memory event are decision/postgresDecisionMemory.ts). Not wired to the runtime: SQLite stays the
 * only writer.
 *
 * Same protocol as SQLite: a fresh receipt whose digest alone is stored, the same row bytes (consensusCommitRow), its
 * own transaction, and the same 250 ms budget. A commit that fails or finishes late never returns the receipt, so the
 * row can never authorize an entry even if it reached disk. Reads verify with the shared committedConsensusFrom.
 */
import { record } from '../core/latency.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresInteger, type PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { committedConsensusFrom, consensusCommitRow, newCommitReceipt, QCI_COMMIT_BUDGET_MS, type ConsensusRow } from './committedEvidence.js';
import type { ConsensusRecord, EvidencePacket } from './schemas.js';

/** commitConsensus on PostgreSQL: returns the single-use receipt only after an on-time, durable commit. */
export async function commitPostgresConsensus(session: PostgresRehearsalSession, consensus: ConsensusRecord, packets: EvidencePacket[]): Promise<string> {
  const start = performance.now();
  const receipt = newCommitReceipt();
  const row = consensusCommitRow(consensus, packets, receipt);
  try {
    await session.transaction(async query => {
      // A blocked or slow statement cannot outlive the budget; the transaction then rolls back.
      await query(`SET LOCAL statement_timeout = ${QCI_COMMIT_BUDGET_MS}`);
      await query('INSERT INTO consensus_records(id,candidate_id,instrument,state,created_at,expires_at,record) VALUES($1,$2,$3,$4,$5,$6,$7)', [...row]);
    });
    if (performance.now() - start > QCI_COMMIT_BUDGET_MS) throw new Error('QCI_COMMIT_BUDGET_EXCEEDED');
    return receipt;
  } catch (error) {
    record('qci.persist.failed', performance.now() - start);
    throw new Error('QCI_EVIDENCE_NOT_DURABLY_COMMITTED', { cause: error });
  } finally {
    record('qci.persist', performance.now() - start);
  }
}

/** One consensus_records row with its BIGINT times read exactly, in the shape the shared verifier expects. */
export async function readPostgresConsensusRow(query: PgQuery, id: string): Promise<ConsensusRow | undefined> {
  const [row] = await query(`SELECT id, candidate_id, instrument, state, created_at::text AS created_at, expires_at::text AS expires_at, record
    FROM consensus_records WHERE id=$1`, [id]);
  return row && { ...row, created_at: postgresInteger(row.created_at), expires_at: postgresInteger(row.expires_at) } as ConsensusRow;
}

/** committedConsensus on PostgreSQL: the same fail-closed verification over this store's row. */
export async function postgresCommittedConsensus(query: PgQuery, id: string, at: number, receipt?: string) {
  try { return committedConsensusFrom(await readPostgresConsensusRow(query, id), id, at, receipt); } catch { return null; }
}
