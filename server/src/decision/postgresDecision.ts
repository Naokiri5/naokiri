/**
 * BrainOS G3: the scan's decision evidence written to PostgreSQL, in the incumbent order (market/scanner.ts):
 *
 *   1. the PROPOSAL memory event and its pre-QCI snapshot (ditas/memory.ts recordOpportunity), captured inside one
 *      PostgreSQL unit with that unit's clock, owner controls and prior-outcome recall (ditas/postgresRecall.ts);
 *   2. the QCI consensus, assembled by the same coordinator and committed to PostgreSQL within its 250 ms budget
 *      (qci/postgresCommittedEvidence.ts), its receipt returned only after an on-time commit;
 *   3. the decision, made by the same pure core as decide() (decision/engine.ts prepareDecision/completeDecision) from
 *      facts read on PostgreSQL (the committed proof, the snapshot, the risk policy and owner controls), the risk gate
 *      run on PostgreSQL (risk/postgresGate.ts), and the decision row and DECISION event written together.
 *
 * Not wired to the runtime: no server path constructs it, and ops/financialWriter.ts still refuses PostgreSQL. The
 * worker context itself (account equity, policy, strategy stats, open-position correlation, scan-ledger checkpoints)
 * is still built from the incumbent store by the scanner; porting those inputs is separate work.
 */
import { bus } from '../core/bus.js';
import { record } from '../core/latency.js';
import { controlAuthorityFrom, type ControlState } from '../core/mode.js';
import { captureMarketView, snapshotFromView, type ProposalTickerObservation } from '../ditas/memory.js';
import { verifiedWorkerContextFrom, type SnapshotRow } from '../ditas/memoryEvidence.js';
import { postgresRecallPriorOutcomes } from '../ditas/postgresRecall.js';
import { config } from '../config.js';
import { buildCandidateContext, paperScanAwaitsSession } from '../market/scanner.js';
import { readSessionRow } from '../ops/postgresDurableSession.js';
import { freezeWorkerContext } from '../market/workerContext.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresClock, type PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { assembleConsensus } from '../qci/coordinator.js';
import { commitPostgresConsensus, postgresCommittedConsensus } from '../qci/postgresCommittedEvidence.js';
import type { ConsensusRecord } from '../qci/schemas.js';
import { SUPPORT_DISCOUNT_KEY, supportDiscountsFrom } from '../qci/supportDiscount.js';
import { evaluateRiskPostgres, type PostgresGateHost } from '../risk/postgresGate.js';
import { postgresCurrentPolicy } from '../risk/postgresPolicy.js';
import { DEFAULT_POLICY } from '../risk/policy.js';
import type { Candidate, WorkerContext } from '../workers/types.js';
import { postgresCorrelatedOpen, postgresScanInputs, postgresSettlementCursor } from './postgresScanInputs.js';
import { completeDecision, decisionReadsNeeded, prepareDecision, type DecisionArgs, type DecisionFacts, type DecisionReport } from './engine.js';
import { recordPostgresDecision, recordPostgresOpportunity } from './postgresDecisionMemory.js';

/** A stored setting's JSON value, or `fallback` when absent. Malformed JSON throws, as the incumbent getSetting does. */
async function readSetting<T>(query: PgQuery, key: string, fallback: T): Promise<T> {
  const row = (await query('SELECT value FROM settings WHERE key=$1', [key]))[0];
  return row ? JSON.parse(String(row.value)) as T : fallback;
}

/** The owner controls on this store, through the incumbent authority (defaults for missing fields). */
export async function postgresControl(query: PgQuery) {
  return controlAuthorityFrom(await readSetting<Partial<ControlState>>(query, 'control', {}));
}

/** Database and process clocks must agree: market data carries process time and the evidence chain compares both. */
export const MAX_EVIDENCE_CLOCK_SKEW_MS = 1_000;
async function assertClocksAgree(query: PgQuery, at: number): Promise<void> {
  if (Math.abs(await postgresClock(query) - at) > MAX_EVIDENCE_CLOCK_SKEW_MS) throw new Error('EVIDENCE_CLOCK_SKEW');
}

