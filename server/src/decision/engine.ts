import { decisionRowParams } from './decisionRecord.js';
import type { Candidate, WorkerContext } from '../workers/types.js';
import type { ConsensusRecord } from '../qci/schemas.js';
import { isExpired } from '../qci/coordinator.js';
import { committedConsensus } from '../qci/committedEvidence.js';
import { canonical } from '../core/signing.js';
import { decisionEvidenceHash } from './commitment.js';
import { scoreOpportunity, type OpportunityScore } from './scoring.js';
import { evaluateRisk, type RiskDecision, type RiskProposal } from '../risk/gate.js';
import { currentPolicy, DEFAULT_POLICY, type RiskPolicy } from '../risk/policy.js';
import { controlAuthority } from '../core/mode.js';
import { recordOpportunity, verifyWorkerContextSnapshot } from '../ditas/memory.js';
import { workerContextHash } from '../market/workerContext.js';
import { run, J, tx } from '../db/db.js';
import { uid, iso } from '../core/util.js';
import { record } from '../core/latency.js';
import { bus } from '../core/bus.js';
import { readIndicators } from '../workers/indicators.js';
import { strategyKnowledge, type KnowledgeRef } from '../knowledge/integration.js';
import { routeThinking, type ThinkRoutingResult } from './think-router.js';
import type { ScanDecisionCheckpoint } from '../market/scanLedger.js';

/** Part 8 central decision engine — the only component that can produce a trade decision. */
export type DecisionState = 'APPROVED_FOR_MONITORING' | 'WAIT_FOR_CONFIRMATION' | 'PAPER_TRADE' | 'APPROVED_FOR_USER_CONFIRMATION' | 'APPROVED_FOR_BOUNDED_EXECUTION' | 'REJECTED' | 'INSUFFICIENT_DATA';
export interface PipelineStep { step: number; name: string; result: 'PASS' | 'FAIL' | 'WARN' | 'SKIP'; detail: string }
export interface DecisionReport {
  id: string; createdAt: string; candidateId: string; traceId: string;
  asset: string; instrumentId: string; market: string; venue: string; direction: 'LONG' | 'NO_POSITION';
  strategy: { id: string; version: string }; regime: string;
  reason: string; supportingEvidence: string[]; opposingEvidence: string[];
  entryCondition: string; invalidation: string; entryRef: number; stopLoss: number; takeProfit: { price: number; fraction: number; r: number }[];
  positionSize: { qty: number; notional: number; plannedMaxLoss: number } | null;
  expectedCosts: { feesUsd: number | null; spreadBps: number | null; slippageBps: number | null; costR: number | null; funding: 'N/A (spot)' };
  riskAssessment: string[]; missingInformation: string[]; dataFreshness: { quoteAgeMs: number | null; candleAgeMs: number | null; bookAgeMs: number | null; status: string };
  opportunity: OpportunityScore; consensus: { id: string; state: string; support: number; opposition: number; expiresAt: string; evidenceHash?: string; commitReceipt?: string; contextHash?: string; memorySnapshotId?: string };
  risk: RiskDecision | null; decision: DecisionState; finalDecision: 'ENTER' | 'WAIT' | 'REJECT' | 'MONITOR';
  steps: PipelineStep[]; indicators: ReturnType<typeof readIndicators>;
  /** Explanatory knowledge references (Academy). Never read by the risk gate or OMS. */
  knowledge?: { refs: KnowledgeRef[]; authority: string };
  thinking?: ThinkRoutingResult;
  disclaimer: string;
  source?: 'MANUAL';
  /** Digest of the complete committed report (legacy reports lack this). */
  evidenceHash?: string;
  /** Automated scanner checkpoint for restart bookkeeping, not execution authorization. */
  scanCheckpoint?: ScanDecisionCheckpoint;
}

/** One scan decision's inputs, as the scanner hands them over. */
export interface DecisionArgs {
  cand: Candidate; ctx: WorkerContext; qci: ConsensusRecord; stratStats: { trades: number; expectancyR: number } | null;
  correlatedOpen: number; source?: DecisionReport['source']; scanCheckpoint?: ScanDecisionCheckpoint;
}

