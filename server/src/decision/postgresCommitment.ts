/**
 * PostgreSQL rehearsal of the entry decision-evidence check (BrainOS G2): the same decisionEvidenceDenialWith logic over
 * rows read from PostgreSQL. The rows it can need are known from the report, so they are read up front and replayed;
 * a request for any other row denies. Not wired into the runtime.
 */
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresInteger } from '../ops/postgresRehearsalSession.js';
import type { ConsensusRow } from '../qci/committedEvidence.js';
import type { SnapshotRow } from '../ditas/memoryEvidence.js';
import { decisionEvidenceDenialWith, type DecisionRow } from './commitment.js';
import type { DecisionReport } from './engine.js';

const only = <T>(expected: unknown, value: T) => (id: string): T => {
  if (id !== expected) throw new Error('DECISION_EVIDENCE_READ_NOT_PREPARED');
  return value;
};

export async function postgresDecisionEvidenceDenial(query: PgQuery, report: DecisionReport, at: number): Promise<string | null> {
  try {
    const consensusId = report.consensus?.id, snapshotId = report.consensus?.memorySnapshotId;
    const [consensus] = await query(`SELECT id, candidate_id, instrument, state, created_at::text AS created_at, expires_at::text AS expires_at, record
      FROM consensus_records WHERE id=$1`, [String(consensusId)]);
    const [snapshot] = typeof snapshotId === 'string' ? await query('SELECT instrument, payload, hash FROM ditas_snapshots WHERE id=$1', [snapshotId]) : [];
    const [event] = await query("SELECT snapshot_id FROM ditas_events WHERE decision_id=$1 AND kind='DECISION' ORDER BY seq LIMIT 1", [report.id]);
    const [decision] = await query('SELECT candidate_id, instrument, strategy, decision, consensus_id, report FROM decisions WHERE id=$1', [report.id]);
    const consensusRow = consensus && { ...consensus, created_at: postgresInteger(consensus.created_at), expires_at: postgresInteger(consensus.expires_at) } as ConsensusRow;
    return decisionEvidenceDenialWith(report, at, {
      consensus: only(consensusId, consensusRow),
      snapshot: only(snapshotId, snapshot as SnapshotRow | undefined),
      decisionSnapshotId: only(report.id, event && { snapshot_id: event.snapshot_id == null ? null : String(event.snapshot_id) }),
      decision: only(report.id, decision as DecisionRow | undefined),
    });
  } catch { return 'DECISION_COMMITTED_EVIDENCE_UNVERIFIED'; }
}