/** An opportunity's stored snapshot, or the capture written now: the PROPOSAL or scan-outcome path on PostgreSQL. */
interface CaptureInput {
  kind: 'PROPOSAL' | 'NO_SIGNAL' | 'REJECTED'; instrumentId: string; strategyId?: string; dedupeKey: string; reason: string;
  candidate?: Candidate; context?: WorkerContext; proposalTicker?: ProposalTickerObservation;
}

/**
 * recordOpportunity's capture on PostgreSQL. As on SQLite, an event already stored under the dedupe key is returned
 * without a new capture. Otherwise the live market view is read once, synchronously, at the process clock the market
 * data itself carries (SQLite captures on one Date.now()), before any await, so no later market update can enter the
 * snapshot. The owner controls and (for a proposal) the prior-outcome recall are then read in one consistent PostgreSQL
 * snapshot, the snapshot is assembled from those, and the event and snapshot are written together at that same `asOf`.
 */
async function capturePostgresOpportunity(session: PostgresRehearsalSession, input: CaptureInput): Promise<{ eventId: string; snapshotId: string | null }> {
  const existing = (await session.readSnapshot(query => query('SELECT id,snapshot_id,instrument FROM ditas_events WHERE dedupe_key=$1', [input.dedupeKey])))[0];
  if (existing) {
    if (existing.instrument !== input.instrumentId) throw new Error('invalid original snapshot reference');
    return { eventId: String(existing.id), snapshotId: existing.snapshot_id == null ? null : String(existing.snapshot_id) };
  }
  const asOf = Date.now();
  const view = captureMarketView(input.instrumentId, '1h', asOf, input.context,
    input.kind === 'PROPOSAL' ? { ticker: input.proposalTicker } : undefined);
  const reads = await session.readSnapshot(async query => {
    await assertClocksAgree(query, asOf);
    return { control: (await postgresControl(query)).control,
      recall: view.recallInput ? await postgresRecallPriorOutcomes(query, view.recallInput) : null };
  });
  const snapshot = snapshotFromView(view, { control: reads.control, recall: asked => {
    if (asked !== view.recallInput || !reads.recall) throw new Error('PROPOSAL_RECALL_INPUT_CHANGED');
    return reads.recall;
  } });
  const stored = await session.transaction(async query => {
    await assertClocksAgree(query, asOf);
    return recordPostgresOpportunity(query, { kind: input.kind, instrumentId: input.instrumentId, strategyId: input.strategyId,
      dedupeKey: input.dedupeKey, reason: input.reason, candidate: input.candidate, snapshot }, asOf);
  });
  return { eventId: stored.id, snapshotId: stored.snapshotId ?? null };
}

/** captureProposalContext on PostgreSQL: the PROPOSAL and its snapshot, the context bound to that snapshot. */
export async function recordPostgresProposal(session: PostgresRehearsalSession, input: {
  context: WorkerContext; reason: string; proposalTicker: ProposalTickerObservation;
}): Promise<WorkerContext> {
  const candidate = input.context.candidate;
  const { snapshotId } = await capturePostgresOpportunity(session, { kind: 'PROPOSAL', instrumentId: candidate.instrumentId,
    strategyId: candidate.strategyId, dedupeKey: `proposal:${candidate.id}`, reason: input.reason, candidate,
    context: input.context, proposalTicker: input.proposalTicker });
  if (!snapshotId) throw new Error('WORKER_SNAPSHOT_UNAVAILABLE');
  return freezeWorkerContext({ ...input.context, memorySnapshotId: snapshotId });
}

/** The scanner's NO_SIGNAL and REJECTED records (no worker context) on PostgreSQL, once per dedupe key. */
export function recordPostgresScanOutcome(session: PostgresRehearsalSession, input: {
  kind: 'NO_SIGNAL' | 'REJECTED'; instrumentId: string; strategyId?: string; dedupeKey: string; reason: string;
}) {
  return capturePostgresOpportunity(session, input);
}