/**
 * Everything the decision reads from its store, read once at `decisionAt`. Shared by the SQLite engine (decide) and the
 * PostgreSQL port (decision/postgresDecision.ts), so both stores reach the same decision from the same facts.
 */
export interface DecisionFacts {
  decisionAt: number;
  /** The committed consensus proof, read only for an unexpired STRONG_CONSENSUS; otherwise null. */
  proof: { consensus: ConsensusRecord; hash: string } | null;
  /** The pre-QCI worker-context snapshot verifies against the record's context hash (read only when it can matter). */
  snapshotVerified: boolean;
  policy: RiskPolicy;
  authority: { control: { mode: string }; unavailableMode: boolean };
}

/** Which reads a decision needs at `decisionAt`: the proof only for an unexpired strong consensus, the snapshot only with a proof. */
export function decisionReadsNeeded(a: Pick<DecisionArgs, 'qci' | 'ctx'>, decisionAt: number) {
  const proof = a.qci.state === 'STRONG_CONSENSUS' && !isExpired(a.qci, decisionAt);
  return { proof, snapshot: (hasProof: boolean) => hasProof && a.qci.context_hash !== undefined &&
    a.qci.context_hash === workerContextHash(a.ctx) && a.ctx.memorySnapshotId !== undefined };
}

export function decide(cand: Candidate, ctx: WorkerContext, qci: ConsensusRecord, stratStats: { trades: number; expectancyR: number } | null, correlatedOpen: number, source?: DecisionReport['source'], scanCheckpoint?: ScanDecisionCheckpoint): DecisionReport {
  const t0 = performance.now();
  const args: DecisionArgs = { cand, ctx, qci, stratStats, correlatedOpen, source, scanCheckpoint };
  const decisionAt = Date.now();
  const needs = decisionReadsNeeded(args, decisionAt);
  const proof = needs.proof ? committedConsensus(qci.consensus_id, decisionAt, qci.commit_receipt) : null;
  const facts: DecisionFacts = { decisionAt, proof,
    snapshotVerified: needs.snapshot(!!proof) && verifyWorkerContextSnapshot(ctx.memorySnapshotId!, cand.instrumentId, qci.context_hash!),
    policy: currentPolicy()?.policy ?? DEFAULT_POLICY, authority: controlAuthority() };
  const prepared = prepareDecision(args, facts);
  const risk = prepared.proposal ? evaluateRisk(prepared.proposal) : null;
  const report = completeDecision(args, prepared, risk);
  record('decision.engine', performance.now() - t0);
  persistDecision(report, cand, ctx, qci.consensus_id);
  bus.publish('decision', { id: report.id, asset: report.asset, decision: report.decision, score: report.opportunity.score, strategy: cand.strategyId });
  return report;
}

