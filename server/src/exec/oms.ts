import { all, get, run, tx, J, P, inTransaction } from '../db/db.js';
import { uid, iso } from '../core/util.js';
import { market } from '../market/store.js';
import { bookAge, bookFreshForExecution, walkBook, QUALITY_LIMITS } from '../market/quality.js';
import { evaluateRisk } from '../risk/gate.js';
import { currentPolicy, DEFAULT_POLICY, RiskPolicy } from '../risk/policy.js';
import { entryExecutionDenial, issueEntryAuthorization } from './authorization.js';
import { entryDecisionEvidenceDenial } from './decisionEvidence.js';
import { ledger, cashBalance, cashBalanceUnits, openPositions, PAPER_ACCOUNT, type PositionRow } from '../portfolio/ledger.js';
import { journal } from '../journal/journal.js';
import { notify } from '../notify/notify.js';
import { bus } from '../core/bus.js';
import { audit } from '../core/audit.js';
import { getControl, updateControl } from '../core/mode.js';
import { stepExit, newExitState, type ExitState } from '../lab/exits.js';
import { record } from '../core/latency.js';
import type { DecisionReport } from '../decision/engine.js';
import { reportUnprotected, markRecovered, sweepClosedPositions } from './incidents.js';
import { crashpoint } from './crashpoint.js';
import { assertWriteFence, LeaseLostError, type LeaseFence } from '../ops/lease.js';
import { paperSpotCapitalDenial, paperSpotEntryDenial, type SessionEntry } from '../ops/paperSpotEntry.js';
import { classifyEntryScope } from '../ops/tradingMandate.js';
import { canonicalActiveStop, unreconciledPaperOrders } from './recovery.js';
import { isShuttingDown } from '../ops/shutdown.js';
import { recordPaperFill } from './fillEvents.js';
import { PaperBundleIntent, identifyPaperBundle, budgetUnits, lossUnits } from '../choice/bundlePlanner.js';
import { checkedUnits, floorPositiveCashUnits, fromUnits, toUnits } from '../portfolio/money.js';
import { config } from '../config.js';
import { PAPER_STOP_TYPE, UNFILLED_APPROVAL, VENUE } from './paperOrders.js';
export { VENUE };

/**
 * Paper OMS (Part 26 / 32.6). Fills are simulated by walking the LIVE Binance order book
 * (real spread + depth), with configured fees. Venue = 'binance-paper'. No live venue exists.
 */
// Exits and monitoring keep the DEFAULT_POLICY fallback on purpose: a missing policy must never block a protective exit.
// Entries never use it (submitEntry refuses without the exact policy the gate evaluated).
const feeRate = () => (currentPolicy()?.policy ?? DEFAULT_POLICY).feeRate;

export class OmsError extends Error {}
class EntryStateChanged extends Error {}

interface ApprovalOrder {
  id: string;
  status: string;
  client_order_id: string;
  account: string;
  venue: string;
  side: string;
  purpose: string;
  decision_id: string | null;
  instrument: string;
  qty: number;
  limit_price: number | null;
  stop_price: number | null;
  created_at: number;
}

function matchesApproval(order: ApprovalOrder, report: DecisionReport) {
  return order.status === 'PENDING_APPROVAL' && order.account === PAPER_ACCOUNT && order.venue === VENUE &&
    order.purpose === 'ENTRY' && order.side === 'BUY' && report.decision === 'APPROVED_FOR_USER_CONFIRMATION' &&
    order.decision_id === report.id && order.instrument === report.instrumentId &&
    order.client_order_id === `entry-${report.candidateId}`;
}

function readApproval(order: ApprovalOrder, json: string | null): DecisionReport | null {
  try {
    const report = P<DecisionReport | null>(json);
    if (report && matchesApproval(order, report) && typeof report.strategy?.id === 'string' &&
        typeof report.strategy.version === 'string' && typeof report.consensus?.expiresAt === 'string' &&
        Number.isFinite(report.entryRef) && Number.isFinite(report.stopLoss) && Array.isArray(report.takeProfit)) return report;
  } catch { /* Unreadable evidence invalidates this approval. */ }
  return null;
}

/** Recover the pending approval's execution ceilings from its verified decision report. */
function approvalBounds(report: DecisionReport, at: number) {
  if (!report.risk) return null;
  const issued = issueEntryAuthorization(report.risk, { account: PAPER_ACCOUNT, instrumentId: report.instrumentId,
    decisionId: report.id, actor: 'owner', mode: 'APPROVAL', issuedAt: at, expiresAt: Date.parse(report.consensus.expiresAt) });
  if ('reason' in issued || issued.authorization.policyVersion <= 0) return null;
  const { qty, maxCost, limitPrice, policyVersion } = issued.authorization;
  try {
    const maxCostUnits = floorPositiveCashUnits(maxCost);
    return maxCostUnits > 0 ? { qty, maxCostUnits, limitPrice, policyVersion } : null;
  } catch { return null; }
}

