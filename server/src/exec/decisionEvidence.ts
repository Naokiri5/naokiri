import { canonical } from '../core/signing.js';
import { get } from '../db/db.js';
import { decisionEvidenceHash } from '../decision/commitment.js';
import type { DecisionReport } from '../decision/engine.js';
import { committedConsensus } from '../qci/committedEvidence.js';

/** A new exposure must originate in the durable canonical decision, even on owner approval.
 * Call under the existing OMS transaction. This is never a gate for cancellations or exits. */
export function entryDecisionEvidenceDenial(report: DecisionReport, at: number): string | null {
  try {
    const proof = committedConsensus(report.consensus.id, at);
    const q = proof?.consensus;
    if (!q || proof.hash !== report.consensus.evidenceHash || q.candidate_id !== report.candidateId ||
        q.instrument_id !== report.instrumentId || q.strategy_id !== report.strategy.id || q.strategy_version !== report.strategy.version || q.trace_id !== report.traceId ||
        q.state !== report.consensus.state || q.expires_at !== report.consensus.expiresAt ||
        q.weighted_support !== report.consensus.support || q.weighted_opposition !== report.consensus.opposition)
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
