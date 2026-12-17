import { get } from '../db/db.js';
import { committedConsensusFrom, type ConsensusRow } from '../qci/committedEvidence.js';
import { canonical } from '../core/signing.js';
import { sha256 } from '../core/util.js';
import type { DecisionReport } from './engine.js';
import { verifiedWorkerContextFrom, type SnapshotRow } from '../ditas/memoryEvidence.js';

/** A digest over the exact execution-bound report. This detects missing/corrupted
 * persisted evidence, not an attacker able to rewrite both data and its digest. */
export function decisionEvidenceHash(report: DecisionReport): string {
  const { evidenceHash: _hash, ...payload } = report;
  return sha256(canonical(payload));
}

export type DecisionRow = { candidate_id: string; instrument: string; strategy: string; decision: string; consensus_id: string; report: string };
/** The stored rows the evidence check reads; the incumbent reads them from SQLite, the rehearsal from PostgreSQL. */
export interface DecisionEvidenceReads {
  consensus: (id: string) => ConsensusRow | undefined;
  snapshot: (id: string) => SnapshotRow | undefined;
  decisionSnapshotId: (decisionId: string) => { snapshot_id: string | null } | undefined;
  decision: (id: string) => DecisionRow | undefined;
}
const SQLITE_EVIDENCE_READS: DecisionEvidenceReads = {
  consensus: id => get<ConsensusRow>('SELECT * FROM consensus_records WHERE id=?', id),
  snapshot: id => get<SnapshotRow>('SELECT instrument,payload,hash FROM ditas_snapshots WHERE id=?', id),
  decisionSnapshotId: decisionId => get<{ snapshot_id: string | null }>("SELECT snapshot_id FROM ditas_events WHERE decision_id=? AND kind='DECISION' ORDER BY seq LIMIT 1", decisionId),
  decision: id => get<DecisionRow>('SELECT candidate_id,instrument,strategy,decision,consensus_id,report FROM decisions WHERE id=?', id),
};

/** Verify the persisted report and its exact committed QCI scope at the supplied decision/execution time. */
export function decisionEvidenceDenial(report: DecisionReport, at: number): string | null {
  return decisionEvidenceDenialWith(report, at, SQLITE_EVIDENCE_READS);
}

/** The evidence check over any store's rows, in the incumbent order; any read or parse failure denies. */
export function decisionEvidenceDenialWith(report: DecisionReport, at: number, reads: DecisionEvidenceReads): string | null {
  try {
    let proof: ReturnType<typeof committedConsensusFrom>;
    try { proof = committedConsensusFrom(reads.consensus(report.consensus.id), report.consensus.id, at, report.consensus.commitReceipt); } catch { proof = null; }
    const q = proof?.consensus;
    if (!proof || !q || proof.hash !== report.consensus.evidenceHash || q.candidate_id !== report.candidateId ||
        q.instrument_id !== report.instrumentId || q.strategy_id !== report.strategy.id || q.strategy_version !== report.strategy.version || q.trace_id !== report.traceId ||
        q.state !== report.consensus.state || q.expires_at !== report.consensus.expiresAt ||
        q.weighted_support !== report.consensus.support || q.weighted_opposition !== report.consensus.opposition)
      return 'QCI_COMMITTED_EVIDENCE_UNVERIFIED';
    if (q.context_hash !== report.consensus.contextHash || q.memory_snapshot_id !== report.consensus.memorySnapshotId ||
        ((report.scanCheckpoint || q.context_hash !== undefined) && (!q.context_hash || !q.memory_snapshot_id)) ||
        (q.memory_snapshot_id !== undefined && (!q.context_hash ||
          !(/^[a-f0-9]{64}$/.test(q.context_hash) &&
            verifiedWorkerContextFrom(reads.snapshot(q.memory_snapshot_id), q.memory_snapshot_id, report.instrumentId, q.context_hash) !== null) ||
          reads.decisionSnapshotId(report.id)?.snapshot_id !== q.memory_snapshot_id)))
      return 'QCI_COMMITTED_EVIDENCE_UNVERIFIED';
    if (report.evidenceHash !== decisionEvidenceHash(report)) return 'DECISION_COMMITTED_EVIDENCE_UNVERIFIED';
    const row = reads.decision(report.id);
    if (!row || row.candidate_id !== report.candidateId || row.instrument !== report.instrumentId ||
        row.strategy !== report.strategy.id || row.decision !== report.decision || row.consensus_id !== q.consensus_id ||
        canonical(JSON.parse(row.report)) !== canonical(report)) return 'DECISION_COMMITTED_EVIDENCE_UNVERIFIED';
    return null;
  } catch { return 'DECISION_COMMITTED_EVIDENCE_UNVERIFIED'; }
}
