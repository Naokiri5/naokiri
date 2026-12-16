/**
 * Pure PAPER exit-settlement plan shared by the incumbent SQLite OMS and the isolated PostgreSQL
 * rehearsal repository (F1). No I/O, clock or id generation: each store supplies the locked position,
 * the executable fill priced against a fresh book, and its own identifiers. The arithmetic is the
 * incumbent's exactly (floating point as stored today); changing it here changes both stores.
 */

/** Same lot rounding the OMS has always used for exits. */
export const floorStep = (q: number, step: number) => (step > 0 ? Number((Math.floor(q / step + 1e-9) * step).toFixed(12)) : q);

export interface ExitPositionInput {
  id: string; instrument: string; direction: string; status: string; qty: number; entry_price: number; realized_pnl: number;
}
export interface ExitFillInput { price: number; impactBps: number; basis: string }

/**
 * Quantity actually sold and what stays open. A remainder below one lot (or the venue minimum) could never
 * be sold later, so it is closed with this fill. `qty` 0 means the slice is below one lot: nothing to sell yet.
 */
export function sizeExitQuantity(positionQty: number, wantQty: number, stepSize: number, minQty: number) {
  let qty = floorStep(Math.min(wantQty, positionQty), stepSize);
  let remaining = Number((positionQty - qty).toFixed(12));
  if (remaining < Math.max(stepSize, minQty, 1e-12) - 1e-12) { qty = positionQty; remaining = 0; }
  return { qty, remaining };
}

/** A position the exit path may settle at all (both stores refuse everything else before pricing). */
export const settleableExitPosition = (p: ExitPositionInput | null | undefined): p is ExitPositionInput =>
  !!p && p.status === 'OPEN' && p.direction === 'LONG' && p.qty > 0 && Number.isFinite(p.qty);

export interface ExitSettlementPlan {
  positionId: string; instrument: string; clientOrderId: string; purpose: string; reason: string; at: number;
  qty: number; remaining: number; closed: boolean; price: number; impactBps: number;
  fee: number; pnl: number; netPnlAfterFill: number;
  sellAmount: number; feeAmount: number; sellNote: string; feeNote: string;
}

const finite = (n: number) => typeof n === 'number' && Number.isFinite(n);

/**
 * Settlement for one exit fill. Refuses (throws) anything but a full fill priced against a fresh book:
 * project invariant #4, never invent a fill from a ticker fallback. Callers check `basis` first and keep
 * the position open; this is the shared backstop, so neither store can book a non-BOOK fill.
 */