/** The decision up to the risk gate, from the facts alone. Pure: no store reads, no writes. */
export function prepareDecision(args: DecisionArgs, facts: DecisionFacts) {
  const { cand, ctx, qci, stratStats, correlatedOpen, scanCheckpoint } = args;
  const steps: PipelineStep[] = []; let n = 0;
  const step = (name: string, result: PipelineStep['result'], detail: string) => steps.push({ step: ++n, name, result, detail });
  const q = ctx.quality; const s = cand.signal;
  step('Market data freshness', q.status === 'FAIL' ? 'FAIL' : q.status === 'WARN' ? 'WARN' : 'PASS', q.issues.join('; ') || `quote ${(q.quoteAgeMs ?? 0) / 1000}s old`);
  step('Instrument availability', ctx.ticker ? 'PASS' : 'FAIL', ctx.ticker ? 'listed & trading on Binance spot' : 'no ticker');
  step('Asset eligibility / safety', ctx.safety.eligibleForAutomation ? (ctx.safety.status === 'CAUTION' ? 'WARN' : 'PASS') : 'FAIL', `${ctx.safety.status}${ctx.safety.reasons.length ? ': ' + ctx.safety.reasons.join('; ') : ''}`);
  step('Liquidity & volume', ctx.impact && ctx.impact.filledFully ? 'PASS' : 'FAIL', ctx.impact ? `spread ${ctx.impact.spreadBps.toFixed(1)}bps, depth±1% $${Math.round(ctx.impact.depth1pct).toLocaleString()}` : 'no book');
  const dom = (d: string) => qci.domains.find((x) => x.domain === d);
  for (const [name, d] of [['Technical conditions', 'trend'], ['Order flow', 'flow'], ['Whale / large-print activity', 'flow'], ['News & source credibility', 'news']] as const) {
    const x = dom(d); step(name, x?.score == null ? 'SKIP' : x.score > 0 ? 'PASS' : 'WARN', x?.score == null ? 'no non-abstaining evidence' : `domain score ${x.score.toFixed(2)} (${x.support}↑ ${x.oppose}↓ ${x.abstain}○)`);
  }
  const expired = isExpired(qci, facts.decisionAt);
  const { commit_receipt, ...summary } = qci;
  const proof = qci.state === 'STRONG_CONSENSUS' && !expired ? facts.proof : null;
  // New context-bound verdicts cannot authorize exposure without the actual
  // committed pre-QCI observation. Older checkpoint-free reports remain readable.
  const contextVerified = !!proof && (qci.context_hash !== undefined
    ? qci.context_hash === workerContextHash(ctx) && ctx.memorySnapshotId !== undefined && facts.snapshotVerified
    : ctx.memorySnapshotId === undefined && scanCheckpoint === undefined);
  const evidenceValid = contextVerified && !!proof && canonical(proof.consensus) === canonical(summary) &&
    qci.candidate_id === cand.id && qci.instrument_id === cand.instrumentId && qci.event_id === cand.eventId &&
    qci.strategy_id === cand.strategyId && qci.strategy_version === cand.strategyVersion && qci.trace_id === cand.traceId &&
    qci.memory_snapshot_id === ctx.memorySnapshotId && canonical(ctx.candidate) === canonical(cand);
  step('QCI consensus record', evidenceValid ? 'PASS' : qci.state === 'VETOED' ? 'FAIL' : 'WARN', `${expired ? 'EXPIRED' : qci.state === 'STRONG_CONSENSUS' && !evidenceValid ? 'UNVERIFIED_COMMITTED_EVIDENCE' : qci.state}: ${qci.reason_codes.slice(0, 3).join('; ')}`);
  step('Strategy performance & regime suitability', stratStats && stratStats.trades >= 20 ? (stratStats.expectancyR > 0 ? 'PASS' : 'FAIL') : 'WARN', stratStats ? `OOS ${stratStats.trades} trades, ${stratStats.expectancyR.toFixed(3)}R expectancy; regime ${cand.regime}` : `no out-of-sample record; regime ${cand.regime}`);
  const opp = scoreOpportunity(qci, stratStats, correlatedOpen);
  const pol = facts.policy;

  let decision: DecisionState | null = null; let proposal: RiskProposal | null = null;
  const authority = facts.authority, mode = authority.control.mode;
  if (authority.unavailableMode) decision = 'REJECTED';
  else if (q.status === 'FAIL' || !ctx.ticker) decision = 'INSUFFICIENT_DATA';
  else if (!ctx.safety.eligibleForAutomation || qci.state === 'VETOED') decision = 'REJECTED';
  else if (expired) decision = 'WAIT_FOR_CONFIRMATION';
  else if (qci.state !== 'STRONG_CONSENSUS' || !evidenceValid) decision = 'WAIT_FOR_CONFIRMATION';
  else if (opp.score < pol.minOpportunityScore) decision = 'APPROVED_FOR_MONITORING';
  else if (mode === 'OBSERVE') decision = 'APPROVED_FOR_MONITORING';
  // Defense in depth: a stale or directly persisted LIVE mode must never produce a
  // PAPER_TRADE decision. PR #117 also protects the lower-level mode authority;
  // this decision engine remains non-executing until a certified LIVE path exists.
  else if (mode !== 'PAPER' && mode !== 'APPROVAL') decision = 'REJECTED';
  else proposal = { instrumentId: cand.instrumentId, strategyId: cand.strategyId, strategyVersion: cand.strategyVersion, side: 'buy', entryPrice: s.entryRef, stopPrice: s.stop, idempotencyKey: `entry-${cand.id}`, traceId: cand.traceId };
  return { steps, n, expired, commit_receipt, proof, evidenceValid, opp, pol, mode, decision, proposal };
}

