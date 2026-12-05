/**
 * Closed-trade learning linker (roadmap A2, "outcome-linked memory").
 *
 * For every settled paper position, write one immutable record that links it to the decision that opened it, the
 * frozen DITAS decision event and snapshot, the orders and fills that executed it, and its settlement as verified
 * against the canonical ledger. The record answers factual post-trade questions (did price move favourably, did costs
 * remove the edge, was the loss within plan) without judging the strategy.
 *
 * Evidence only: a single trade never changes a strategy, policy, sizing or promotion state. Summaries count only
 * ledger-verified records and stay review-only below a minimum sample. Reads actual paper OMS records, never Twin or
 * other hypothetical fills.
 */
import { z } from 'zod';
import { all, get, run, tx, J, P } from '../db/db.js';
import { sha256 } from '../core/util.js';
import { checkedUnits, fromUnits, toUnits, MONEY_TOLERANCE } from '../portfolio/money.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { assertWriteFence, LeaseLostError, type LeaseFence } from '../ops/lease.js';
import { entryReference, entrySlippage } from './execution.js';
import type { PositionRow } from '../portfolio/ledger.js';

export const TRADE_OUTCOME_SCHEMA = 'ditas.tradeOutcome.v1';
/** Verified trades per strategy version below which a summary is labelled insufficient evidence. */
export const MIN_OUTCOME_SAMPLE = 30;
export type SettlementStatus = 'VERIFIED' | 'MISMATCH';

interface OrderRow { id: string; side: string; purpose: string; status: string }
interface FillRow { qty: number; price: number; fee: number; ts: number }
interface LedgerRow { kind: string; amount: number; amount_units: unknown }

export interface TradeOutcome {
  positionId: string; decisionId: string | null; strategy: string; strategyVersion: string | null; instrument: string;
  decisionEventId: string | null; openedAt: number; closedAt: number; linkedAt: number; settlement: SettlementStatus;
  netPnl: number; netR: number | null; payload: TradeOutcomePayload; hash: string;
}
export interface TradeOutcomePayload {
  schema: typeof TRADE_OUTCOME_SCHEMA;
  decision: null | { id: string; score: number | null; regime: string | null; consensus: { state: string; support: number; opposition: number } | null; entryRef: number | null; stopLoss: number | null };
  snapshotId: string | null;
  execution: { entryOrderIds: string[]; exitOrderIds: string[]; entryQty: number; exitQty: number; entryAvgPrice: number | null; exitAvgPrice: number | null;
    entryNotional: number; exitProceeds: number; fees: number; entrySlippageBps: number | null; exitReason: string | null; holdMs: number };
  settlement: { status: SettlementStatus; issues: string[]; ledgerNet: number; recordedPnl: number; ledgerNetUnits?: number | null };
  attribution: { grossPnl: number; costs: number; netR: number | null; maxFavorableR: number; maxAdverseR: number;
    movedFavourably: boolean; costsRemovedEdge: boolean; reachedOneRBeforeStop: boolean; lossBeyondPlannedRisk: boolean };
  evidence: 'SINGLE_TRADE_DOES_NOT_CHANGE_STRATEGY';
  tradingAuthority: false;
}

const sum = <T>(rows: readonly T[], f: (r: T) => number) => rows.reduce((s, r) => s + f(r), 0);
const hashOf = (row: Omit<TradeOutcome, 'hash' | 'payload'> & { payload: string }) => sha256(J([row.positionId, row.decisionId, row.strategy,
  row.strategyVersion, row.instrument, row.decisionEventId, row.openedAt, row.closedAt, row.linkedAt, row.settlement, row.netPnl, row.netR, row.payload]));