/** runConsensus on PostgreSQL: the same coordinator, this store's support discounts, the commit on PostgreSQL. */
export async function runPostgresConsensus(session: PostgresRehearsalSession, ctx: WorkerContext): Promise<ConsensusRecord> {
  const supportDiscounts = await session.readSnapshot(async query => supportDiscountsFrom(await readSetting<unknown>(query, SUPPORT_DISCOUNT_KEY, null)));
  // Worker telemetry (worker_stats) is not ported; it stays in memory rather than reaching the incumbent store.
  const { record: rec, packets } = await assembleConsensus(ctx, { supportDiscounts, flushStats: () => {} });
  rec.commit_receipt = await commitPostgresConsensus(session, rec, packets);
  return rec;
}

/** The facts decide() reads, read on PostgreSQL in one consistent snapshot at `decisionAt`. */
export async function postgresDecisionFacts(query: PgQuery, args: DecisionArgs, decisionAt: number): Promise<DecisionFacts> {
  const needs = decisionReadsNeeded(args, decisionAt);
  const proof = needs.proof ? await postgresCommittedConsensus(query, args.qci.consensus_id, decisionAt, args.qci.commit_receipt) : null;
  let snapshotVerified = false;
  if (needs.snapshot(!!proof)) {
    const id = args.ctx.memorySnapshotId!;
    const row = (await query('SELECT instrument,payload,hash FROM ditas_snapshots WHERE id=$1', [id]))[0] as SnapshotRow | undefined;
    snapshotVerified = verifiedWorkerContextFrom(row, id, args.cand.instrumentId, args.qci.context_hash) !== null;
  }
  return { decisionAt, proof, snapshotVerified, policy: (await postgresCurrentPolicy(query))?.policy ?? DEFAULT_POLICY,
    authority: await postgresControl(query) };
}

/**
 * decide() on PostgreSQL: the same pure decision from this store's facts, the risk gate on this store, and the decision
 * row with its DECISION event committed together. A store fault throws; nothing is written for a decision it could not
 * make (the scanner retries the candidate next cycle, as it does for an incumbent fault).
 */
export async function decidePostgres(session: PostgresRehearsalSession, args: DecisionArgs, riskGate: PostgresGateHost): Promise<DecisionReport> {
  const t0 = performance.now();
  const decisionAt = Date.now();
  // The facts and the risk gate read one snapshot, so the mode the decision is made under is the mode the gate saw.
  const { prepared, risk } = await session.readSnapshot(async query => {
    await assertClocksAgree(query, decisionAt);
    const prepared = prepareDecision(args, await postgresDecisionFacts(query, args, decisionAt));
    return { prepared, risk: prepared.proposal ? await evaluateRiskPostgres(query, prepared.proposal, Date.now(), riskGate) : null };
  });
  const report = completeDecision(args, prepared, risk);
  record('decision.engine', performance.now() - t0);
  // Written at the process clock, as on SQLite (persistDecision), so recall's chronology holds across the evidence.
  await session.transaction(async query => {
    const at = Date.now();
    await assertClocksAgree(query, at);
    if (args.scanCheckpoint && args.source !== 'MANUAL') await assertScanKeyOpen(query, args);
    await recordPostgresDecision(query, { report, candidate: args.cand, consensusId: args.qci.consensus_id, snapshotId: args.ctx.memorySnapshotId }, at);
  });
  bus.publish('decision', { id: report.id, asset: report.asset, decision: report.decision, score: report.opportunity.score, strategy: args.cand.strategyId });
  return report;
}

/**
 * The scan's last word before its decision is written, inside the write transaction:
 *   - one writer per scan key at a time (a transaction-scoped advisory lock on the key), so two scanners, or an old and a
 *     new process, cannot both pass the check below for the same candle;
 *   - no automated decision for this key already stands: a terminal one (anything but a capacity DENY) consumes the key,
 *     and a capacity DENY is only re-evaluated at a strictly newer settlement cursor (ScanLedger.restore's rule);
 *   - while online paper trading, the paper session is still RUNNING (paperScanAwaitsSession), so a session suspended
 *     mid-scan does not consume the candle.
 * A refusal throws; the scan forgets the key, and the next scan restores it from the stored history.
 */