function insertOrder(o: { clientOrderId: string; instrument: string; side: 'BUY' | 'SELL'; type: string; qty: number; limit?: number | null; stop?: number | null; status: string; purpose: string; positionId?: string | null; decisionId?: string | null; reject?: string | null; at?: number }) {
  const id = uid('ord'); const t = o.at ?? Date.now(); // `at`: same timestamp as the fill/ledger rows written with it
  run('INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,limit_price,stop_price,status,purpose,position_id,decision_id,reject_reason,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    id, o.clientOrderId, PAPER_ACCOUNT, VENUE, o.instrument, o.side, o.type, o.qty, o.limit ?? null, o.stop ?? null, o.status, o.purpose, o.positionId ?? null, o.decisionId ?? null, o.reject ?? null, t, t);
  return id;
}

// All mutations of an active stop are restricted to the identity minted by this OMS.
const ACTIVE_STOP_SCOPE = "position_id=? AND account=? AND client_order_id=? AND instrument=? AND venue=? AND type=? AND side='SELL' AND purpose='PROTECTIVE_STOP' AND status='ACTIVE'";
const activeStopParams = (p: PositionRow) => [p.id, PAPER_ACCOUNT, `stop-${p.id}`, p.instrument, VENUE, PAPER_STOP_TYPE];

export interface SimFill { price: number; impactBps: number; spreadBps: number | null; bookAgeMs: number | null; quoteAgeMs: number; basis: 'BOOK' | 'BOOK_PARTIAL' | 'QUOTE_BUFFERED' }
type Deferred = (() => void)[];
const floorStep = (q: number, step: number) => (step > 0 ? Number((Math.floor(q / step + 1e-9) * step).toFixed(12)) : q);

/** A quote is usable only when its age is finite, non-negative (not future-dated) and within the execution limit. */
export const quoteAgeOk = (ts: number | undefined, nowTs: number) => { const age = nowTs - Number(ts); return Number.isFinite(age) && age >= 0 && age <= QUALITY_LIMITS.maxExecQuoteAgeMs; };
/** Freshest top-of-book quote for a side; null when missing, non-finite or older than the execution limit. */
function execQuote(instrumentId: string, side: 'BUY' | 'SELL', nowTs: number) {
  const px = market.price(instrumentId); if (!px) return null;
  const ref = side === 'BUY' ? px.ask || px.price : px.bid || px.price;
  const quoteAgeMs = nowTs - px.ts;
  // Fail closed on non-finite or future-dated quotes (negative age), not only stale ones.
  if (!Number.isFinite(ref) || !(ref > 0) || !quoteAgeOk(px.ts, nowTs)) return null;
  return { ref, quoteAgeMs };
}

/**
 * Entry fill: all-or-none against a book no older than QUALITY_LIMITS.maxExecBookAgeMs. The depth walk gives the
 * slippage; the price is anchored to the freshest quote so a book that lags the ticker can never produce a fill
 * better than the current ask.
 */
function simulateEntryFill(instrumentId: string, qty: number, nowTs: number): { fill?: SimFill; reason?: string } {
  const q = execQuote(instrumentId, 'BUY', nowTs);
  if (!q) return { reason: 'NO_FRESH_QUOTE: no price newer than the execution limit' };
  const book = market.deep.get(instrumentId)?.book ?? null; const age = bookAge(book, nowTs);
  if (age == null) return { reason: 'NO_EXECUTABLE_BOOK: order book unavailable' };
  if (age > QUALITY_LIMITS.maxExecBookAgeMs) return { reason: `ORDER_BOOK_STALE: book is ${Math.round(age / 1000)}s old (limit ${Math.round(QUALITY_LIMITS.maxExecBookAgeMs / 1000)}s)` };
  const w = walkBook(book, 'buy', qty);
  if (!w || !w.filledFully) return { reason: 'NO_EXECUTABLE_BOOK: visible depth cannot absorb the order' };
  return { fill: { price: q.ref * (1 + w.slipFrac), impactBps: w.impactBps, spreadBps: w.spreadBps, bookAgeMs: age, quoteAgeMs: q.quoteAgeMs, basis: 'BOOK' } };
}

/**
 * Exit fill. A protective exit must complete, so it never returns "no fill" while a fresh quote exists:
 *  - fresh book that absorbs the size  → depth walk, anchored to the freshest bid;
 *  - fresh book too thin               → absorbed part at its walk price, the rest below the worst visible level;
 *  - book missing or stale             → freshest bid minus the policy's conservative stop-fill buffer.
 * A stale book is never walked: it would price the exit at levels that no longer exist.
 */
/**
 * `consumedQty` is depth already taken by earlier exits in the same pass: this fill is priced from the levels BELOW
 * it (marginal cost of walking consumed+qty minus consumed), so two exits never both fill against the same bids.
 */
function simulateExitFill(instrumentId: string, qty: number, bufferPct: number, nowTs: number, consumedQty = 0): SimFill | null {
  const q = execQuote(instrumentId, 'SELL', nowTs); if (!q) return null;
  const book = market.deep.get(instrumentId)?.book ?? null; const age = bookAge(book, nowTs);
  const haircut = 1 - Math.max(0, bufferPct) / 100;
  if (consumedQty > 0) {
    const all = bookFreshForExecution(book, nowTs) ? walkBook(book, 'sell', consumedQty + qty) : null;
    const prev = all ? walkBook(book, 'sell', consumedQty) : null;
    if (!all?.filledFully || !prev?.filledFully) return { price: q.ref * haircut, impactBps: (1 - haircut) * 1e4, spreadBps: null, bookAgeMs: age, quoteAgeMs: q.quoteAgeMs, basis: 'QUOTE_BUFFERED' };
    const marginal = (all.avgPrice * (consumedQty + qty) - prev.avgPrice * consumedQty) / qty; const slip = Math.max(0, (all.best - marginal) / all.best);
    return { price: q.ref * (1 - slip), impactBps: ((all.mid - marginal) / all.mid) * 1e4, spreadBps: all.spreadBps, bookAgeMs: age, quoteAgeMs: q.quoteAgeMs, basis: 'BOOK' };
  }
  const w = bookFreshForExecution(book, nowTs) ? walkBook(book, 'sell', qty) : null;
  if (w?.filledFully) return { price: q.ref * (1 - w.slipFrac), impactBps: w.impactBps, spreadBps: w.spreadBps, bookAgeMs: age, quoteAgeMs: q.quoteAgeMs, basis: 'BOOK' };
  if (w) {
    const absorbed = q.ref * (1 - w.slipFrac), rest = q.ref * (w.worst / w.best) * haircut;
    const price = (absorbed * w.filledQty + rest * (qty - w.filledQty)) / qty;
    return { price, impactBps: ((q.ref - price) / q.ref) * 1e4, spreadBps: w.spreadBps, bookAgeMs: age, quoteAgeMs: q.quoteAgeMs, basis: 'BOOK_PARTIAL' };
  }
  return { price: q.ref * haircut, impactBps: (1 - haircut) * 1e4, spreadBps: null, bookAgeMs: age, quoteAgeMs: q.quoteAgeMs, basis: 'QUOTE_BUFFERED' };
}

/** Entry submission with Part 29 L5 last-moment validation. */
type EntryResult = { ok: boolean; orderId?: string; positionId?: string; reason?: string };
interface BundleLegReceipt {
  decisionId: string; orderId: string; positionId: string; costUnits: number; plannedLossUnits: number;
}
interface BundleExecutionScope {
  costUnits: number; riskUnits: number; effects: Deferred; receipts: BundleLegReceipt[];
}

export function submitEntry(report: DecisionReport, actor: 'bot' | 'owner', executionTs?: number, fence?: LeaseFence): EntryResult {
  // The one public single-entry path owns its transaction. Bundles use the private same-entry implementation.
  if (inTransaction()) throw new Error('ENTRY_REQUIRES_OWN_TRANSACTION');
  return submitEntryInternal(report, actor, executionTs, fence);
}

function submitEntryInternal(report: DecisionReport, actor: 'bot' | 'owner', executionTs?: number, fence?: LeaseFence,
  bundle?: BundleExecutionScope): EntryResult {
  if (isShuttingDown()) return { ok: false, reason: 'PROCESS_SHUTTING_DOWN' };
  if (report.source === 'MANUAL') return { ok: false, reason: 'MANUAL_ANALYSIS_HAS_NO_ENTRY_AUTHORITY' };
  const t0 = performance.now();
  const s = report;
  const coid = `entry-${report.candidateId}`;
  const existing = get<ApprovalOrder>('SELECT * FROM orders WHERE client_order_id=?', coid);
  if (existing && existing.status !== 'PENDING_APPROVAL') return { ok: false, reason: `DUPLICATE: order ${existing.id} already ${existing.status}` };
  if (existing && (actor !== 'owner' || !matchesApproval(existing, report))) return { ok: false, reason: 'PENDING_APPROVAL_MISMATCH' };
  if (actor === 'owner' && !existing) return { ok: false, reason: 'PENDING_APPROVAL_REQUIRED' };
  const ctl = getControl();
  if (actor === 'bot' && report.decision !== 'PAPER_TRADE') return { ok: false, reason: `decision ${report.decision} does not permit automatic entry` };
  if (actor === 'bot' && ctl.mode !== 'PAPER') return { ok: false, reason: `mode ${ctl.mode} does not permit automatic paper entries` };
  const outcome = (() => {
    crashpoint('entry.preTx');
    try { return tx(() => {
      assertWriteFence(fence);
      if (isShuttingDown()) return { conflict: 'PROCESS_SHUTTING_DOWN' };
      // Check current order state and run the canonical risk gate under the same SQLite write lock as the fill.
      const current = get<ApprovalOrder>('SELECT * FROM orders WHERE client_order_id=?', coid);
      if (existing && (!current || current.id !== existing.id || !matchesApproval(current, report) ||
        !get(`SELECT 1 FROM orders WHERE id=? AND ${UNFILLED_APPROVAL}`, current.id))) {
        throw new EntryStateChanged();
      }
      if (!existing && current) return { conflict: `DUPLICATE: order ${current.id} already ${current.status}` };
      const authority = getControl();
      if (actor === 'bot' && authority.mode !== 'PAPER') return { reason: 'LAST_MOMENT_MODE_CHANGED: automatic entry requires PAPER mode' };
      const nowTs = executionTs ?? Date.now();
      const denial = sessionDenial(nowTs, current);
      if (denial) return { conflict: denial };
      const expiresAt = Date.parse(report.consensus?.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= nowTs) return { reason: 'CONSENSUS_EXPIRED: re-evaluate from fresh data' };
      const evidenceDenial = entryDecisionEvidenceDenial(report, nowTs);
      if (evidenceDenial) return { conflict: evidenceDenial };
      const bounds = current ? approvalBounds(report, nowTs) : null;
      // Older orders have no stored limit price. Their verified report still supplies a mandatory limit.
      if (current && (!bounds || current.qty !== bounds.qty || current.stop_price !== report.stopLoss ||
          (current.limit_price !== null && current.limit_price !== bounds.limitPrice))) {
        return { conflict: 'APPROVAL_BOUNDS_UNVERIFIED: re-evaluate before approving this entry' };
      }
      // Last-moment revalidation: fresh risk evaluation on current data
      const proposal = { instrumentId: s.instrumentId, strategyId: s.strategy.id, strategyVersion: s.strategy.version, side: 'buy' as const, entryPrice: s.entryRef, stopPrice: s.stopLoss, idempotencyKey: coid, traceId: s.traceId };
      const fresh = evaluateRisk({ ...proposal, ...(bundle ? { reduction: {
        maxCost: fromUnits(bundle.costUnits), maxLoss: fromUnits(bundle.riskUnits),
      } } : {}) }, nowTs);
      if (bounds && bounds.policyVersion !== fresh.policyVersion) {
        return { reason: 'APPROVAL_POLICY_VERSION_CHANGED: re-evaluate under the current risk policy' };
      }
      const allowed = fresh.decision === 'ALLOW' || (fresh.decision === 'NEEDS_REVIEW' && actor === 'owner');
      if (!allowed || !fresh.sizing) return { reason: `LAST_MOMENT_RISK_${fresh.decision}: ${fresh.reasonCodes.join('; ')}` };
      // Bind the gate decision to this exact order before touching the book; nothing below can widen it.
      const issued = issueEntryAuthorization(fresh, { account: PAPER_ACCOUNT, instrumentId: s.instrumentId, decisionId: s.id,
        actor, mode: authority.mode, issuedAt: nowTs, expiresAt });
      if ('reason' in issued) return { reason: issued.reason };
      const authorization = issued.authorization;
      // The entry is priced with the exact policy the gate evaluated. No default may stand in for a missing or changed one.
      const pv = currentPolicy();
      if (!pv) return { reason: 'POLICY_UNAVAILABLE: no accepted risk policy at execution' };
      if (pv.version !== authorization.policyVersion) return { reason: `POLICY_VERSION_MISMATCH: authorized v${authorization.policyVersion}, current v${pv.version}` };
      const parsedPolicy = RiskPolicy.safeParse(pv.policy);
      if (!parsedPolicy.success) return { reason: 'POLICY_INVALID: stored risk policy fails validation' };
      const pol = parsedPolicy.data;
      const qty = authorization.qty;
      if (bounds && qty > bounds.qty) return { reason: 'APPROVAL_QTY_EXCEEDED: re-evaluate before approving a larger entry' };
      const sim = simulateEntryFill(s.instrumentId, qty, nowTs);
      if (!sim.fill) return { reason: sim.reason! };
      const fill = sim.fill;
      if (bounds && fill.price > bounds.limitPrice) return { reason: 'APPROVAL_PRICE_EXCEEDED: re-evaluate before approving a higher entry price' };
      if (fill.impactBps > pol.maxSlippageBps) return { reason: `SLIPPAGE ${fill.impactBps.toFixed(1)}bps at submission` };
      if (fill.price <= s.stopLoss) return { reason: 'PRICE_THROUGH_STOP' };
      if (s.takeProfit.some((t) => !Number.isFinite(t?.price) || !Number.isFinite(t?.fraction) || t.fraction <= 0) ||
          s.takeProfit.reduce((total, target) => total + target.fraction, 0) > 1 + 1e-9) return { reason: 'INVALID_TARGETS' };
      if (s.takeProfit.some((t) => t.price <= fill.price)) return { reason: 'PRICE_THROUGH_TARGET: fill would be at or above a take-profit level' };
      const notional = fill.price * qty;
      if (!Number.isFinite(notional) || notional > fresh.sizing.maxNotional + 1e-9) {
        return { reason: `POSITION_NOTIONAL_LIMIT: fill ${notional.toFixed(2)}, limit ${fresh.sizing.maxNotional.toFixed(2)}` };
      }
      // The canonical risk gate sized against a conservative entry. Defend that invariant again
      // using the actual depth-walk fill before writing any order, position or financial ledger row.
      const worstStopFill = fresh.sizing.conservativeStopFill;
      const actualPlannedMaxLoss = qty * (fill.price - worstStopFill + pol.feeRate * (fill.price + worstStopFill));
      if (!Number.isFinite(actualPlannedMaxLoss) || actualPlannedMaxLoss <= 0 ||
          actualPlannedMaxLoss > fresh.sizing.riskBudget + 1e-9) {
        return { reason: 'EXECUTED_TRADE_RISK_LIMIT: depth-walk fill exceeds the per-trade loss budget' };
      }
      if (actualPlannedMaxLoss > fresh.sizing.remainingOpenRisk + 1e-9) {
        return { reason: 'EXECUTED_AGGREGATE_RISK_LIMIT: depth-walk fill exceeds the account risk budget' };
      }
      const fee = notional * pol.feeRate;
      // Match the two separate canonical ledger writes exactly; rounding their
      // combined floating-point value can understate the debit by a cash unit.
      let costUnits: number, availableUnits: number;
      try {
        costUnits = checkedUnits(toUnits(notional) + toUnits(fee));
        availableUnits = cashBalanceUnits(PAPER_ACCOUNT);
      } catch {
        return { reason: 'CASH_UNITS_UNVERIFIED' };
      }
      if (bounds && costUnits > bounds.maxCostUnits) return { reason: 'APPROVAL_COST_EXCEEDED: re-evaluate before approving a higher entry cost' };
      if (costUnits <= 0 || availableUnits < costUnits)
        return { reason: 'INSUFFICIENT_CASH: exact BUY and FEE debits exceed available units' };
      if (bundle) {
        // No bundle entry unless this entire quantity has fresh executable exit depth now.
        const book = market.deep.get(s.instrumentId)?.book;
        if (!bookFreshForExecution(book, nowTs) || !walkBook(book, 'sell', qty)?.filledFully)
          return { reason: 'BUNDLE_EXIT_DEPTH_UNVERIFIED' };
        // Sum the exact amounts that the canonical ledger will debit, not rounded UI sizing.
        if (costUnits > bundle.costUnits || lossUnits(actualPlannedMaxLoss) > bundle.riskUnits)
          return { reason: 'BUNDLE_ALLOCATION_EXCEEDED' };
      }
      const unauthorized = entryExecutionDenial(authorization, { account: PAPER_ACCOUNT, instrumentId: s.instrumentId, side: 'buy',
        mode: getControl().mode, qty, price: fill.price, fee, policyVersion: currentPolicy()?.version ?? null, nowTs });
      if (unauthorized) return { reason: unauthorized };
      const R = fill.price - s.stopLoss;
      const tgts = s.takeProfit.map((t) => ({ r: (t.price - fill.price) / R, fraction: t.fraction }));
      const st = newExitState(fill.price, s.stopLoss, qty, tgts, null, 0);
      const posId = uid('pos');
      const strat = s.strategy.id;
      const maxHoldMs = (strat === 'range_reversion' ? 24 : strat === 'trend_pullback' ? 48 : 72) * 3600_000;
      const trailAfterR = strat === 'trend_pullback' ? 1 : strat === 'donchian_breakout' ? 1.5 : null;
      const cash = fromUnits(availableUnits);
      const total = notional + fee;
      if (!Number.isFinite(total) || !Number.isFinite(cash) || total > cash + 1e-9) {
        return { reason: `INSUFFICIENT_CASH: need ${total.toFixed(2)}, have ${cash.toFixed(2)}` };
      }
      // The owner's session mandate caps total open cost basis, checked against the actual fill under this lock.
      const capital = paperSpotCapitalDenial(costUnits, nowTs);
      if (capital) return { reason: capital };
      const oid = existing ? existing.id : insertOrder({ clientOrderId: coid, instrument: s.instrumentId, side: 'BUY', type: 'MARKET', qty, status: 'NEW', purpose: 'ENTRY', decisionId: s.id, at: nowTs });
      run("UPDATE orders SET status='FILLED', qty=?, filled_qty=?, avg_price=?, fees=?, position_id=?, updated_at=? WHERE id=?", qty, qty, fill.price, fee, posId, nowTs, oid);
      crashpoint('entry.order');
      const fillId = uid('fil');
      run('INSERT INTO fills(id,order_id,qty,price,fee,liquidity,ts) VALUES (?,?,?,?,?,?,?)', fillId, oid, qty, fill.price, fee, 'TAKER', nowTs);
      crashpoint('entry.fill');
      run('INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,realized_pnl,fees,max_hold_ms,decision_id,planned_risk) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        posId, PAPER_ACCOUNT, s.instrumentId, s.market, 'LONG', strat, qty, fill.price, s.stopLoss, s.stopLoss, J({ qtyInit: qty, trailAfterR, targets: st.targets, lastPx: fill.price }), 'OPEN', nowTs, -fee, fee, maxHoldMs, s.id, actualPlannedMaxLoss);
      crashpoint('entry.position');
      // Protective stop: paper venue has no exchange-native stop; OMS monitors it. Recorded explicitly.
      insertOrder({ clientOrderId: `stop-${posId}`, instrument: s.instrumentId, side: 'SELL', type: PAPER_STOP_TYPE, qty, stop: s.stopLoss, status: 'ACTIVE', purpose: 'PROTECTIVE_STOP', positionId: posId, at: nowTs });
      crashpoint('entry.stop');
      ledger(PAPER_ACCOUNT, 'BUY', -notional, oid, `${s.asset} entry`, nowTs);
      crashpoint('entry.buy');
      ledger(PAPER_ACCOUNT, 'FEE', -fee, oid, 'entry fee', nowTs);
      recordPaperFill({ fillId, orderId: oid, positionId: posId, instrumentId: s.instrumentId, decisionId: s.id,
        side: 'BUY', qty, price: fill.price, fee, impactBps: fill.impactBps, at: nowTs, closed: false, strategy: strat,
        netPnlAfterFill: -fee, policyVersion: fresh.policyVersion, report });
      crashpoint('entry.precommit');
      assertWriteFence(fence);
      return { orderId: oid, posId, qty, fill, fee, fresh, strat, costUnits, plannedMaxLoss: actualPlannedMaxLoss };
    }); } catch (e: any) {
      if (e instanceof EntryStateChanged) return { conflict: 'ORDER_STATE_CHANGED: entry order changed before submission' };
      // UNIQUE(client_order_id) is the last line of defence against a concurrent duplicate submission.
      if (/UNIQUE|constraint/i.test(String(e?.message))) return { conflict: `DUPLICATE: entry ${coid} was already submitted` };
      throw e;
    }
  })();
  if ('conflict' in outcome) return { ok: false, reason: outcome.conflict };
  if (outcome.reason !== undefined) return bundle ? { ok: false, reason: outcome.reason } : reject(outcome.reason);
  const { orderId, posId, qty, fill, fee, fresh, strat, costUnits, plannedMaxLoss } = outcome;
  const afterCommit = () => {
    crashpoint('entry.committed');
    record('oms.submit', performance.now() - t0);
    journal('FILL', `BUY ${qty} ${s.asset} @ ${fill.price.toPrecision(6)} (${strat}) — stop ${s.stopLoss.toPrecision(6)}, slippage ${fill.impactBps.toFixed(1)}bps`, posId, { decisionId: s.id, fill, fee, risk: fresh, actor });
    notify('INFO', `Paper entry: ${s.asset}`, `${qty} @ ${fill.price.toPrecision(6)}, stop ${s.stopLoss.toPrecision(6)}, planned max loss $${plannedMaxLoss}`, 'oms');
    bus.publish('order', { orderId, positionId: posId, status: 'FILLED' }); bus.publish('position', { positionId: posId });
  };
  if (bundle) {
    bundle.receipts.push({ decisionId: s.id, orderId, positionId: posId,
      costUnits, plannedLossUnits: lossUnits(plannedMaxLoss) });
    bundle.effects.push(afterCommit);
  } else afterCommit();
  return { ok: true, orderId, positionId: posId };

  function sessionDenial(at: number, order?: ApprovalOrder) {
    if (isShuttingDown()) return 'PROCESS_SHUTTING_DOWN';
    return paperSpotEntryDenial(fence ?? null, at, entryEvidenceAt(report, at, order?.created_at), sessionEntry(report));
  }

  function reject(reason: string) {
    const recorded = tx(() => {
      assertWriteFence(fence);
      const denial = sessionDenial(Date.now(), existing);
      if (denial) return denial;
      if (existing) {
        const changed = run(`UPDATE orders SET status='REJECTED', reject_reason=?, updated_at=? WHERE id=? AND ${UNFILLED_APPROVAL}`, reason, Date.now(), existing.id);
        return Number(changed.changes) === 1;
      }
      if (get('SELECT 1 FROM orders WHERE client_order_id=?', coid)) return false;
      insertOrder({ clientOrderId: coid, instrument: s.instrumentId, side: 'BUY', type: 'MARKET', qty: 0, status: 'REJECTED', purpose: 'ENTRY', decisionId: s.id, reject: reason });
      return true;
    });
    if (typeof recorded === 'string') return { ok: false, reason: recorded };
    if (!recorded) return { ok: false, reason: 'ORDER_STATE_CHANGED: entry order changed before rejection' };
    journal('ORDER', `Entry rejected for ${s.asset}: ${reason}`, s.id);
    bus.publish('order', { status: 'REJECTED', reason });
    return { ok: false, reason };
  }
}

export interface PaperBundleReceipt {
  bundleId: string; thesisId: string; capitalUnits: number; riskUnits: number;
  costUnits: number; plannedLossUnits: number; legs: BundleLegReceipt[];
}
type PaperBundleResult = { ok: true; replayed: boolean; receipt: PaperBundleReceipt } | { ok: false; reason: string };
class BundleDenied extends Error {}

/** Read exact, committed receipt links; the order/position/ledger tables remain the financial authorities. */
function committedBundle(bundleId: string, intentHash: string, plan: PaperBundleIntent): PaperBundleReceipt | null {
  const row = get<{ thesis_id: string; intent_hash: string; capital_units: number; risk_units: number;
    cost_units: number; planned_loss_units: number }>('SELECT * FROM paper_bundle_receipts WHERE bundle_id=?', bundleId);
  if (!row) return null;
  if (row.intent_hash !== intentHash || row.thesis_id !== plan.thesisId) throw new BundleDenied('BUNDLE_INTENT_CONFLICT');
  const legs = all<BundleLegReceipt>(`SELECT decision_id AS decisionId, order_id AS orderId, position_id AS positionId,
    cost_units AS costUnits, planned_loss_units AS plannedLossUnits FROM paper_bundle_legs WHERE bundle_id=? ORDER BY ordinal`, bundleId);
  const positiveUnits = (value: number) => Number.isSafeInteger(value) && value > 0;
  if (legs.length !== plan.decisionIds.length || ![row.capital_units, row.risk_units, row.cost_units, row.planned_loss_units].every(positiveUnits) ||
      row.capital_units > plan.capitalUnits || row.risk_units > plan.riskUnits ||
      row.cost_units > row.capital_units || row.planned_loss_units > row.risk_units ||
      legs.reduce((n, l) => n + l.costUnits, 0) !== row.cost_units ||
      legs.reduce((n, l) => n + l.plannedLossUnits, 0) !== row.planned_loss_units ||
      legs.some((l, i) => l.decisionId !== plan.decisionIds[i] || ![l.costUnits, l.plannedLossUnits].every(positiveUnits)))
    throw new Error('BUNDLE_RECEIPT_INTEGRITY');
  for (const leg of legs) {
    const settled = get<{ filled_qty: number; avg_price: number; fees: number; planned_risk: number }>(
      `SELECT o.filled_qty,o.avg_price,o.fees,p.planned_risk FROM orders o JOIN positions p ON p.id=o.position_id
       WHERE o.id=? AND p.id=? AND o.decision_id=? AND p.decision_id=? AND o.account=? AND p.account=?
       AND o.venue=? AND o.side='BUY' AND o.purpose='ENTRY' AND o.status='FILLED' AND o.instrument=p.instrument`,
      leg.orderId, leg.positionId, leg.decisionId, leg.decisionId, PAPER_ACCOUNT, PAPER_ACCOUNT, VENUE);
    if (!settled || toUnits(settled.filled_qty * settled.avg_price) + toUnits(settled.fees) !== leg.costUnits ||
        lossUnits(settled.planned_risk) !== leg.plannedLossUnits) throw new Error('BUNDLE_RECEIPT_INTEGRITY');
    // The PAPER adapter books one full entry fill and its two cash-debit rows atomically.
    const fills = all<{ qty: number; price: number; fee: number }>('SELECT qty,price,fee FROM fills WHERE order_id=?', leg.orderId);
    const debits = all<{ kind: string; amount_units: number }>('SELECT kind,amount_units FROM ledger_entries WHERE ref=? AND account=?',
      leg.orderId, PAPER_ACCOUNT);
    if (fills.length !== 1 || fills[0].qty !== settled.filled_qty || fills[0].price !== settled.avg_price ||
        fills[0].fee !== settled.fees || debits.length !== 2 ||
        debits.filter(d => d.kind === 'BUY' && d.amount_units === -toUnits(settled.filled_qty * settled.avg_price)).length !== 1 ||
        debits.filter(d => d.kind === 'FEE' && d.amount_units === -toUnits(settled.fees)).length !== 1)
      throw new Error('BUNDLE_RECEIPT_INTEGRITY');
  }
  return { bundleId, thesisId: row.thesis_id, capitalUnits: row.capital_units, riskUnits: row.risk_units,
    costUnits: row.cost_units, plannedLossUnits: row.planned_loss_units, legs };
}

/**
 * Atomic, same-snapshot PAPER spot bundle. Only explicit server-side thesis plans, never a route or LLM tool.
 * The incumbent SQLite financial writer holds the reservation lock until every leg has either settled or rolled
 * back. There is no asynchronous reservation or external venue claim in this build. Existing scanner singles
 * retain their behavior until a qualified shared-thesis producer is available.
 */
export function submitPaperBundle(input: PaperBundleIntent, fence?: LeaseFence): PaperBundleResult {
  if (inTransaction()) throw new Error('BUNDLE_REQUIRES_OWN_TRANSACTION');
  const parsed = PaperBundleIntent.safeParse(input);
  if (!parsed.success) return { ok: false, reason: 'INVALID_BUNDLE_INTENT' };
  const plan = parsed.data, { bundleId, intentHash } = identifyPaperBundle(plan);
  const effects: Deferred = [], receipts: BundleLegReceipt[] = [];
  let result: PaperBundleResult;
  try {
    result = tx(() => {
      assertWriteFence(fence);
      const prior = committedBundle(bundleId, intentHash, plan);
      if (prior) return { ok: true, replayed: true, receipt: prior };
      const nowTs = Date.now();
      if (isShuttingDown() || getControl().mode !== 'PAPER' || (!config.offline && !fence))
        throw new BundleDenied('BUNDLE_PAPER_AUTHORITY_REQUIRED');
      if (plan.expiresAt <= nowTs) throw new BundleDenied('BUNDLE_EXPIRED');
      const reports = plan.decisionIds.map(id => {
        const row = get<{ report: string; decision: string; candidate_id: string; instrument: string; created_at: number }>(
          'SELECT report,decision,candidate_id,instrument,created_at FROM decisions WHERE id=?', id);
        let report: DecisionReport | null = null;
        try { if (row) report = P<DecisionReport>(row.report); } catch { /* Unusable evidence is denied. */ }
        if (!row || !report || report.id !== id || report.candidateId !== row.candidate_id ||
            report.instrumentId !== row.instrument || report.source !== undefined || row.decision !== 'PAPER_TRADE' ||
            report.decision !== 'PAPER_TRADE' || report.direction !== 'LONG' || report.risk?.decision !== 'ALLOW' ||
            !report.strategy?.id || !report.strategy.version || !Array.isArray(report.takeProfit) ||
            classifyEntryScope(report) !== 'BINANCE_SPOT' ||
            !Number.isSafeInteger(row.created_at) || row.created_at > nowTs ||
            !Number.isFinite(Date.parse(report.createdAt)) || Date.parse(report.createdAt) > nowTs ||
            report.scanCheckpoint?.version !== 1 ||
            !Number.isSafeInteger(report.scanCheckpoint.expiresAt) || report.scanCheckpoint.expiresAt <= nowTs ||
            !Number.isFinite(Date.parse(report.consensus?.expiresAt)) || Date.parse(report.consensus.expiresAt) <= nowTs)
          throw new BundleDenied('BUNDLE_DECISION_INVALID_OR_EXPIRED');
        // Reject source-candle supersession, even inside an otherwise unexpired consensus window.
        const candle = market.deep.get(report.instrumentId)?.engines['1h'].last?.t;
        if (candle === undefined || report.scanCheckpoint.key !== `${report.instrumentId}:${report.strategy.id}:${candle}`)
          throw new BundleDenied('BUNDLE_DECISION_SUPERSEDED');
        return report;
      });
      if (new Set(reports.map(r => r.instrumentId)).size !== reports.length ||
          new Set(reports.map(r => r.candidateId)).size !== reports.length)
        throw new BundleDenied('BUNDLE_DUPLICATE_INSTRUMENT_OR_CANDIDATE');
      // One bundle cannot multiply the accepted per-trade risk budget by its number of legs. Derive the
      // current (including adaptive) allowance from the canonical gate, not from caller estimates.
      const first = reports[0];
      const sizing = evaluateRisk({ instrumentId: first.instrumentId, strategyId: first.strategy.id,
        strategyVersion: first.strategy.version, side: 'buy', entryPrice: first.entryRef, stopPrice: first.stopLoss,
        idempotencyKey: `entry-${first.candidateId}`, traceId: first.traceId }, nowTs).sizing;
      if (!sizing || ![sizing.riskBudget, sizing.remainingOpenRisk].every(x => Number.isFinite(x) && x > 0))
        throw new BundleDenied('BUNDLE_RISK_BUDGET_UNAVAILABLE');
      const riskUnits = Math.min(plan.riskUnits, budgetUnits(Math.min(sizing.riskBudget, sizing.remainingOpenRisk)));
      const capitalUnits = Math.min(plan.capitalUnits, budgetUnits(cashBalance()));
      const scope: BundleExecutionScope = {
        riskUnits: Math.floor(riskUnits / reports.length), costUnits: Math.floor(capitalUnits / reports.length),
        receipts, effects,
      };
      if (scope.riskUnits <= 0 || scope.costUnits <= 0) throw new BundleDenied('BUNDLE_BUDGET_EXHAUSTED');
      for (const report of reports) {
        // All legs re-enter the existing OMS under the same write lock. The previous legs' ledger,
        // positions and risk exposure are already visible to the gate, but are not yet committed.
        const leg = submitEntryInternal(report, 'bot', undefined, fence, scope);
        if (!leg.ok) throw new BundleDenied(leg.reason ?? 'BUNDLE_LEG_DENIED');
      }
      const costUnits = receipts.reduce((sum, r) => sum + r.costUnits, 0);
      const plannedLossUnits = receipts.reduce((sum, r) => sum + r.plannedLossUnits, 0);
      if (receipts.length !== reports.length || costUnits > capitalUnits || plannedLossUnits > riskUnits ||
          !Number.isSafeInteger(costUnits) || !Number.isSafeInteger(plannedLossUnits))
        throw new BundleDenied('BUNDLE_AGGREGATE_LIMIT');
      const commitAt = Date.now();
      if (commitAt < nowTs || commitAt >= plan.expiresAt || reports.some(r =>
          Date.parse(r.consensus.expiresAt) <= commitAt || r.scanCheckpoint!.expiresAt <= commitAt))
        throw new BundleDenied('BUNDLE_EXPIRED_BEFORE_COMMIT');
      if (isShuttingDown() || getControl().mode !== 'PAPER') throw new BundleDenied('BUNDLE_PAPER_AUTHORITY_CHANGED');
      for (const report of reports) {
        const denial = paperSpotEntryDenial(fence ?? null, commitAt, entryEvidenceAt(report, commitAt), sessionEntry(report));
        if (denial) throw new BundleDenied(denial);
        if (!quoteAgeOk(market.price(report.instrumentId)?.ts, commitAt) ||
            !bookFreshForExecution(market.deep.get(report.instrumentId)?.book, commitAt))
          throw new BundleDenied('BUNDLE_MARKET_EXPIRED_BEFORE_COMMIT');
      }
      const receipt = { bundleId, thesisId: plan.thesisId, capitalUnits, riskUnits, costUnits, plannedLossUnits, legs: receipts };
      run(`INSERT INTO paper_bundle_receipts(bundle_id,thesis_id,intent_hash,created_at,intent_json,
        capital_units,risk_units,cost_units,planned_loss_units) VALUES (?,?,?,?,?,?,?,?,?)`,
        bundleId, plan.thesisId, intentHash, nowTs, J(plan), capitalUnits, riskUnits, costUnits, plannedLossUnits);
      receipts.forEach((leg, i) => run(`INSERT INTO paper_bundle_legs(bundle_id,ordinal,decision_id,order_id,position_id,
        cost_units,planned_loss_units) VALUES (?,?,?,?,?,?,?)`,
        bundleId, i, leg.decisionId, leg.orderId, leg.positionId, leg.costUnits, leg.plannedLossUnits));
      audit('oms', 'paper.bundle.committed.v1', receipt);
      assertWriteFence(fence);
      return { ok: true, replayed: false, receipt };
    });
  } catch (error) {
    if (error instanceof BundleDenied) return { ok: false, reason: error.message };
    throw error;
  }
  // Only the actual outer commit can release notifications and the original postcommit crashpoint.
  if (result.ok && !result.replayed) for (const effect of effects) effect();
  return result;
}

function entryEvidenceAt(report: DecisionReport, at: number, approvalAt = at) {
  const decisionAt = Date.parse(report.createdAt);
  return decisionAt <= at && approvalAt <= at ? Math.min(decisionAt, approvalAt) : NaN;
}

/** The market scope and strategy version an entry would trade, for the session mandate check. */
function sessionEntry(report: DecisionReport): SessionEntry {
  return { scope: classifyEntryScope(report), strategy: report.strategy };
}

/** APPROVAL mode: queue a pending order for the owner. */
export function queueForApproval(report: DecisionReport, fence?: LeaseFence) {
  if (isShuttingDown() || report.source === 'MANUAL') return null;
  const coid = `entry-${report.candidateId}`;
  if (report.decision !== 'APPROVED_FOR_USER_CONFIRMATION') return null;
  const id = tx(() => {
    assertWriteFence(fence);
    const nowTs = Date.now();
    if (isShuttingDown() || paperSpotEntryDenial(fence ?? null, nowTs, entryEvidenceAt(report, nowTs), sessionEntry(report))) return null;
    const { mode, emergency, pausedNewOrders } = getControl();
    if (emergency || pausedNewOrders || (mode !== 'PAPER' && mode !== 'APPROVAL')) return null;
    if (unreconciledPaperOrders() || entryDecisionEvidenceDenial(report, nowTs)) return null;
    const bounds = approvalBounds(report, nowTs);
    if (!bounds || bounds.policyVersion !== currentPolicy()?.version) return null;
    if (get('SELECT 1 FROM orders WHERE client_order_id=?', coid)) return null;
    return insertOrder({ clientOrderId: coid, instrument: report.instrumentId, side: 'BUY', type: 'MARKET', qty: bounds.qty,
      limit: bounds.limitPrice, stop: report.stopLoss, status: 'PENDING_APPROVAL', purpose: 'ENTRY', decisionId: report.id, at: nowTs });
  });
  if (!id) return null;
  notify('WARNING', `Approval requested: ${report.asset}`, `${report.strategy.id} · score ${report.opportunity.score} · expires ${report.consensus.expiresAt}`, 'oms');
  bus.publish('order', { orderId: id, status: 'PENDING_APPROVAL' });
  return id;
}
export function decideApproval(orderId: string, approve: boolean, fence?: LeaseFence) {
  const o = get<ApprovalOrder>("SELECT * FROM orders WHERE id=? AND account=? AND venue=? AND purpose='ENTRY' AND side='BUY'", orderId, PAPER_ACCOUNT, VENUE);
  if (!o || o.status !== 'PENDING_APPROVAL') throw new OmsError('order is not pending approval');
  audit('owner', approve ? 'order.approve' : 'order.reject', { orderId });
  if (!approve) {
    const changed = run(`UPDATE orders SET status='CANCELLED', reject_reason='rejected by owner', updated_at=? WHERE id=? AND ${UNFILLED_APPROVAL}`, Date.now(), orderId);
    if (Number(changed.changes) !== 1) return { ok: false, reason: 'ORDER_STATE_CHANGED: entry is no longer pending approval' };
    journal('INTERVENTION', `Owner rejected entry ${o.instrument}`, orderId);
    return { ok: true };
  }
  const rep = readApproval(o, get<{ report: string }>('SELECT report FROM decisions WHERE id=?', o.decision_id)?.report ?? null);
  if (!rep) throw new OmsError('approval evidence is missing or invalid');
  return submitEntry(rep, 'owner', undefined, fence);
}
export function expireApprovals(fence?: LeaseFence) {
  tx(() => {
    assertWriteFence(fence);
    const now = Date.now();
    const pending = all<ApprovalOrder & { report: string | null }>(
      "SELECT o.*,d.report FROM orders o LEFT JOIN decisions d ON d.id=o.decision_id WHERE o.account=? AND o.venue=? AND o.status='PENDING_APPROVAL'",
      PAPER_ACCOUNT, VENUE,
    );
    for (const order of pending) {
      const report = readApproval(order, order.report);
      const expiresAt = report ? Date.parse(report.consensus.expiresAt) : NaN;
      if (Number.isFinite(expiresAt) && expiresAt > now) continue;
      const reason = Number.isFinite(expiresAt) ? 'consensus validity window elapsed' : 'approval evidence is missing or invalid';
      run(`UPDATE orders SET status='EXPIRED', reject_reason=?, updated_at=? WHERE id=? AND ${UNFILLED_APPROVAL}`, reason, now, order.id);
    }
  });
}

class ExitUnavailable extends Error {}
/** Another writer changed the position after this pass read it; the pass is skipped and re-evaluated next tick. */
class StaleSnapshot extends Error {}

function readProtectionMetadata(targets: string) {
  try {
    const metadata = P<{
      qtyInit: number;
      targets: ExitState['targets'];
      trailAfterR?: number | null;
      lastPx?: number | null;
    } | null>(targets);
    if (metadata && Number.isFinite(metadata.qtyInit) && metadata.qtyInit > 0 &&
        (metadata.trailAfterR == null || (Number.isFinite(metadata.trailAfterR) && metadata.trailAfterR >= 0)) &&
        (metadata.lastPx == null || (Number.isFinite(metadata.lastPx) && metadata.lastPx > 0)) &&
        Array.isArray(metadata.targets) && metadata.targets.every((target) => target &&
          Number.isFinite(target.price) && target.price > 0 &&
          Number.isFinite(target.fraction) && target.fraction > 0 && target.fraction <= 1 &&
          typeof target.done === 'boolean')) return metadata;
  } catch { /* Report the validation failure without including raw stored content. */ }
  throw new Error('invalid stored position exit metadata');
}

/**
 * Position monitoring (Part 17.4/26.4). Uses the shared exit capsule on successive bid snapshots. The exit state
 * (targets hit, trailed stop) and the fills it implies are committed in ONE transaction: if any fill cannot be
 * executed nothing is persisted, so a target is never marked done without its quantity being sold.
 */
export function monitorPositions(checkTs?: number, fence?: LeaseFence) {
  const pol = currentPolicy()?.policy ?? DEFAULT_POLICY;
  sweepClosedPositions(checkTs ?? Date.now(), fence);
  const consumedByInstrument = new Map<string, number>();
  for (const p of openPositions()) {
    const nowTs = checkTs ?? Date.now();
    if (p.direction !== 'LONG') { reportUnprotected(p, 'unsupported position direction for PAPER spot', nowTs, fence); continue; }
    const previouslyConsumed = consumedByInstrument.get(p.instrument) ?? 0;
    let consumed = previouslyConsumed;
    const px = market.price(p.instrument);
    if (!px || !quoteAgeOk(px.ts, nowTs)) { reportUnprotected(p, 'stale, future-dated or missing price — stop cannot be evaluated', nowTs, fence); continue; }
    try {
      const meta = readProtectionMetadata(p.targets);
      const st: ExitState = { entry: p.entry_price, stop: p.stop_price, initialStop: p.initial_stop, qtyLeft: p.qty, qtyInit: meta.qtyInit, targets: meta.targets, trailAfterR: meta.trailAfterR ?? null, barsHeld: 0, maxHoldBars: Infinity, mfe: p.mfe, mae: p.mae };
      const last = meta.lastPx ?? p.entry_price; const bid = px.bid || px.price;
      const doneBefore = meta.targets.map((target) => target.done);
      const fills = stepExit(st, { o: last, h: Math.max(last, bid), l: Math.min(last, bid), c: bid }, 0, false);
      if (st.qtyLeft > 1e-12 && p.max_hold_ms && nowTs - p.opened_at >= p.max_hold_ms) { fills.push({ reason: 'TIME', price: bid, qty: st.qtyLeft }); st.qtyLeft = 0; }
      meta.targets = st.targets; meta.lastPx = bid;
      const after: Deferred = [];
      // Each applyExit walks the same book snapshot, so check that the book absorbs the COMBINED exit size first;
      // otherwise two targets hit in one pass could each "fill" against depth that exists only once.
      const exitQty = fills.reduce((sum, f) => sum + f.qty, 0);
      if (exitQty > 0) {
        const book = market.deep.get(p.instrument)?.book ?? null;
        if (!bookFreshForExecution(book, nowTs) || !walkBook(book!, 'sell', previouslyConsumed + Math.min(exitQty, p.qty))?.filledFully) throw new ExitUnavailable();
      }
      crashpoint('monitor.preTx');
      tx(() => {
        assertWriteFence(fence);
        // The SQLite writer lock can take time to acquire. Age the quote and fill depth at execution.
        const executionTs = checkTs ?? Date.now();
        if (!quoteAgeOk(px.ts, executionTs)) throw new ExitUnavailable();
        // Compare-and-set against the snapshot the exits were computed from, so a concurrent monitor or manual close cannot
        // make this pass sell the same target twice or act on a position that is no longer open.
        const cas = run("UPDATE positions SET stop_price=?, targets=?, mfe=?, mae=? WHERE id=? AND account=? AND status='OPEN' AND qty=? AND stop_price=? AND targets=?", st.stop, J(meta), st.mfe, st.mae, p.id, PAPER_ACCOUNT, p.qty, p.stop_price, p.targets);
        if (Number(cas.changes) !== 1) throw new StaleSnapshot();
        crashpoint('monitor.state');
        if (st.stop !== p.stop_price) { run(`UPDATE orders SET stop_price=?, updated_at=? WHERE ${ACTIVE_STOP_SCOPE}`, st.stop, executionTs, ...activeStopParams(p)); crashpoint('monitor.stop'); journal('EXIT', `${p.instrument} stop tightened to ${st.stop.toPrecision(6)} (breakeven trail)`, p.id); }
        let targetIndex = 0;
        let targetsChanged = false;
        const triggeredTargets = st.targets.filter((target, index) => target.done && !doneBefore[index]);
        for (const f of fills) {
          // TIME closes the actual remainder left by previous fills, including their lot rounding.
          const qty = f.reason === 'TIME' ? Infinity : f.qty;
          const result = applyExit(p.id, qty, f.reason, pol.feeRate, executionTs, after, consumed);
          if (!result) throw new ExitUnavailable();
          consumed += result.qty;
          if (f.reason === 'TARGET') {
            const target = triggeredTargets[targetIndex++];
            if (result.qty === 0 && target) {
              target.done = false;
              targetsChanged = true;
            }
          }
          if (result.closed) {
            // A target can absorb an unsellable remainder. Later targets have no corresponding fill.
            for (const target of triggeredTargets.slice(targetIndex)) {
              target.done = false;
              targetsChanged = true;
            }
            break;
          }
        }
        if (targetsChanged) run('UPDATE positions SET targets=? WHERE id=?', J(meta), p.id);
        crashpoint('monitor.precommit');
        assertWriteFence(fence);
      });
      consumedByInstrument.set(p.instrument, consumed);
      crashpoint('monitor.committed');
      after.forEach((fn) => fn());
      // Recovery needs more than a fresh ticker: a fresh book must be able to absorb what is still open.
      const left = get<{ qty: number; status: string }>('SELECT qty, status FROM positions WHERE id=? AND account=?', p.id, PAPER_ACCOUNT);
      const book = market.deep.get(p.instrument)?.book ?? null;
      const checkedAt = checkTs ?? Date.now();
      const quoteFresh = quoteAgeOk(px.ts, checkedAt);
      if (left?.status === 'CLOSED') markRecovered(p.id, checkedAt, fence);
      else if (!left || !canonicalActiveStop(p.id)) reportUnprotected(p, 'canonical protective stop missing or invalid', checkedAt, fence);
      else if (quoteFresh && bookFreshForExecution(book, checkedAt) && walkBook(book!, 'sell', consumed + openPositions().filter(o => o.instrument === p.instrument).reduce((sum, o) => sum + o.qty, 0))?.filledFully) markRecovered(p.id, checkedAt, fence);
      else reportUnprotected(p, quoteFresh ? 'order book missing, stale or too thin to execute the stop' : 'price expired while evaluating protection', checkedAt, fence);
    } catch (e: any) {
      if (e instanceof StaleSnapshot) continue;
      if (e instanceof LeaseLostError) throw e;
      reportUnprotected(p, e instanceof ExitUnavailable ? 'no fresh executable price for exit' : `exit failed: ${String(e?.message ?? e).slice(0, 160)}`, checkTs ?? Date.now(), fence);
    }
  }
}
/** Persistent, de-duplicated protection incident (survives restarts; see exec/incidents.ts). */
function flagUnprotected(p: PositionRow, why: string) { reportUnprotected(p, why); }

/**
 * Apply one exit fill. MUST run inside tx(): it re-reads the position there, so the quantity it sells is the
 * quantity that is actually still open. Returns null when the position is not open or no fresh price exists.
 * Order/fill/ledger/position rows are written together; journal, autopsy and bus events are deferred to `after`
 * so nothing is announced for a transaction that rolls back.
 */
function applyExit(positionId: string, wantQty: number, reason: string, fr: number, nowTs: number, after: Deferred, consumedQty = 0) {
  const p = get<PositionRow>('SELECT * FROM positions WHERE id=? AND account=?', positionId, PAPER_ACCOUNT);
  if (!p || p.status !== 'OPEN' || p.direction !== 'LONG' || !(p.qty > 0) || !Number.isFinite(p.qty)) return null;
  const inst = market.instruments.get(p.instrument); const step = inst?.stepSize ?? 0;
  let qty = floorStep(Math.min(wantQty, p.qty), step);
  let remaining = Number((p.qty - qty).toFixed(12));
  // A remainder smaller than one lot (or the venue minimum) could never be sold later: close it with this fill.
  if (remaining < Math.max(step, inst?.minQty ?? 0, 1e-12) - 1e-12) { qty = p.qty; remaining = 0; }
  if (!(qty > 0)) return { price: 0, pnl: 0, closed: false, qty: 0 }; // slice below one lot: nothing to sell yet
  const pv = currentPolicy();
  const pol = pv?.policy ?? DEFAULT_POLICY;
  if (!Number.isFinite(consumedQty) || consumedQty < 0) return null;
  const fill = simulateExitFill(p.instrument, qty, pol.stopFillBufferPct, nowTs, consumedQty);
  if (!fill) return null;
  // Project invariant (CLAUDE.md #4, PR #4): never invent a fill from a ticker fallback. Every exit — protective or
  // not — is booked only against a fresh book that absorbs the full size. Otherwise the position stays open and
  // executeExit() raises the protection alert; the data-quality gate then blocks new entries until data recovers.
  if (fill.basis !== 'BOOK') return null;
  const px = fill.price; const fee = px * qty * fr; const pnl = (px - p.entry_price) * qty - fee; const closed = remaining === 0;
  const seq = get<{ n: number }>("SELECT COUNT(*) n FROM orders WHERE position_id=? AND purpose LIKE 'EXIT_%'", positionId)!.n + 1;
  // Deterministic client id: a second writer trying to record the same exit hits UNIQUE(client_order_id) and rolls back.
  const oid = insertOrder({ clientOrderId: `exit-${positionId}-${seq}`, instrument: p.instrument, side: 'SELL', type: 'MARKET', qty, status: 'FILLED', purpose: `EXIT_${reason}`, positionId, at: nowTs });
  run('UPDATE orders SET filled_qty=?, avg_price=?, fees=? WHERE id=?', qty, px, fee, oid);
  crashpoint('exit.order');
  const fillId = uid('fil');
  run('INSERT INTO fills(id,order_id,qty,price,fee,liquidity,ts) VALUES (?,?,?,?,?,?,?)', fillId, oid, qty, px, fee, 'TAKER', nowTs);
  crashpoint('exit.fill');
  ledger(PAPER_ACCOUNT, 'SELL', px * qty, oid, `${p.instrument} exit ${reason}`, nowTs); crashpoint('exit.sell'); ledger(PAPER_ACCOUNT, 'FEE', -fee, oid, 'exit fee', nowTs);
  run('UPDATE positions SET qty=?, realized_pnl=realized_pnl+?, fees=fees+?, status=?, closed_at=?, exit_price=?, exit_reason=? WHERE id=?',
    remaining, pnl, fee, closed ? 'CLOSED' : 'OPEN', closed ? nowTs : null, closed ? px : null, closed ? reason : null, positionId);
  crashpoint('exit.position');
  if (closed) run(`UPDATE orders SET status='CANCELLED', updated_at=? WHERE ${ACTIVE_STOP_SCOPE}`, nowTs, ...activeStopParams(p));
  else run(`UPDATE orders SET qty=?, updated_at=? WHERE ${ACTIVE_STOP_SCOPE}`, remaining, nowTs, ...activeStopParams(p));
  crashpoint('exit.stop');
  recordPaperFill({ fillId, orderId: oid, positionId, instrumentId: p.instrument, decisionId: p.decision_id,
    side: 'SELL', qty, price: px, fee, impactBps: fill.impactBps, at: nowTs, closed, strategy: p.strategy,
    netPnlAfterFill: p.realized_pnl + pnl, policyVersion: pv?.version });
  after.push(() => {
    journal('EXIT', `SELL ${qty} ${p.instrument.split(':')[2]} @ ${px.toPrecision(6)} — ${reason}, PnL ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}${fill.basis === 'BOOK' ? '' : ` [${fill.basis}]`}`, positionId, { fill, fee, reason });
    if (closed) autopsy(positionId);
    bus.publish('position', { positionId, closed });
  });
  return { price: px, pnl, closed, qty };
}

export function executeExit(positionId: string, qty: number, reason: string, fr = feeRate(), executionTs?: number, consumedQty = 0) {
  const after: Deferred = [];
  crashpoint('exit.preTx');
  let r: ReturnType<typeof applyExit>;
  try {
    r = tx(() => {
      const exit = applyExit(positionId, qty, reason, fr, executionTs ?? Date.now(), after, consumedQty);
      crashpoint('exit.precommit');
      return exit;
    });
  } catch (e) {
    // The transaction rolled back, so the position is still open: raise the protection incident before rethrowing.
    if (!(e instanceof LeaseLostError)) {
      const p = get<PositionRow>('SELECT * FROM positions WHERE id=? AND account=?', positionId, PAPER_ACCOUNT);
      if (p?.status === 'OPEN') flagUnprotected(p, `exit failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
    }
    throw e;
  }
  crashpoint('exit.committed');
  if (r) after.forEach((fn) => fn());
  else { const p = get<PositionRow>('SELECT * FROM positions WHERE id=? AND account=?', positionId, PAPER_ACCOUNT); if (p?.status === 'OPEN') flagUnprotected(p, 'no fresh executable price for exit'); }
  return r;
}

/** Part 20.4 deterministic trade autopsy. */
export function autopsy(positionId: string) {
  const p = get<PositionRow>('SELECT * FROM positions WHERE id=? AND account=?', positionId, PAPER_ACCOUNT)!;
  const dec = p.decision_id ? P<DecisionReport>(get<any>('SELECT report FROM decisions WHERE id=?', p.decision_id)?.report) : null;
  const r = p.planned_risk > 0 ? p.realized_pnl / p.planned_risk : 0;
  const findings = [
    `Result ${p.realized_pnl >= 0 ? '+' : ''}${p.realized_pnl.toFixed(2)} USDT (${r.toFixed(2)}R vs planned risk $${p.planned_risk.toFixed(2)})`,
    `Exit: ${p.exit_reason}; held ${((p.closed_at! - p.opened_at) / 3600_000).toFixed(1)}h`,
    `Max favorable excursion ${p.mfe.toFixed(2)}R, max adverse ${p.mae.toFixed(2)}R`,
    p.exit_reason === 'STOP' && p.mfe >= 1 ? 'Trade reached ≥1R before stopping out — review trailing rule.' : '',
    p.exit_reason === 'STOP' && r < -1.15 ? 'Loss exceeded 1R: stop slippage/gap beyond conservative buffer.' : '',
    p.exit_reason === 'TIME' ? 'Thesis did not develop within its validated horizon (time stop).' : '',
    `Fees paid $${p.fees.toFixed(2)}`,
    dec ? `Entry decision: score ${dec.opportunity.score}, QCI ${dec.consensus.state} (support ${dec.consensus.support}, opposition ${dec.consensus.opposition}), regime ${dec.regime}` : 'decision record unavailable',
    'Single outcomes do not change strategy parameters (Part 26.3 #21).',
  ].filter(Boolean);
  journal('AUTOPSY', `${p.instrument.split(':')[2]} ${p.strategy}: ${r.toFixed(2)}R (${p.exit_reason})`, positionId, { findings, r });
  notify(p.realized_pnl >= 0 ? 'INFO' : 'WARNING', `Paper position closed: ${p.instrument.split(':')[2]}`, findings[0], 'oms');
}

// ── Part 17.8 emergency semantics — distinct actions with distinct reported states ──
export function pauseNewOrders(actor: string) { updateControl(actor, { pausedNewOrders: true }); journal('INTERVENTION', `New orders paused by ${actor}`); return { state: 'CONFIRMED' }; }
export function cancelPendingEntries(actor: string) {
  const r = run(`UPDATE orders SET status='CANCELLED', reject_reason=?, updated_at=? WHERE account=? AND venue=? AND purpose='ENTRY' AND ${UNFILLED_APPROVAL}`, `cancelled by ${actor}`, Date.now(), PAPER_ACCOUNT, VENUE);
  audit(actor, 'orders.cancelPendingEntries', { count: Number(r.changes) }); journal('INTERVENTION', `${r.changes} pending entries cancelled by ${actor}`);
  return { state: 'CONFIRMED', cancelled: Number(r.changes) };
}
export function protectPositions(log = false) {
  const positions = openPositions();
  const totals = new Map<string, number>();
  for (const p of positions) totals.set(p.instrument, (totals.get(p.instrument) ?? 0) + p.qty);
  const res = positions.map((p) => {
    const stop = get<any>("SELECT * FROM orders WHERE position_id=? AND purpose='PROTECTIVE_STOP' AND status='ACTIVE'", p.id);
    const px = market.price(p.instrument);
    const now = Date.now(); const book = market.deep.get(p.instrument)?.book ?? null;
    const stopOk = canonicalActiveStop(p.id);
    const priceOk = !!px && quoteAgeOk(px.ts, now);
    // Same executability rule as applyExit: a stop is only "protected" if a fresh book can absorb the full exit.
    const depthOk = bookFreshForExecution(book, now) && !!walkBook(book!, 'sell', totals.get(p.instrument)!)?.filledFully;
    const ok = stopOk && priceOk && depthOk;
    const issue = ok ? null : !stop ? 'no active protective stop' : !stopOk ? 'stop/qty mismatch' : !px ? 'no price' : !priceOk ? 'stale or future-dated price' : 'order book missing, stale or too thin to execute the stop';
    return { positionId: p.id, instrument: p.instrument, protected: ok, stop: p.stop_price, qty: p.qty, issue };
  });
  if (log) journal('RISK', `Protection reconciliation: ${res.filter((r) => r.protected).length}/${res.length} verified`);
  return { state: res.every((r) => r.protected) ? 'CONFIRMED' : 'PARTIALLY_COMPLETED', positions: res };
}
export function closeAllPositions(actor: string, confirm: string) {
  if (actor !== 'owner') throw new OmsError('only the owner may close positions');
  if (confirm !== 'CLOSE ALL') throw new OmsError('confirmation phrase required: CLOSE ALL');
  audit(actor, 'positions.closeAll');
  // One failing position must not stop the others from being closed; executeExit has already flagged it unprotected.
  const consumed = new Map<string, number>();
  const results = openPositions().map((p) => {
    try {
      const used = consumed.get(p.instrument) ?? 0;
      const result = executeExit(p.id, p.qty, 'MANUAL_CLOSE', feeRate(), undefined, used);
      if (result) consumed.set(p.instrument, used + result.qty);
      return { positionId: p.id, result };
    }
    catch (e) {
      if (e instanceof LeaseLostError) throw e;
      // An exception can occur after commit (e.g. notification). Do not re-use uncertain
      // liquidity for the same instrument during this invocation.
      consumed.set(p.instrument, Infinity);
      return { positionId: p.id, result: null, error: String((e as Error)?.message ?? e).slice(0, 160) };
    }
  });
  return { state: results.every((r) => r.result?.closed) ? 'CONFIRMED' : results.some((r) => r.result) ? 'PARTIALLY_COMPLETED' : results.length ? 'FAILED' : 'CONFIRMED', results };
}
export function closePosition(actor: string, positionId: string) {
  if (actor !== 'owner') throw new OmsError('only the owner may close positions');
  audit(actor, 'position.close', { positionId });
  const r = executeExit(positionId, Infinity, 'MANUAL_CLOSE');
  if (!r) throw new OmsError('position not open or no fresh executable price');
  journal('INTERVENTION', `Owner closed position ${positionId}`, positionId);
  return r;
}
export function emergencyStop(actor: string) {
  updateControl(actor, { emergency: true, pausedNewOrders: true });
  const c = cancelPendingEntries(actor); const p = protectPositions(true);
  notify('CRITICAL', 'EMERGENCY STOP engaged', `new orders blocked, ${c.cancelled} pending entries cancelled, protection ${p.state}. Positions NOT auto-closed (policy).`, 'risk');
  return { pause: 'CONFIRMED', cancel: c, protect: p, close: 'NOT_REQUESTED' };
}
export const listOrders = (limit = 200) => all('SELECT * FROM orders ORDER BY created_at DESC LIMIT ?', limit);
export const listPositions = (status?: string) => (status ? all<PositionRow>('SELECT * FROM positions WHERE status=? ORDER BY opened_at DESC', status) : all<PositionRow>('SELECT * FROM positions ORDER BY opened_at DESC LIMIT 500')).map((p) => ({ ...p, targets: P(p.targets), mark: market.price(p.instrument)?.price ?? null }));
export { iso };
