import { lossUnits, type PaperBundleIntent } from '../choice/bundlePlanner.js';
import { P } from '../db/db.js';
import type { DecisionReport } from '../decision/engine.js';
import type { EntryScope } from '../ops/tradingMandateContract.js';
import { toUnits } from '../portfolio/money.js';

/**
 * Pure PAPER bundle rules shared by the incumbent SQLite OMS (oms.ts submitPaperBundle) and the isolated PostgreSQL
 * rehearsal (postgresBundle.ts). Each store reads its own rows; one rule set judges them, so the two writers cannot
 * drift on which decisions may join a bundle or which committed receipt is trustworthy.
 */
export interface BundleLegReceipt {
  decisionId: string; orderId: string; positionId: string; costUnits: number; plannedLossUnits: number;
}
export interface PaperBundleReceipt {
  bundleId: string; thesisId: string; capitalUnits: number; riskUnits: number;
  costUnits: number; plannedLossUnits: number; legs: BundleLegReceipt[];
}

export interface BundleDecisionRow { report: string; decision: string; candidate_id: string; instrument: string; created_at: number }

/**
 * The stored decision behind one bundle leg, usable at `nowTs`, or null. Only an unexpired, risk-allowed automatic
 * LONG Binance spot PAPER_TRADE with a current scan checkpoint can join a bundle; unusable evidence is denied.
 */
export function bundleDecision(id: string, row: BundleDecisionRow | null | undefined, nowTs: number,
  scopeOf: (report: DecisionReport) => EntryScope): DecisionReport | null {
  let report: DecisionReport | null = null;
  try { if (row) report = P<DecisionReport>(row.report); } catch { /* Unusable evidence is denied. */ }
  if (!row || !report || report.id !== id || report.candidateId !== row.candidate_id ||
      report.instrumentId !== row.instrument || report.source !== undefined || row.decision !== 'PAPER_TRADE' ||
      report.decision !== 'PAPER_TRADE' || report.direction !== 'LONG' || report.risk?.decision !== 'ALLOW' ||
      !report.strategy?.id || !report.strategy.version || !Array.isArray(report.takeProfit) ||
      scopeOf(report) !== 'BINANCE_SPOT' ||
      !Number.isSafeInteger(row.created_at) || row.created_at > nowTs ||
      !Number.isFinite(Date.parse(report.createdAt)) || Date.parse(report.createdAt) > nowTs ||
      report.scanCheckpoint?.version !== 1 ||
      !Number.isSafeInteger(report.scanCheckpoint.expiresAt) || report.scanCheckpoint.expiresAt <= nowTs ||
      !Number.isFinite(Date.parse(report.consensus?.expiresAt)) || Date.parse(report.consensus.expiresAt) <= nowTs)
    return null;
  return report;
}

/** Source-candle supersession, even inside an otherwise unexpired consensus window. */
export const bundleDecisionSuperseded = (report: DecisionReport, lastCandleAt: number | undefined) =>
  lastCandleAt === undefined || report.scanCheckpoint?.key !== `${report.instrumentId}:${report.strategy.id}:${lastCandleAt}`;

/** A bundle that expires, or whose evidence expires, at or before the commit instant cannot commit. */
export const bundleExpiredAtCommit = (plan: PaperBundleIntent, reports: readonly DecisionReport[], startedAt: number, commitAt: number) =>
  commitAt < startedAt || commitAt >= plan.expiresAt ||
  reports.some(r => Date.parse(r.consensus.expiresAt) <= commitAt || r.scanCheckpoint!.expiresAt <= commitAt);

export interface BundleReceiptRow {
  thesis_id: string; intent_hash: string; capital_units: number; risk_units: number; cost_units: number; planned_loss_units: number;
}

/** 'conflict': the bundle id was committed for a different intent. 'corrupt': the receipt itself fails its invariants. */
export function bundleReceiptDenial(row: BundleReceiptRow, legs: readonly BundleLegReceipt[], plan: PaperBundleIntent,
  intentHash: string): 'conflict' | 'corrupt' | null {
  if (row.intent_hash !== intentHash || row.thesis_id !== plan.thesisId) return 'conflict';
  const positiveUnits = (value: number) => Number.isSafeInteger(value) && value > 0;
  if (legs.length !== plan.decisionIds.length || ![row.capital_units, row.risk_units, row.cost_units, row.planned_loss_units].every(positiveUnits) ||
      row.capital_units > plan.capitalUnits || row.risk_units > plan.riskUnits ||
      row.cost_units > row.capital_units || row.planned_loss_units > row.risk_units ||
      legs.reduce((n, l) => n + l.costUnits, 0) !== row.cost_units ||
      legs.reduce((n, l) => n + l.plannedLossUnits, 0) !== row.planned_loss_units ||
      legs.some((l, i) => l.decisionId !== plan.decisionIds[i] || ![l.costUnits, l.plannedLossUnits].every(positiveUnits)))
    return 'corrupt';
  return null;
}

export interface BundleLegEvidence {
  settled: { filled_qty: number; avg_price: number; fees: number; planned_risk: number } | null | undefined;
  fills: readonly { qty: number; price: number; fee: number }[];
  debits: readonly { kind: string; amount_units: number }[];
}

/**
 * The PAPER adapter books one full entry fill and its two cash-debit rows atomically: a committed leg must still be
 * backed by exactly that order, position, fill and ledger evidence, at the receipt's exact cost and planned loss.
 */
export function bundleLegEvidenceValid(leg: BundleLegReceipt, { settled, fills, debits }: BundleLegEvidence): boolean {
  if (!settled || toUnits(settled.filled_qty * settled.avg_price) + toUnits(settled.fees) !== leg.costUnits ||
      lossUnits(settled.planned_risk) !== leg.plannedLossUnits) return false;
  return fills.length === 1 && fills[0].qty === settled.filled_qty && fills[0].price === settled.avg_price &&
    fills[0].fee === settled.fees && debits.length === 2 &&
    debits.filter(d => d.kind === 'BUY' && d.amount_units === -toUnits(settled.filled_qty * settled.avg_price)).length === 1 &&
    debits.filter(d => d.kind === 'FEE' && d.amount_units === -toUnits(settled.fees)).length === 1;
}
