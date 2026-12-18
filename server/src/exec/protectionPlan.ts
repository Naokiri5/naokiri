import { P } from '../db/db.js';
import { stepExit, type ExitFill, type ExitState } from '../lab/exits.js';
import { QUALITY_LIMITS } from '../market/quality.js';

/**
 * The store-neutral part of one protection pass over an open PAPER spot position (oms.ts monitorPositions): from the
 * stored exit metadata and the current bid, the trailed stop, the targets now hit, a time exit, and the fills they imply.
 * Pure: no market, database or clock reads. Both the SQLite monitor and its PostgreSQL port execute the same plan.
 */
export const quoteAgeOk = (ts: number | undefined, nowTs: number) => {
  const age = nowTs - Number(ts);
  return Number.isFinite(age) && age >= 0 && age <= QUALITY_LIMITS.maxExecQuoteAgeMs;
};

export interface ProtectionMetadata {
  qtyInit: number;
  targets: ExitState['targets'];
  trailAfterR?: number | null;
  lastPx?: number | null;
}

export function readProtectionMetadata(targets: string): ProtectionMetadata {
  try {
    const metadata = P<ProtectionMetadata | null>(targets);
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

/** The position fields a pass reads. */
export interface ProtectedPosition {
  direction: string; entry_price: number; stop_price: number; initial_stop: number; qty: number; targets: string;
  mfe: number; mae: number; max_hold_ms: number | null; opened_at: number;
}
export interface ProtectionQuote { price: number; bid?: number; ts: number }
export type ProtectionFill = ExitFill;

export type ProtectionPass =
  | { kind: 'unprotected'; reason: string }
  | { kind: 'pass'; state: ExitState; metadata: ProtectionMetadata; fills: ProtectionFill[]; doneBefore: boolean[]; exitQty: number };

/**
 * Plans one pass. A missing, stale or future-dated quote and a non-LONG position are unprotected; invalid stored
 * metadata throws (the caller reports it as `exit failed: …`, as monitorPositions does).
 */
export function planProtectionPass(p: ProtectedPosition, quote: ProtectionQuote | null | undefined, nowTs: number): ProtectionPass {
  if (p.direction !== 'LONG') return { kind: 'unprotected', reason: 'unsupported position direction for PAPER spot' };
  if (!quote || !quoteAgeOk(quote.ts, nowTs)) return { kind: 'unprotected', reason: 'stale, future-dated or missing price — stop cannot be evaluated' };
  const metadata = readProtectionMetadata(p.targets);
  const state: ExitState = { entry: p.entry_price, stop: p.stop_price, initialStop: p.initial_stop, qtyLeft: p.qty, qtyInit: metadata.qtyInit,
    targets: metadata.targets, trailAfterR: metadata.trailAfterR ?? null, barsHeld: 0, maxHoldBars: Infinity, mfe: p.mfe, mae: p.mae };
  const last = metadata.lastPx ?? p.entry_price; const bid = quote.bid || quote.price;
  const doneBefore = metadata.targets.map((target) => target.done);
  const fills: ProtectionFill[] = stepExit(state, { o: last, h: Math.max(last, bid), l: Math.min(last, bid), c: bid }, 0, false);
  if (state.qtyLeft > 1e-12 && p.max_hold_ms && nowTs - p.opened_at >= p.max_hold_ms) { fills.push({ reason: 'TIME', price: bid, qty: state.qtyLeft }); state.qtyLeft = 0; }
  metadata.targets = state.targets; metadata.lastPx = bid;
  return { kind: 'pass', state, metadata, fills, doneBefore, exitQty: fills.reduce((sum, f) => sum + f.qty, 0) };
}

/** The targets this pass marked done, in fill order: each TARGET fill settles the next one. */
export const triggeredTargets = (pass: Extract<ProtectionPass, { kind: 'pass' }>) =>
  pass.state.targets.filter((target, index) => target.done && !pass.doneBefore[index]);

export const STOP_TIGHTENED_SUMMARY = (instrument: string, stop: number) => `${instrument} stop tightened to ${stop.toPrecision(6)} (breakeven trail)`;