/** The finished report from a prepared decision and the risk gate's verdict (null when the gate was not reached). Pure. */
export function completeDecision(args: DecisionArgs, prepared: ReturnType<typeof prepareDecision>, risk: RiskDecision | null): DecisionReport {
  const { cand, ctx, qci, correlatedOpen, source, scanCheckpoint } = args;
  const { steps, expired, commit_receipt, proof, evidenceValid, opp, pol, mode } = prepared;
  let n = prepared.n;
  const step = (name: string, result: PipelineStep['result'], detail: string) => steps.push({ step: ++n, name, result, detail });
  const q = ctx.quality; const s = cand.signal;
  if ((risk === null) !== (prepared.proposal === null)) throw new Error('risk verdict does not match the prepared decision');
  const decision: DecisionState = prepared.decision ?? (risk!.decision === 'DENY' ? 'REJECTED' : risk!.decision === 'NEEDS_REVIEW' ? 'APPROVED_FOR_USER_CONFIRMATION' : mode === 'APPROVAL' ? 'APPROVED_FOR_USER_CONFIRMATION' : 'PAPER_TRADE');
  step('Expected fees / slippage / impact', risk?.evaluated.costR != null ? (Number(risk.evaluated.costR) <= pol.maxCostR ? 'PASS' : 'FAIL') : 'SKIP', risk ? `cost ${risk.evaluated.costR}R, spread ${risk.evaluated.spreadBps}bps, impact ${risk.evaluated.impactBps}bps` : 'computed by risk engine when eligible');
  step('Position size', risk?.sizing ? 'PASS' : 'SKIP', risk?.sizing ? `qty ${risk.sizing.qty} ($${risk.sizing.notional}), planned max loss $${risk.sizing.plannedMaxLoss}` : '—');
  step('Portfolio correlation & exposure', correlatedOpen > 0 ? 'WARN' : 'PASS', `${correlatedOpen} correlated open positions`);
  step('Independent deterministic risk approval (Part 17)', risk ? (risk.decision === 'ALLOW' ? 'PASS' : risk.decision === 'NEEDS_REVIEW' ? 'WARN' : 'FAIL') : 'SKIP', risk ? `${risk.decision} ${risk.reasonCodes.join('; ')}` : 'not reached');
  step('Execution permission (Part 9)', mode === 'PAPER' || mode === 'APPROVAL' ? 'PASS' : 'FAIL', `mode ${mode}; only PAPER or APPROVAL is currently eligible`);
  step('Last-moment revalidation', 'SKIP', 'performed by OMS immediately before submission');

  const sup = qci.challenge.find((c) => c.reviewer === 'BULL')?.findings ?? [];
  const opp2 = [...(qci.challenge.find((c) => c.reviewer === 'BEAR')?.findings ?? []), ...(qci.challenge.find((c) => c.reviewer === 'CONTRARIAN' && c.stance === 'OPPOSE')?.findings ?? [])];
  const R = s.entryRef - s.stop;
  const final = decision === 'PAPER_TRADE' || decision === 'APPROVED_FOR_USER_CONFIRMATION' ? 'ENTER' : decision === 'REJECTED' || decision === 'INSUFFICIENT_DATA' ? 'REJECT' : decision === 'WAIT_FOR_CONFIRMATION' ? 'WAIT' : 'MONITOR';
  const report: DecisionReport = {
    ...(source ? { source } : scanCheckpoint ? { scanCheckpoint } : {}),
    id: uid('dec'), createdAt: iso(), candidateId: cand.id, traceId: cand.traceId, asset: cand.symbol, instrumentId: cand.instrumentId, market: cand.market, venue: cand.venue,
    direction: final === 'ENTER' ? 'LONG' : 'NO_POSITION', strategy: { id: cand.strategyId, version: cand.strategyVersion }, regime: cand.regime,
    reason: s.reasons.join('; '), supportingEvidence: sup, opposingEvidence: opp2, entryCondition: s.trigger, invalidation: s.invalidation, entryRef: s.entryRef, stopLoss: s.stop,
    takeProfit: s.targets.map((t) => ({ price: s.entryRef + t.r * R, fraction: t.fraction, r: t.r })),
    positionSize: risk?.sizing ? { qty: risk.sizing.qty, notional: risk.sizing.notional, plannedMaxLoss: risk.sizing.plannedMaxLoss } : null,
    expectedCosts: { feesUsd: risk?.sizing?.estFees ?? null, spreadBps: (risk?.evaluated.spreadBps as number) ?? ctx.impact?.spreadBps ?? null, slippageBps: (risk?.evaluated.impactBps as number) ?? ctx.impact?.impactBps ?? null, costR: (risk?.evaluated.costR as number) ?? null, funding: 'N/A (spot)' },
    riskAssessment: [...ctx.safety.reasons, ...(risk?.reasonCodes ?? []), 'Stop trigger is not a guaranteed fill; gaps and thin liquidity can exceed planned loss.'],
    missingInformation: [...qci.missing_inputs, ...(qci.state === 'STRONG_CONSENSUS' && !evidenceValid ? ['QCI_COMMITTED_EVIDENCE_UNVERIFIED'] : []), ...opp.missing.map((m) => `score factor missing: ${m}`)],
    dataFreshness: { quoteAgeMs: q.quoteAgeMs, candleAgeMs: q.candleAgeMs, bookAgeMs: q.bookAgeMs, status: q.status },
    opportunity: opp, consensus: { id: qci.consensus_id, state: expired ? 'EXPIRED' : qci.state, support: qci.weighted_support, opposition: qci.weighted_opposition, expiresAt: qci.expires_at, ...(evidenceValid && proof ? { evidenceHash: proof.hash, commitReceipt: commit_receipt,
      ...(qci.context_hash ? { contextHash: qci.context_hash } : {}),
      ...(qci.memory_snapshot_id ? { memorySnapshotId: qci.memory_snapshot_id } : {}) } : {}) },
    risk, decision, finalDecision: final, steps, indicators: readIndicators(ctx.f), knowledge: strategyKnowledge(cand.strategyId),
    thinking: routeThinking({
      preference: 'AUTO',
      marketDataValid: q.status !== 'FAIL',
      mandatoryCoverageComplete: qci.state !== 'NO_QUORUM',
      hardVetoPresent: qci.state === 'VETOED' || risk?.decision === 'DENY',
      consensusExpired: expired,
      conflictingEvidence: qci.state === 'MIXED_CONSENSUS',
      unusualRegime: cand.regime === 'HIGH_VOLATILITY' || cand.regime === 'UNKNOWN',
      executionUncertain: !ctx.impact?.filledFully,
      portfolioExposureElevated: correlatedOpen > 0,
      // This is an advisory route label. It schedules no work in the entry pipeline.
      deepReviewBudgetAvailable: true,
    }),
    disclaimer: 'Opportunity score and consensus are evidence summaries, not probabilities of profit. Paper trading only.',
  };
  report.evidenceHash = decisionEvidenceHash(report);
  return report;
}

/**
 * The decision row and its DECISION memory event, committed together. The row's columns come from the report
 * (decisionRowParams), shared with the PostgreSQL port (decision/postgresDecisionMemory.ts).
 */
export function persistDecision(report: DecisionReport, cand: Candidate, ctx: WorkerContext, consensusId: string | null) {
  tx(() => {
    run('INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      ...decisionRowParams(report, cand, consensusId, Date.now()));
    recordOpportunity({ kind: 'DECISION', instrumentId: cand.instrumentId, strategyId: cand.strategyId, interval: cand.interval, dedupeKey: `decision:${report.id}`, reason: report.reason, candidate: cand, ctx, report });
  });
}