async function assertScanKeyOpen(query: PgQuery, args: DecisionArgs) {
  const checkpoint = args.scanCheckpoint!;
  await query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`mia:scan:${checkpoint.key}`]);
  const automated = `CASE WHEN report IS JSON THEN (report::json->>'source') IS DISTINCT FROM 'MANUAL' ELSE true END`;
  const rows = await query(`SELECT risk_decision, CASE WHEN report IS JSON THEN report::json->'scanCheckpoint'->>'settlementCursor' END AS cursor
    FROM decisions WHERE instrument=$1 AND strategy=$2 AND ${automated}
      AND CASE WHEN report IS JSON THEN report::json->'scanCheckpoint'->>'key' END = $3`,
    [args.cand.instrumentId, args.cand.strategyId, checkpoint.key]);
  for (const r of rows) {
    const cursor = Number(r.cursor);
    if (r.risk_decision !== 'DENY' || !Number.isSafeInteger(cursor) || cursor >= checkpoint.settlementCursor)
      throw new Error('SCAN_KEY_ALREADY_DECIDED');
  }
  const control = (await postgresControl(query)).control;
  const session = await readSessionRow(query, false);
  if (paperScanAwaitsSession(control, config.offline, () => session)) throw new Error('SCAN_SESSION_NOT_RUNNING');
}

/**
 * A candidate's proposal and consensus on PostgreSQL: the worker context built from this store's policy, account and
 * strategy stats (decision/postgresScanInputs.ts), its PROPOSAL snapshot, and the consensus committed here.
 */
export async function proposePostgresCandidate(session: PostgresRehearsalSession, input: { candidate: Candidate; reason: string }) {
  const { context: built, proposalTicker } = buildCandidateContext(input.candidate, await postgresScanInputs(session, input.candidate));
  const context = await recordPostgresProposal(session, { context: built, reason: input.reason, proposalTicker });
  return { context, consensus: await runPostgresConsensus(session, context) };
}

/** The caller's scan ledger turns this store's settlement cursor into the decision's checkpoint (ScanLedger.checkpoint). */
export type ScanCheckpointFor = (settlementCursor: number) => NonNullable<DecisionArgs['scanCheckpoint']>;

/**
 * The decision after QCI on PostgreSQL, as the scanner makes it: the correlated open positions and the settlement
 * cursor read on this store just before the decision (one snapshot), then decidePostgres. On-demand (MANUAL) analysis
 * takes neither, as analyzeInstrument does.
 */
export async function decidePostgresCandidate(session: PostgresRehearsalSession, input: {
  context: WorkerContext; consensus: ConsensusRecord; source?: DecisionReport['source'];
  scanCheckpoint?: ScanCheckpointFor; riskGate: PostgresGateHost;
}): Promise<DecisionReport> {
  const { context, consensus } = input;
  const manual = input.source === 'MANUAL';
  const { correlatedOpen, cursor } = manual ? { correlatedOpen: 0, cursor: null } : await session.readSnapshot(async query => ({
    correlatedOpen: await postgresCorrelatedOpen(query, context.candidate.instrumentId),
    cursor: input.scanCheckpoint ? await postgresSettlementCursor(query) : null }));
  const scanCheckpoint = input.scanCheckpoint && cursor !== null ? input.scanCheckpoint(cursor) : undefined;
  return decidePostgres(session, { cand: context.candidate, ctx: context, qci: consensus, stratStats: context.strategyStats,
    correlatedOpen, source: input.source, scanCheckpoint }, input.riskGate);
}

/** One candidate through the scan's whole evidence path on PostgreSQL. */
export async function evaluatePostgresCandidate(session: PostgresRehearsalSession, input: {
  candidate: Candidate; reason: string; source?: DecisionReport['source']; scanCheckpoint?: ScanCheckpointFor; riskGate: PostgresGateHost;
}): Promise<{ report: DecisionReport; consensus: ConsensusRecord; context: WorkerContext }> {
  const { context, consensus } = await proposePostgresCandidate(session, input);
  const report = await decidePostgresCandidate(session, { context, consensus, source: input.source, scanCheckpoint: input.scanCheckpoint, riskGate: input.riskGate });
  return { report, consensus, context };
}
