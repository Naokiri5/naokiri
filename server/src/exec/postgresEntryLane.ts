/**
 * BrainOS G3: the engine's entry lane (bot.ts onDecision -> oms.ts submitEntry / queueForApproval) over the PostgreSQL
 * rehearsal store. Not wired to the runtime: SQLite stays the only authoritative writer (ops/financialWriter.ts).
 *
 * A PAPER_TRADE decision, in the incumbent order:
 *   1. the entry authority on this store (the shared paperSpotEntryDenial rule): a conflict writes nothing;
 *   2. the canonical risk gate on this store's snapshot and the entry authorization it issues: a refusal is recorded
 *      as a REJECTED entry order, as SQLite reject() records it;
 *   3. the gated booking unit (PostgresEntrySettlement), which re-runs the authority and the gate under its locks and
 *      prices only against a fresh executable book (invariant #4).
 * An APPROVED_FOR_USER_CONFIRMATION decision queues the owner approval under the same authority. The decision's
 * evidence (decision row, consensus and DITAS snapshot) must already be on this store: the booking refuses without it.
 */
import { config } from '../config.js';
import type { DecisionReport } from '../decision/engine.js';
import { market } from '../market/store.js';
import type { LeaseFence } from '../ops/leaseContract.js';
import { lockPostgresFence } from '../ops/postgresLease.js';
import { postgresEntryDenial, readPostgresAuthorityFacts } from '../ops/postgresEntryAuthority.js';
import { postgresClock, type PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { readSessionRow } from '../ops/postgresDurableSession.js';
import { currentProtectionHeartbeat } from '../ops/protectionHealth.js';
import { isShuttingDown } from '../ops/shutdown.js';
import { postgresDecisionEvidenceDenial } from '../decision/postgresCommitment.js';
import { classifyEntryScope, strategyConfigVersion } from '../ops/tradingMandate.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import type { RiskProposal } from '../risk/gate.js';
import { evaluateRiskPostgres, type PostgresGateHost } from '../risk/postgresGate.js';
import { issueEntryAuthorization } from './authorization.js';
import { simulateEntryFill } from './oms.js';
import { lockFinancialTables } from './postgresUnit.js';
import { insertPostgresEntryRejection, PostgresApprovals, PostgresEntrySettlement, type PostgresEntryRequest,
  type PostgresEntryResult } from './postgresSettlement.js';

export interface PostgresEntryLaneContext {
  fence: LeaseFence;
  /** Host inputs of the gate (PostgreSQL storage quota). */
  riskGate: PostgresGateHost;
  /** Defaults to config.offline. */
  offline?: boolean;
  /** Request clock (app time); bounded against the database clock by the booking unit. */
  clock?: () => number;
  /** The engine's in-process protection monitor heartbeat (bot.ts botStatus): stale or failing means no entry. */
  monitor: { lastMonitorAt: number; monitorFailing: boolean };
}
export type PostgresEntryLaneResult =
  | { kind: 'ENTRY'; result: PostgresEntryResult }
  | { kind: 'APPROVAL'; result: { ok: true; orderId: string } | { ok: false; reason: string } }
  | { kind: 'IGNORED'; reason: string };

const proposalFor = (report: DecisionReport): RiskProposal => ({ instrumentId: report.instrumentId, strategyId: report.strategy.id,
  strategyVersion: report.strategy.version, side: 'buy', entryPrice: report.entryRef, stopPrice: report.stopLoss,
  idempotencyKey: `entry-${report.candidateId}`, traceId: report.traceId });

/** Same evidence time the SQLite OMS checks: the decision, no later than now. */
const entryEvidenceAt = (report: DecisionReport, at: number) => {
  const decisionAt = Date.parse(report.createdAt);
  return decisionAt <= at ? decisionAt : NaN;
};

/** The incumbent entry fill (oms.ts simulateEntryFill: fresh quote, fresh book, full-size walk), with that book's own time. */
export function inProcessEntryPricing(instrumentId: string): PostgresEntryRequest['priceEntry'] {
  return (qty, nowTs) => {
    const book = market.deep.get(instrumentId)?.book;
    const sim = simulateEntryFill(instrumentId, qty, nowTs);
    if (!sim.fill || !book) return { reason: sim.reason ?? 'NO_EXECUTABLE_BOOK: order book unavailable' };
    return { price: sim.fill.price, impactBps: sim.fill.impactBps, basis: sim.fill.basis, bookAt: book.ts };
  };
}

/** The later of the request's app time and the database clock: stale authority on either clock is stale. */
async function judgedTime(query: PgQuery, at: number) {
  return Math.max(at, await postgresClock(query));
}

export class PostgresEntryLane {
  constructor(private readonly session: PostgresRehearsalSession) {}

  async onDecision(report: DecisionReport, ctx: PostgresEntryLaneContext): Promise<PostgresEntryLaneResult> {
    if (ctx.fence.name !== 'engine') throw new Error('Engine lease required');
    if (report.source === 'MANUAL') return { kind: 'IGNORED', reason: 'MANUAL_ANALYSIS_HAS_NO_ENTRY_AUTHORITY' };
    if (isShuttingDown()) return { kind: 'IGNORED', reason: 'PROCESS_SHUTTING_DOWN' };
    const offline = ctx.offline ?? config.offline;
    const at = (ctx.clock ?? Date.now)();
    // bot.ts onDecision: no entry or approval unless the in-process monitor is current and its heartbeat belongs to
    // this store's completed protection checkpoint for the held lease (hasCurrentProtection with monitorAt).
    if (!currentProtectionHeartbeat(ctx.monitor.lastMonitorAt, ctx.monitor.monitorFailing, at))
      return { kind: 'IGNORED', reason: 'PROTECTION_MONITOR_NOT_CURRENT' };
    const protectedNow = await this.session.readSnapshot(async query => {
      const facts = await readPostgresAuthorityFacts(query, await judgedTime(query, at), offline);
      return facts.protectionCurrent(ctx.fence, ctx.monitor.lastMonitorAt);
    });
    if (!protectedNow) return { kind: 'IGNORED', reason: 'PROTECTION_NOT_CURRENT' };
    const admission = { scope: classifyEntryScope(report), strategyConfigVersion: strategyConfigVersion() };
    if (report.decision === 'APPROVED_FOR_USER_CONFIRMATION') {
      const result = await new PostgresApprovals(this.session).queue({ fence: ctx.fence, at, report, admission, storeAuthority: { offline } });
      return { kind: 'APPROVAL', result };
    }
    if (report.decision !== 'PAPER_TRADE') return { kind: 'IGNORED', reason: `decision ${report.decision} does not permit automatic entry` };
    return { kind: 'ENTRY', result: await this.enter(report, ctx, at, offline, admission) };
  }

  private async enter(report: DecisionReport, ctx: PostgresEntryLaneContext, at: number, offline: boolean,
    admission: PostgresEntryRequest['admission']): Promise<PostgresEntryResult> {
    const entry = { scope: admission.scope, strategy: report.strategy };
    const coid = `entry-${report.candidateId}`;
    // 1-2. Authority and gate on one snapshot of this store, judged on the later of app and database time.
    const judged = await this.session.readSnapshot(async query => {
      // SQLite submitEntry: an existing order for this candidate answers first, as a conflict with no row.
      const existing = (await query('SELECT id, status FROM orders WHERE client_order_id=$1', [coid]))[0];
      if (existing && existing.status !== 'PENDING_APPROVAL') return { conflict: `DUPLICATE: order ${existing.id} already ${existing.status}` } as const;
      if (existing) return { conflict: 'PENDING_APPROVAL_MISMATCH' } as const;
      const judgedAt = await judgedTime(query, at);
      const facts = await readPostgresAuthorityFacts(query, judgedAt, offline);
      if (facts.control.mode !== 'PAPER') return { conflict: `mode ${facts.control.mode} does not permit automatic paper entries` } as const;
      const denial = postgresEntryDenial(facts, ctx.fence, entryEvidenceAt(report, at), entry);
      if (denial) return { conflict: denial } as const;
      return { judgedAt, evidenceDenial: await postgresDecisionEvidenceDenial(query, report, at),
        risk: await evaluateRiskPostgres(query, proposalFor(report), at, ctx.riskGate), mode: facts.control.mode } as const;
    });
    if ('conflict' in judged) return { ok: false, reason: judged.conflict ?? 'ENTRY_AUTHORITY_REFUSED' };
    const expiresAt = Date.parse(report.consensus?.expiresAt);
    // SQLite order: an expired consensus is recorded before the decision evidence is verified.
    if (!Number.isFinite(expiresAt) || expiresAt <= judged.judgedAt)
      return this.reject(report, ctx, at, offline, entry, 'CONSENSUS_EXPIRED: re-evaluate from fresh data', false);
    // The stored decision and its consensus must still verify: an admission conflict, so nothing is recorded.
    if (judged.evidenceDenial) return { ok: false, reason: judged.evidenceDenial };
    const { risk } = judged;
    if (risk.decision !== 'ALLOW' || !risk.sizing)
      return this.reject(report, ctx, at, offline, entry, `LAST_MOMENT_RISK_${risk.decision}: ${risk.reasonCodes.join('; ')}`);
    const issued = issueEntryAuthorization(risk, { account: PAPER_ACCOUNT, instrumentId: report.instrumentId, decisionId: report.id,
      actor: 'bot', mode: judged.mode, issuedAt: at, expiresAt });
    if ('reason' in issued) return this.reject(report, ctx, at, offline, entry, issued.reason ?? 'ENTRY_AUTHORIZATION_REFUSED');
    // 3. The gated booking: authority and gate again under its locks; the issued authorization is only a ceiling.
    return new PostgresEntrySettlement(this.session).settle({
      fence: ctx.fence, at, report, actor: 'bot', admission, riskGate: ctx.riskGate, storeAuthority: { offline },
      authorization: { decisionId: report.id, instrumentId: report.instrumentId, expiresAt, qty: issued.authorization.qty,
        policyVersion: risk.policyVersion!, sizing: risk.sizing, limitPrice: issued.authorization.limitPrice, maxCost: issued.authorization.maxCost },
      priceEntry: inProcessEntryPricing(report.instrumentId),
    });
  }

  /**
   * SQLite reject() for a refusal before the booking: under the fence and financial locks, re-check the authority (a
   * conflict records nothing), refuse if the candidate already has an order, then record the REJECTED entry order.
   */
  private async reject(report: DecisionReport, ctx: PostgresEntryLaneContext, at: number, offline: boolean,
    entry: { scope: PostgresEntryRequest['admission']['scope']; strategy: DecisionReport['strategy'] }, reason: string,
    verifyEvidence = true): Promise<PostgresEntryResult> {
    return this.session.transaction(async query => {
      await lockPostgresFence(query, ctx.fence);
      await readSessionRow(query, true);
      await lockFinancialTables(query);
      const dbNow = await postgresClock(query);
      const judgedAt = Math.max(at, dbNow);
      const denial = postgresEntryDenial(await readPostgresAuthorityFacts(query, judgedAt, offline), ctx.fence, entryEvidenceAt(report, at), entry);
      if (denial) return { ok: false, reason: denial };
      const existing = (await query('SELECT id, status FROM orders WHERE client_order_id=$1', [`entry-${report.candidateId}`]))[0];
      if (existing) return { ok: false, reason: `DUPLICATE: order ${existing.id} already ${existing.status}` };
      if (verifyEvidence) {
        const evidenceDenial = await postgresDecisionEvidenceDenial(query, report, at);
        if (evidenceDenial) return { ok: false, reason: evidenceDenial };
      }
      await insertPostgresEntryRejection(query, report, reason, dbNow);
      await lockPostgresFence(query, ctx.fence);
      return { ok: false, reason, recorded: true };
    });
  }
}