/** Build the outcome record for one closed position from the canonical OMS, decision, DITAS and ledger rows. */
export function buildTradeOutcome(p: PositionRow, linkedAt: number, reader: Pick<typeof import('../db/db.js'), 'all' | 'get'> = { all, get }): Omit<TradeOutcome, 'hash'> {
  const orders = reader.all<OrderRow>("SELECT id, side, purpose, status FROM orders WHERE position_id=? AND account=? AND status='FILLED' ORDER BY created_at, id", p.id, PAPER_ACCOUNT);
  const entries = orders.filter((o) => o.purpose === 'ENTRY' && o.side === 'BUY');
  const exits = orders.filter((o) => o.purpose.startsWith('EXIT_') && o.side === 'SELL');
  const orderEvidence = orders.map((o) => ({ o,
    fills: reader.all<FillRow>('SELECT qty, price, fee, ts FROM fills WHERE order_id=? ORDER BY ts, id', o.id),
    ledger: reader.all<LedgerRow>('SELECT kind, amount, amount_units FROM ledger_entries WHERE ref=? AND account=?', o.id, PAPER_ACCOUNT) }));
  const entryFills = orderEvidence.filter(({ o }) => entries.includes(o)).flatMap(({ fills }) => fills);
  const exitFills = orderEvidence.filter(({ o }) => exits.includes(o)).flatMap(({ fills }) => fills);
  const entryQty = sum(entryFills, (f) => f.qty), exitQty = sum(exitFills, (f) => f.qty);
  const entryNotional = sum(entryFills, (f) => f.qty * f.price), exitProceeds = sum(exitFills, (f) => f.qty * f.price);
  const fees = sum([...entryFills, ...exitFills], (f) => f.fee);

  // Verify each canonical OMS fill/debit/credit/fee separately before summing integer cash units.
  // Offset errors or extra rows must not disappear into an aggregate by kind.
  const issues: string[] = [];
  if (!entries.length || !entryFills.length) issues.push('NO_ENTRY_FILL');
  if (!exits.length || !exitFills.length) issues.push('NO_EXIT_FILL');
  if (Math.abs(entryQty - exitQty) > 1e-9 * Math.max(1, entryQty)) issues.push(`QTY_UNBALANCED entry ${entryQty} exit ${exitQty}`);
  if (orders.length !== entries.length + exits.length) issues.push('UNEXPECTED_ORDER');
  let total = 0n;
  let validUnits = true;
  for (const { o, fills, ledger } of orderEvidence) {
    const validFill = fills.length === 1 && fills.every((f) => Number.isFinite(f.qty) && f.qty > 0 &&
      Number.isFinite(f.price) && f.price > 0 && Number.isFinite(f.fee) && f.fee >= 0);
    if (!validFill) issues.push(`INVALID_ORDER_FILL:${o.id}`);
    for (const row of ledger) {
      try {
        const units = checkedUnits(row.amount_units);
        total += BigInt(units);
        if (toUnits(row.amount) !== units) issues.push(`LEDGER_UNIT_MISMATCH:${o.id}`);
      } catch { validUnits = false; issues.push(`INVALID_LEDGER_UNITS:${o.id}`); }
    }
    if (ledger.length !== 2) issues.push(`UNEXPECTED_LEDGER_ROWS:${o.id}`);
    if (!validFill || !['BUY', 'SELL'].includes(o.side)) continue;
    const fill = fills[0];
    for (const [kind, amount] of [[o.side, fill.qty * fill.price * (o.side === 'BUY' ? -1 : 1)], ['FEE', -fill.fee]] as const) {
      const rows = ledger.filter((row) => row.kind === kind);
      try {
        if (rows.length !== 1 || checkedUnits(rows[0].amount_units) !== toUnits(amount))
          issues.push(`LEDGER_${kind}_MISMATCH`);
      } catch { issues.push(`LEDGER_${kind}_MISMATCH`); }
    }
  }
  let ledgerNetUnits: number | null = null;
  try { if (validUnits) ledgerNetUnits = checkedUnits(total); }
  catch { issues.push('LEDGER_TOTAL_OUT_OF_RANGE'); }
  const ledgerNet = ledgerNetUnits === null ? 0 : fromUnits(ledgerNetUnits);
  // Position PnL remains a legacy REAL; allow only the named absolute rounding tolerance (not notional-scaled).
  if (ledgerNetUnits === null || Math.abs(ledgerNet - p.realized_pnl) > MONEY_TOLERANCE) issues.push('RECORDED_PNL_MISMATCH');
  if (![ledgerNet, entryNotional, exitProceeds, fees, p.realized_pnl].every(Number.isFinite)) issues.push('NON_FINITE_VALUE');
  const settlement: SettlementStatus = issues.length ? 'MISMATCH' : 'VERIFIED';

  const decisionRow = p.decision_id ? reader.get<{ report: string }>('SELECT report FROM decisions WHERE id=?', p.decision_id) : undefined;
  let report: any = null; try { report = P(decisionRow?.report); } catch { report = null; }
  const event = p.decision_id ? reader.get<{ id: string; snapshot_id: string | null }>("SELECT id, snapshot_id FROM ditas_events WHERE decision_id=? AND kind='DECISION' ORDER BY seq LIMIT 1", p.decision_id) : undefined;
  const entryRef = decisionRow ? entryReference(decisionRow.report) : null;
  const entryAvgPrice = entryQty > 0 ? entryNotional / entryQty : null;

  // The ledger is authoritative for net PnL; R uses the risk planned at entry.
  const netPnl = ledgerNet;
  const netR = p.planned_risk > 0 ? netPnl / p.planned_risk : null;
  const grossPnl = exitProceeds - entryNotional;
  const payload: TradeOutcomePayload = {
    schema: TRADE_OUTCOME_SCHEMA,
    decision: report ? { id: String(report.id ?? p.decision_id), score: Number.isFinite(report.opportunity?.score) ? report.opportunity.score : null,
      regime: typeof report.regime === 'string' ? report.regime : null,
      consensus: report.consensus ? { state: String(report.consensus.state), support: Number(report.consensus.support), opposition: Number(report.consensus.opposition) } : null,
      entryRef, stopLoss: Number.isFinite(report.stopLoss) ? report.stopLoss : null } : null,
    snapshotId: event?.snapshot_id ?? null,
    execution: { entryOrderIds: entries.map((o) => o.id), exitOrderIds: exits.map((o) => o.id), entryQty, exitQty, entryAvgPrice,
      exitAvgPrice: exitQty > 0 ? exitProceeds / exitQty : null, entryNotional, exitProceeds, fees,
      entrySlippageBps: entrySlippage(entryAvgPrice, entryRef), exitReason: p.exit_reason, holdMs: (p.closed_at ?? linkedAt) - p.opened_at },
    settlement: { status: settlement, issues, ledgerNet, ledgerNetUnits, recordedPnl: p.realized_pnl },
    attribution: { grossPnl, costs: fees, netR, maxFavorableR: p.mfe, maxAdverseR: p.mae, movedFavourably: p.mfe > 0,
      costsRemovedEdge: grossPnl > 0 && netPnl <= 0, reachedOneRBeforeStop: p.exit_reason === 'STOP' && p.mfe >= 1,
      lossBeyondPlannedRisk: netR !== null && netR < -1 },
    evidence: 'SINGLE_TRADE_DOES_NOT_CHANGE_STRATEGY',
    tradingAuthority: false,
  };
  return { positionId: p.id, decisionId: p.decision_id, strategy: p.strategy, strategyVersion: typeof report?.strategy?.version === 'string' ? report.strategy.version : null,
    instrument: p.instrument, decisionEventId: event?.id ?? null, openedAt: p.opened_at, closedAt: p.closed_at!, linkedAt, settlement, netPnl, netR, payload };
}

