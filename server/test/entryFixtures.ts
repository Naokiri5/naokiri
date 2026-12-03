// Direct OMS unit tests use synthetic reports, not worker dispatch. Commit their
// deliberately supplied evidence through the same durable contract as real QCI.
// Tests of the evidence boundary itself call the real OMS without this fixture.
import { decisionEvidenceHash } from '../src/decision/commitment.js';
import type { DecisionReport } from '../src/decision/engine.js';
import type { ConsensusRecord, EvidencePacket } from '../src/qci/schemas.js';
import { commitConsensus, committedConsensus } from '../src/qci/committedEvidence.js';
import { get, P, J, run } from '../src/db/db.js';
import { submitEntry as actualSubmitEntry, queueForApproval as actualQueueForApproval } from '../src/exec/oms.js';
import { evaluateRisk } from '../src/risk/gate.js';

export function seedFixtureEntryEvidence(report: DecisionReport) {
  if (report.consensus.evidenceHash) return report;
  const originalId = report.consensus.id;
  const consensusId = originalId === 'q' ? 'qci_fixture_' + report.id : originalId;
  const old = get<{ record: string }>('SELECT record FROM consensus_records WHERE id=?', consensusId);
  const packets = old ? P<{ packets?: EvidencePacket[] }>(old.record)?.packets ?? [] : [];
  const expiresAt = Date.parse(report.consensus.expiresAt);
  const createdAt = Math.min(Number.isFinite(Date.parse(report.createdAt)) ? Date.parse(report.createdAt) : Date.now(), expiresAt - 1);
  if (!report.createdAt) report.createdAt = new Date(createdAt).toISOString();
  // Negative expiry/invalid-clock tests exercise the real rejection instead of
  // trying to mint an unusable fixture.
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return report;
  const summary: ConsensusRecord = {
    schema_version: '1.0', consensus_id: consensusId, candidate_id: report.candidateId, event_id: 'synthetic-fixture',
    instrument_id: report.instrumentId, strategy_id: report.strategy.id, strategy_version: report.strategy.version, trace_id: report.traceId,
    state: 'STRONG_CONSENSUS', reason_codes: ['SYNTHETIC TEST FIXTURE'],
    created_at: new Date(Math.max(createdAt, expiresAt - 300_000)).toISOString(), expires_at: report.consensus.expiresAt,
    analysis_ms: 0, method: { id: 'domain-capped-weighted-v3', support_threshold: 0.5, max_opposition: 0.25,
      min_response_ratio: 0.6, calibration: 'NOT_CALIBRATED' },
    workers: { eligible: 0, responding: 0, abstaining: 0, failed: 0, quarantined: 0, rejected_packets: 0 },
    domains: [], dependency_groups: 0, weighted_support: report.consensus.support, weighted_opposition: report.consensus.opposition,
    vetoes: [], challenge: [], missing_inputs: [], coordinator_version: 'synthetic-fixture',
  };
  if (old) run('DELETE FROM consensus_records WHERE id=?', consensusId);
  const commitReceipt = commitConsensus(summary, packets);
  const proof = committedConsensus(consensusId, Date.now(), commitReceipt);
  if (!proof) throw new Error('synthetic consensus fixture did not commit');
  report.consensus = { ...report.consensus, id: consensusId, evidenceHash: proof.hash, commitReceipt };
  report.evidenceHash = decisionEvidenceHash(report);
  const existing = get('SELECT id FROM decisions WHERE id=?', report.id);
  if (existing) run('UPDATE decisions SET consensus_id=?,report=? WHERE id=?', consensusId, J(report), report.id);
  else run('INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    report.id, report.candidateId, report.instrumentId, report.market, report.direction ?? 'LONG', report.strategy.id, report.decision,
    report.opportunity?.score ?? null, report.risk?.decision ?? null, consensusId, Date.parse(report.createdAt), J(report));
  return report;
}

/** Explicit fixture adapters, never imported by runtime. */
export function submitFixtureEntry(...args: Parameters<typeof actualSubmitEntry>) {
  seedFixtureEntryEvidence(args[0]);
  return actualSubmitEntry(...args);
}
export function queueFixtureApproval(...args: Parameters<typeof actualQueueForApproval>) {
  seedFixtureApprovalEvidence(args[0]);
  return actualQueueForApproval(...args);
}

export function seedFixtureApprovalEvidence(report: DecisionReport) {
  if (!report.consensus.evidenceHash && !report.risk) {
    report.risk = evaluateRisk({ instrumentId: report.instrumentId, strategyId: report.strategy.id,
      strategyVersion: report.strategy.version, side: 'buy', entryPrice: report.entryRef,
      stopPrice: report.stopLoss, idempotencyKey: `entry-${report.candidateId}`, traceId: report.traceId });
  }
  if (!report.consensus.evidenceHash && report.risk?.sizing) {
    const { qty, notional, plannedMaxLoss } = report.risk.sizing;
    report.positionSize = { qty, notional, plannedMaxLoss };
  }
  return seedFixtureEntryEvidence(report);
}
