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