export function planExitSettlement(input: {
  position: ExitPositionInput; qty: number; remaining: number; fill: ExitFillInput;
  feeRate: number; reason: string; seq: number; at: number;
}): ExitSettlementPlan {
  const { position: p, qty, remaining, fill, feeRate, reason, seq, at } = input;
  if (fill.basis !== 'BOOK') throw new Error('EXIT_FILL_NOT_EXECUTABLE_BOOK');
  if (!settleableExitPosition(p) || !finite(p.entry_price) || !finite(p.realized_pnl)) throw new Error('EXIT_POSITION_INVALID');
  if (!finite(qty) || !(qty > 0) || qty > p.qty || !finite(remaining) || remaining < 0) throw new Error('EXIT_QUANTITY_INVALID');
  if (!finite(fill.price) || !(fill.price > 0) || !finite(fill.impactBps)) throw new Error('EXIT_FILL_INVALID');
  if (!finite(feeRate) || feeRate < 0) throw new Error('EXIT_FEE_RATE_INVALID');
  if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(at) || at <= 0) throw new Error('EXIT_SEQUENCE_INVALID');
  if (typeof reason !== 'string' || !reason || reason.length > 64) throw new Error('EXIT_REASON_INVALID');
  const px = fill.price; const fee = px * qty * feeRate; const pnl = (px - p.entry_price) * qty - fee;
  return {
    positionId: p.id, instrument: p.instrument,
    // Deterministic client id: a second writer recording the same exit hits UNIQUE(client_order_id) and rolls back.
    clientOrderId: `exit-${p.id}-${seq}`, purpose: `EXIT_${reason}`, reason, at,
    qty, remaining, closed: remaining === 0, price: px, impactBps: fill.impactBps,
    fee, pnl, netPnlAfterFill: p.realized_pnl + pnl,
    sellAmount: px * qty, feeAmount: -fee, sellNote: `${p.instrument} exit ${reason}`, feeNote: 'exit fee',
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Entry (F1 increment 2). Gate decisions (risk, authorization, session admission) stay with the caller; these are
// the post-authorization fill checks and the deterministic settlement shared by both stores.

export interface EntryTarget { price: number; fraction: number }
export interface EntrySizing { maxNotional: number; conservativeStopFill: number; riskBudget: number; remainingOpenRisk: number }

/**
 * Checks of an executable entry fill against the authorized sizing, in the incumbent OMS order with its exact
 * reason strings. Returns the notional and the depth-walk planned max loss when the fill may be booked.
 */
export function entryFillDenial(input: {
  fill: { price: number; impactBps: number }; qty: number; stopLoss: number; takeProfit: readonly EntryTarget[];
  maxSlippageBps: number; feeRate: number; sizing: EntrySizing;
}): { reason: string } | { notional: number; plannedMaxLoss: number } {
  const { fill, qty, stopLoss, takeProfit, sizing } = input;
  if (fill.impactBps > input.maxSlippageBps) return { reason: `SLIPPAGE ${fill.impactBps.toFixed(1)}bps at submission` };
  if (fill.price <= stopLoss) return { reason: 'PRICE_THROUGH_STOP' };
  if (takeProfit.some((t) => !Number.isFinite(t?.price) || !Number.isFinite(t?.fraction) || t.fraction <= 0) ||
      takeProfit.reduce((total, target) => total + target.fraction, 0) > 1 + 1e-9) return { reason: 'INVALID_TARGETS' };
  if (takeProfit.some((t) => t.price <= fill.price)) return { reason: 'PRICE_THROUGH_TARGET: fill would be at or above a take-profit level' };
  const notional = fill.price * qty;
  if (!Number.isFinite(notional) || notional > sizing.maxNotional + 1e-9) {
    return { reason: `POSITION_NOTIONAL_LIMIT: fill ${notional.toFixed(2)}, limit ${sizing.maxNotional.toFixed(2)}` };
  }
  // The canonical risk gate sized against a conservative entry. Defend that invariant again
  // using the actual depth-walk fill before writing any order, position or financial ledger row.
  const worstStopFill = sizing.conservativeStopFill;
  const plannedMaxLoss = qty * (fill.price - worstStopFill + input.feeRate * (fill.price + worstStopFill));
  if (!Number.isFinite(plannedMaxLoss) || plannedMaxLoss <= 0 || plannedMaxLoss > sizing.riskBudget + 1e-9) {
    return { reason: 'EXECUTED_TRADE_RISK_LIMIT: depth-walk fill exceeds the per-trade loss budget' };
  }
  if (plannedMaxLoss > sizing.remainingOpenRisk + 1e-9) {
    return { reason: 'EXECUTED_AGGREGATE_RISK_LIMIT: depth-walk fill exceeds the account risk budget' };
  }
  return { notional, plannedMaxLoss };
}

/** Holding limits per strategy, as the OMS has always recorded them on the position. */
export const entryHoldPolicy = (strategyId: string) => ({
  maxHoldMs: (strategyId === 'range_reversion' ? 24 : strategyId === 'trend_pullback' ? 48 : 72) * 3600_000,
  trailAfterR: strategyId === 'trend_pullback' ? 1 : strategyId === 'donchian_breakout' ? 1.5 : null,
});

/** Deterministic rows of one booked entry: position exit state, protective stop and ledger debits. */
export function planEntrySettlement(input: {
  qty: number; fillPrice: number; stopLoss: number; takeProfit: readonly EntryTarget[]; strategyId: string; asset: string;
  notional: number; fee: number;
}) {
  const { qty, fillPrice, stopLoss } = input;
  const R = fillPrice - stopLoss;
  const targets = input.takeProfit.map((t) => ({ r: (t.price - fillPrice) / R, fraction: t.fraction }));
  // Same projection as lab/exits.ts newExitState: absolute target prices from R multiples.
  const exitTargets = targets.map((t) => ({ price: fillPrice + t.r * R, fraction: t.fraction, done: false }));
  const { maxHoldMs, trailAfterR } = entryHoldPolicy(input.strategyId);
  return {
    targetsState: { qtyInit: qty, trailAfterR, targets: exitTargets, lastPx: fillPrice },
    maxHoldMs, buyAmount: -input.notional, feeAmount: -input.fee,
    buyNote: `${input.asset} entry`, feeNote: 'entry fee', netPnlAfterFill: -input.fee,
  };
}
