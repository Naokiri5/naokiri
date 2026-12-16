import { get } from '../db/db.js';
import { committedConsensus } from '../qci/committedEvidence.js';
import { canonical } from '../core/signing.js';
import { sha256 } from '../core/util.js';
import type { DecisionReport } from './engine.js';
import { verifyWorkerContextSnapshot } from '../ditas/memory.js';

/** A digest over the exact execution-bound report. This detects missing/corrupted
 * persisted evidence, not an attacker able to rewrite both data and its digest. */
export function decisionEvidenceHash(report: DecisionReport): string {
  const { evidenceHash: _hash, ...payload } = report;
  return sha256(canonical(payload));
}

/** Verify the persisted report and its exact committed QCI scope at the supplied decision/execution time. */
export function decisionEvidenceDenial(report: DecisionReport, at: number): string | null {
  try {
    const proof = committedConsensus(report.consensus.id, at, report.consensus.commitReceipt);
    const q = proof?.consensus;
    if (!q || proof.hash !== report.consensus.evidenceHash || q.candidate_id !== report.candidateId ||
        q.instrument_id !== report.instrumentId || q.strategy_id !== report.strategy.id || q.strategy_version !== report.strategy.version || q.trace_id !== report.traceId ||
        q.state !== report.consensus.state || q.expires_at !== report.consensus.expiresAt ||
        q.weighted_support !== report.consensus.support || q.weighted_opposition !== report.consensus.opposition)
      return 'QCI_COMMITTED_EVIDENCE_UNVERIFIED';
    if (q.context_hash !== report.consensus.contextHash || q.memory_snapshot_id !== report.consensus.memorySnapshotId ||
        ((report.scanCheckpoint || q.context_hash !== undefined) && (!q.context_hash || !q.memory_snapshot_id)) ||
        (q.memory_snapshot_id !== undefined && (!q.context_hash ||
          !verifyWorkerContextSnapshot(q.memory_snapshot_id, report.instrumentId, q.context_hash) ||
          get<{ snapshot_id: string | null }>("SELECT snapshot_id FROM ditas_events WHERE decision_id=? AND kind='DECISION' ORDER BY seq LIMIT 1", report.id)?.snapshot_id !== q.memory_snapshot_id)))
      return 'QCI_COMMITTED_EVIDENCE_UNVERIFIED';
    if (report.evidenceHash !== decisionEvidenceHash(report)) return 'DECISION_COMMITTED_EVIDENCE_UNVERIFIED';
    const row = get<{ candidate_id: string; instrument: string; strategy: string; decision: string; consensus_id: string; report: string }>(
      'SELECT candidate_id,instrument,strategy,decision,consensus_id,report FROM decisions WHERE id=?', report.id);
    if (!row || row.candidate_id !== report.candidateId || row.instrument !== report.instrumentId ||
        row.strategy !== report.strategy.id || row.decision !== report.decision || row.consensus_id !== q.consensus_id ||
        canonical(JSON.parse(row.report)) !== canonical(report)) return 'DECISION_COMMITTED_EVIDENCE_UNVERIFIED';
    return null;
  } catch { return 'DECISION_COMMITTED_EVIDENCE_UNVERIFIED'; }
}
