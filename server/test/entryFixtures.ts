// Direct OMS unit tests use synthetic reports, not worker dispatch. Commit their
// deliberately supplied evidence through the same durable contract as real QCI.
// Tests of the evidence boundary itself call the real OMS without this fixture.
import { decisionEvidenceHash } from '../src/decision/commitment.js';
import type { DecisionReport } from '../src/decision/engine.js';
import type { ConsensusRecord, EvidencePacket } from '../src/qci/schemas.js';
import { commitConsensus, committedConsensus } from '../src/qci/committedEvidence.js';
import { all, get, P, J, run } from '../src/db/db.js';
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
  const commitReceipt = commitFixtureConsensus(summary, packets);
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

const FIXTURE_COMMIT_ATTEMPTS = 3;

/**
 * The real commit refuses evidence whose synchronous SQLite commit exceeds its 250 ms budget, and that
 * budget stays untouched. A file-backed test database on a slow CI disk can exceed it on the first fsync.
 * The fixture is only supplying setup evidence, so it removes the unusable row and retries, but only for
 * the budget error. Every other failure still fails the test. Tests of the budget itself do not use this fixture.
 */
export function commitFixtureConsensus(summary: ConsensusRecord, packets: EvidencePacket[]) {
  for (let attempt = 1; ; attempt++) {
    try {
      return commitConsensus(summary, packets);
    } catch (error) {
      const overBudget = error instanceof Error && error.cause instanceof Error && error.cause.message === 'QCI_COMMIT_BUDGET_EXCEEDED';
      if (!overBudget || attempt >= FIXTURE_COMMIT_ATTEMPTS) throw error;
      run('DELETE FROM consensus_records WHERE id=?', summary.consensus_id);
    }
  }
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

type RowQuery = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
/**
 * Copy a report's stored decision evidence (consensus record, memory snapshot, decision event and decision row) from
 * SQLite into a PostgreSQL rehearsal schema, for reports created after the snapshot was imported. Both stores then hold
 * the same evidence, as they would after a real import. Existing rows with the same id are replaced.
 */
// Copies rows PostgreSQL lacks; rows a test already changed in PostgreSQL are left as they are.
export async function mirrorEntryEvidence(query: RowQuery, report: DecisionReport) {
  const copy = async (table: string, rows: Record<string, unknown>[]) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await query(`INSERT INTO ${table}(${cols.join(',')}) VALUES(${cols.map((_, i) => `$${i + 1}`).join(',')})
        ON CONFLICT (id) DO NOTHING`, cols.map(c => row[c]));
    }
  };
  await copy('consensus_records', all('SELECT * FROM consensus_records WHERE id=?', report.consensus.id));
  const snapshotId = report.consensus.memorySnapshotId;
  if (snapshotId) await copy('ditas_snapshots', all('SELECT * FROM ditas_snapshots WHERE id=?', snapshotId));
  await copy('ditas_events', all(`SELECT * FROM ditas_events WHERE decision_id=? AND kind='DECISION'`, report.id));
  await copy('decisions', all('SELECT * FROM decisions WHERE id=?', report.id));
}