/**
 * Link settled positions that have no outcome record yet, oldest first, in bounded batches. Each record is written in
 * its own transaction under the leader fence. Idempotent: a position is linked once and its record is immutable.
 */
/**
 * Positions whose link attempt threw, with when to retry (exponential backoff, capped). In memory only: a restart
 * retries everything, which is safe because linking is idempotent. Without it, a batch of permanently failing old
 * positions would be retried first on every pass and newer positions would never link.
 */
const linkRetry = new Map<string, { failures: number; retryAt: number }>();
const LINK_RETRY_MAX = 1000;
export const LINK_BACKOFF = { baseMs: 60_000, maxMs: 60 * 60_000 };

export function linkClosedTrades(nowTs = Date.now(), options: { batch?: number; fence?: LeaseFence } = {}) {
  const batch = options.batch ?? 50;
  if (!Number.isSafeInteger(nowTs) || nowTs <= 0) throw new Error('INVALID_LINK_TIME');
  if (!Number.isSafeInteger(batch) || batch < 1 || batch > 500) throw new Error('INVALID_LINK_BATCH');
  const waiting = (id: string) => (linkRetry.get(id)?.retryAt ?? 0) > nowTs;
  const pending = all<PositionRow>(`SELECT p.* FROM positions p LEFT JOIN ditas_trade_outcomes t ON t.position_id=p.id
    WHERE p.account=? AND p.status='CLOSED' AND p.closed_at IS NOT NULL AND p.closed_at<=? AND t.position_id IS NULL
    ORDER BY p.closed_at, p.id LIMIT ?`, PAPER_ACCOUNT, nowTs, batch + linkRetry.size).filter((p) => !waiting(p.id)).slice(0, batch);
  const result = { linked: 0, verified: 0, mismatched: 0, failed: [] as string[] };
  for (const position of pending) {
    // One malformed position must not stop the rest from linking; a lost lease stops the pass.
    let written: string | null;
    try { written = tx(() => {
      assertWriteFence(options.fence);
      if (get('SELECT 1 FROM ditas_trade_outcomes WHERE position_id=?', position.id)) return null;
      const outcome = buildTradeOutcome(position, nowTs);
      const payload = J(outcome.payload);
      const hash = hashOf({ ...outcome, payload });
      run(`INSERT INTO ditas_trade_outcomes(position_id, decision_id, strategy, strategy_version, instrument, decision_event_id, opened_at,
        closed_at, linked_at, settlement, net_pnl, net_r, payload, hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        outcome.positionId, outcome.decisionId, outcome.strategy, outcome.strategyVersion, outcome.instrument, outcome.decisionEventId,
        outcome.openedAt, outcome.closedAt, outcome.linkedAt, outcome.settlement, outcome.netPnl, outcome.netR, payload, hash);
      return outcome.settlement;
    }); } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      result.failed.push(position.id);
      const failures = (linkRetry.get(position.id)?.failures ?? 0) + 1;
      if (linkRetry.size < LINK_RETRY_MAX || linkRetry.has(position.id))
        linkRetry.set(position.id, { failures, retryAt: nowTs + Math.min(LINK_BACKOFF.maxMs, LINK_BACKOFF.baseMs * 2 ** (failures - 1)) });
      continue;
    }
    linkRetry.delete(position.id);
    if (!written) continue;
    result.linked++;
    if (written === 'VERIFIED') result.verified++; else result.mismatched++;
  }
  return result;
}

function outcomeRow(r: any): TradeOutcome {
  return { positionId: r.position_id, decisionId: r.decision_id, strategy: r.strategy, strategyVersion: r.strategy_version, instrument: r.instrument,
    decisionEventId: r.decision_event_id, openedAt: r.opened_at, closedAt: r.closed_at, linkedAt: r.linked_at, settlement: r.settlement,
    netPnl: r.net_pnl, netR: r.net_r, payload: P(r.payload), hash: r.hash };
}

export function tradeOutcomes(limit = 100) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('limit must be an integer from 1 to 500');
  return all<any>('SELECT * FROM ditas_trade_outcomes ORDER BY closed_at DESC, position_id LIMIT ?', limit).map(outcomeRow);
}

/** One outcome record by position, with whether its stored hash still matches its content. */
export function tradeOutcome(positionId: string): { outcome: TradeOutcome; intact: boolean } | null {
  const r = get<any>('SELECT * FROM ditas_trade_outcomes WHERE position_id=?', positionId);
  if (!r) return null;
  return { outcome: outcomeRow(r), intact: hashOf({ ...outcomeRow(r), payload: r.payload }) === r.hash };
}

/**
 * Net R of the most recent ledger-verified, untampered trades of one strategy version, oldest first. Records whose
 * hash no longer matches are excluded, so an altered record can never count as evidence for or against a strategy.
 */
export function verifiedStrategyReturns(strategy: string, version: string, limit = 100): number[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('limit must be an integer from 1 to 1000');
  return all<any>(`SELECT * FROM ditas_trade_outcomes WHERE settlement='VERIFIED' AND strategy=? AND strategy_version=? AND net_r IS NOT NULL
    ORDER BY closed_at DESC, position_id DESC LIMIT ?`, strategy, version, limit)
    .filter((r) => storedContentHash(r) === r.hash && Number.isFinite(r.net_r))
    .map((r) => r.net_r as number).reverse();
}

/**
 * Hash of a stored row's content, from its raw columns. The payload is hashed as stored and never parsed, so a corrupt
 * row cannot throw here; equal to the stored hash exactly when the record is intact.
 */
export function storedContentHash(r: { position_id: string; decision_id: string | null; strategy: string; strategy_version: string | null; instrument: string;
  decision_event_id: string | null; opened_at: number; closed_at: number; linked_at: number; settlement: string; net_pnl: number; net_r: number | null; payload: string }): string {
  return hashOf({ positionId: r.position_id, decisionId: r.decision_id, strategy: r.strategy, strategyVersion: r.strategy_version, instrument: r.instrument,
    decisionEventId: r.decision_event_id, openedAt: r.opened_at, closedAt: r.closed_at, linkedAt: r.linked_at, settlement: r.settlement as SettlementStatus,
    netPnl: r.net_pnl, netR: r.net_r, payload: r.payload });
}

/** Test seam: forget link backoff state (a fresh process starts empty). */
export function resetLinkBackoff() { linkRetry.clear(); }

/** Recompute every record hash; any difference, or a row that cannot be hashed, means it no longer matches what was linked. */
export function verifyTradeOutcomes() {
  const rows = all<any>('SELECT * FROM ditas_trade_outcomes ORDER BY closed_at, position_id');
  const intact = (r: any) => { try { return storedContentHash(r) === r.hash; } catch { return false; } };
  const tampered = rows.filter((r) => !intact(r)).map((r) => r.position_id);
  return { ok: tampered.length === 0, checked: rows.length, tampered };
}

// Decode only inputs used in the review. Earlier v1 outcomes did not record exact ledger units.
const outcomeEvidencePayload = z.object({
  schema: z.literal(TRADE_OUTCOME_SCHEMA),
  settlement: z.object({ status: z.literal('VERIFIED'), issues: z.array(z.string()).length(0),
    ledgerNet: z.number(), ledgerNetUnits: z.number().int().optional(), recordedPnl: z.number() }),
  decision: z.object({ id: z.string(), regime: z.string().nullable() }).nullable(),
  execution: z.object({ entryNotional: z.number().positive(), entrySlippageBps: z.number().nullable(), exitReason: z.string().nullable() }),
  attribution: z.object({
    grossPnl: z.number(), costs: z.number().nonnegative(), netR: z.number().nullable(), maxFavorableR: z.number(),
    costsRemovedEdge: z.boolean(), reachedOneRBeforeStop: z.boolean(), lossBeyondPlannedRisk: z.boolean(),
  }),
  evidence: z.literal('SINGLE_TRADE_DOES_NOT_CHANGE_STRATEGY'),
  tradingAuthority: z.literal(false),
});
type StoredOutcomeEvidence = Parameters<typeof storedContentHash>[0] & { hash: string };

function verifiedOutcomePayload(row: StoredOutcomeEvidence) {
  try {
    if (storedContentHash(row) !== row.hash || !Number.isFinite(row.net_pnl) ||
        (row.net_r !== null && !Number.isFinite(row.net_r))) return null;
    const parsed = outcomeEvidencePayload.safeParse(P<unknown>(row.payload));
    if (!parsed.success) return null;
    const { decision, execution, settlement, attribution } = parsed.data;
    // Older v1 settlements used a notional-scaled rounding tolerance before exact units were recorded.
    const tolerance = settlement.ledgerNetUnits === undefined ? MONEY_TOLERANCE * Math.max(1, execution.entryNotional) : MONEY_TOLERANCE;
    if ((decision && decision.id !== row.decision_id) || row.net_pnl !== settlement.ledgerNet || attribution.netR !== row.net_r ||
        Math.abs(settlement.ledgerNet - settlement.recordedPnl) > tolerance ||
        (settlement.ledgerNetUnits !== undefined && fromUnits(settlement.ledgerNetUnits) !== row.net_pnl)) return null;
    return parsed.data;
  } catch { return null; }
}

/** Review the stored evidence against the original PAPER position. This does not replay fills or the audit chain. */
export function verifiedTradeOutcomeEvidence() {
  const cutoff = Date.now();
  const candidates = all<StoredOutcomeEvidence & { positionPnl: number | null }>(`SELECT t.*, p.realized_pnl AS positionPnl
    FROM ditas_trade_outcomes t LEFT JOIN positions p ON p.id=t.position_id AND p.account=?
      AND p.status='CLOSED' AND p.direction='LONG' AND p.instrument=t.instrument AND p.strategy=t.strategy
      AND p.decision_id IS t.decision_id AND p.opened_at=t.opened_at AND p.closed_at=t.closed_at
    WHERE t.settlement='VERIFIED' ORDER BY t.closed_at, t.position_id`, PAPER_ACCOUNT);
  const trades = candidates.flatMap((row) => {
    if (![row.opened_at, row.closed_at, row.linked_at].every(at => Number.isSafeInteger(at) && at > 0) ||
        row.opened_at > row.closed_at || row.closed_at > row.linked_at || row.linked_at > cutoff) return [];
    const payload = verifiedOutcomePayload(row);
    return payload && row.positionPnl === payload.settlement.recordedPnl ? [{ strategy: row.strategy, strategyVersion: row.strategy_version, netPnl: row.net_pnl,
      netR: row.net_r, payload }] : [];
  });
  return { trades, excludedUntrustedRecords: candidates.length - trades.length };
}

/**
 * Per strategy version, from ledger-verified records only. Review evidence, not a verdict: below MIN_OUTCOME_SAMPLE the
 * status says so, and nothing here promotes, suspends or resizes a strategy.
 */
export function strategyOutcomeSummary() {
  const { trades, excludedUntrustedRecords } = verifiedTradeOutcomeEvidence();
  const groups = new Map<string, typeof trades>();
  for (const trade of trades) {
    const key = J([trade.strategy, trade.strategyVersion]);
    const group = groups.get(key);
    if (group) group.push(trade);
    else groups.set(key, [trade]);
  }
  const strategies = [...groups.values()].map((g) => {
    const rs = g.flatMap((r) => r.netR === null ? [] : [r.netR]);
    const attribution = g.map((r) => r.payload.attribution);
    const n = g.length;
    return {
      strategy: g[0].strategy, strategyVersion: g[0].strategyVersion, verifiedTrades: n,
      wins: g.filter((r) => r.netPnl > 0).length, netPnl: sum(g, (r) => r.netPnl),
      meanNetR: rs.length ? sum(rs, (v) => v) / rs.length : null,
      costsRemovedEdge: attribution.filter((a) => a.costsRemovedEdge).length,
      lossBeyondPlannedRisk: attribution.filter((a) => a.lossBeyondPlannedRisk).length,
      reachedOneRBeforeStop: attribution.filter((a) => a.reachedOneRBeforeStop).length,
      status: n >= MIN_OUTCOME_SAMPLE ? 'REVIEW_EVIDENCE' as const : 'INSUFFICIENT_SAMPLE' as const,
    };
  });
  const mismatched = get<{ n: number }>("SELECT COUNT(*) n FROM ditas_trade_outcomes WHERE settlement='MISMATCH'")!.n;
  return { minimumSample: MIN_OUTCOME_SAMPLE, strategies, mismatchedSettlements: mismatched, excludedUntrustedRecords,
    automaticPromotion: false as const, tradingAuthority: false as const,
    limitations: ['Paper OMS records only.', 'Per-trade attribution is factual; it does not separate a good decision that lost from a poor one.',
      'Summaries are not calibrated probabilities and do not change strategy state.'] };
}
