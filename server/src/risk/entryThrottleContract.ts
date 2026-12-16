/**
 * Entry-history throttles of the deterministic risk gate, shared by the incumbent SQLite gate and the PostgreSQL
 * rehearsal (PHOENIX PH03). The facts are read from persisted orders and positions, never from an in-memory counter;
 * the verdict is a pure function, so both stores reach the same reason codes in the same order.
 */
import type { RiskPolicy } from './policy.js';

export interface EntryHistoryFacts {
  /** closed_at of the most recent closed position on the account (loss-streak cooldown), null when none. */
  lastClosedAt: number | null;
  /** Most recent closed position on this instrument; closedAt kept raw so invalid history fails closed. */
  lastAssetExit: { closedAt: number | null; exitReason: string | null } | null;
  /** Positions opened in (now - window, now]. */
  entriesInWindow: number;
  /** A position claims to have opened after now: the clock or the history is wrong. */
  futureEntry: boolean;
  /** Another PENDING_APPROVAL entry order on this instrument under a different idempotency key. */
  pendingEntry: boolean;
  /** The idempotency key already names an order that is no longer a pending approval. */
  idempotencyReused: boolean;
}

export interface EntryHistoryArgs {
  account: string;
  instrumentId: string;
  idempotencyKey: string;
  nowTs: number;
  /** Policy entry-frequency window; 0 when the policy has none (the count is then unused). */
  windowMs: number;
}

type Policy = Pick<RiskPolicy, 'maxConsecutiveLosses' | 'cooldownMinutesAfterLossStreak' | 'postExitCooldownMs'
  | 'stopLossCooldownMs' | 'entryFrequencyWindowMs' | 'maxEntriesPerWindow'>;

/** Explicit dialect choices for this known query set. PostgreSQL sorts NULL first in DESC; SQLite sorts it last. */
export function entryHistoryQueries(dialect: 'sqlite' | 'postgres') {
  const n = (i: number) => (dialect === 'sqlite' ? '?' : `$${i}`);
  const nullsLast = dialect === 'postgres' ? ' NULLS LAST' : '';
  return {
    lastClosed: `SELECT closed_at FROM positions WHERE account=${n(1)} AND status='CLOSED' ORDER BY closed_at DESC${nullsLast} LIMIT 1`,
    lastAssetExit: `SELECT closed_at,exit_reason FROM positions WHERE account=${n(1)} AND instrument=${n(2)} AND status='CLOSED'
      ORDER BY closed_at DESC${nullsLast},id DESC LIMIT 1`,
    entriesInWindow: `SELECT COUNT(*) AS n FROM positions WHERE account=${n(1)} AND opened_at>${n(2)} AND opened_at<=${n(3)}`,
    futureEntry: `SELECT 1 AS hit FROM positions WHERE account=${n(1)} AND opened_at>${n(2)} LIMIT 1`,
    pendingEntry: `SELECT id FROM orders WHERE account=${n(1)} AND instrument=${n(2)} AND status='PENDING_APPROVAL'
      AND purpose='ENTRY' AND client_order_id<>${n(3)} LIMIT 1`,
    idempotencyReused: `SELECT id FROM orders WHERE client_order_id=${n(1)} AND status<>'PENDING_APPROVAL' LIMIT 1`,
  };
}

/** Bound parameters for each query, in placeholder order. */
export function entryHistoryParams(a: EntryHistoryArgs) {
  return {
    lastClosed: [a.account],
    lastAssetExit: [a.account, a.instrumentId],
    entriesInWindow: [a.account, a.nowTs - a.windowMs, a.nowTs],
    futureEntry: [a.account, a.nowTs],
    pendingEntry: [a.account, a.instrumentId, a.idempotencyKey],
    idempotencyReused: [a.idempotencyKey],
  };
}

const iso = (t: number) => new Date(t).toISOString();

/** Loss-streak rule. Evaluated where the incumbent gate placed it: after the drawdown checks. */
export function lossStreakVerdict(facts: Pick<EntryHistoryFacts, 'lastClosedAt'>, consecutiveLosses: number, pol: Policy, nowTs: number) {
  const deny: string[] = [], review: string[] = [];
  if (consecutiveLosses >= pol.maxConsecutiveLosses) {
    const until = (facts.lastClosedAt ?? 0) + pol.cooldownMinutesAfterLossStreak * 60_000;
    if (nowTs < until) deny.push(`LOSS_STREAK_COOLDOWN until ${iso(until)}`);
    else review.push(`LOSS_STREAK_REVIEW (${consecutiveLosses} consecutive losses)`);
  }
  return { deny, review };
}

/** Pending, idempotency, post-exit cooldown and frequency rules. Evaluated after position capacity. */
export function entryHistoryVerdict(facts: EntryHistoryFacts, pol: Policy, nowTs: number) {
  const deny: string[] = [];
  const evaluated: { assetCooldownUntilMs?: number; recentFilledEntries?: number } = {};
  if (facts.pendingEntry) deny.push('PENDING_ENTRY_ORDER_EXISTS');
  if (facts.idempotencyReused) deny.push('DUPLICATE_REQUEST (idempotency key reused)');
  const cooldown = pol.postExitCooldownMs ?? 0;
  const stopCooldown = pol.stopLossCooldownMs ?? 0;
  if ((cooldown > 0 || stopCooldown > 0) && facts.lastAssetExit) {
    const closedAt = facts.lastAssetExit.closedAt;
    if (closedAt === null || !Number.isSafeInteger(closedAt) || closedAt <= 0 || closedAt > nowTs) deny.push('INVALID_EXIT_HISTORY');
    else {
      const reason = facts.lastAssetExit.exitReason;
      const isStop = reason === 'STOP' || reason === 'TRAIL_STOP';
      const until = closedAt + (isStop ? Math.max(cooldown, stopCooldown) : cooldown);
      evaluated.assetCooldownUntilMs = until;
      if (nowTs < until) deny.push('ASSET_POST_EXIT_COOLDOWN');
    }
  }
  const window = pol.entryFrequencyWindowMs, cap = pol.maxEntriesPerWindow;
  if (window !== undefined && cap !== undefined) {
    evaluated.recentFilledEntries = facts.entriesInWindow;
    if (facts.futureEntry) deny.push('INVALID_ENTRY_HISTORY');
    if (facts.entriesInWindow >= cap) deny.push('ENTRY_FREQUENCY_CAP');
  }
  return { deny, evaluated };
}

/** Database values to facts. Integers may arrive as bigint text from PostgreSQL; a null stays null (fails closed). */
export function entryHistoryFacts(rows: {
  lastClosed?: { closed_at: unknown }; lastAssetExit?: { closed_at: unknown; exit_reason: unknown };
  entriesInWindow: { n: unknown }; futureEntry?: unknown; pendingEntry?: unknown; idempotencyReused?: unknown;
}): EntryHistoryFacts {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const count = Number(rows.entriesInWindow.n);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('ENTRY_HISTORY_COUNT_INVALID');
  return {
    lastClosedAt: rows.lastClosed ? num(rows.lastClosed.closed_at) : null,
    lastAssetExit: rows.lastAssetExit
      ? { closedAt: num(rows.lastAssetExit.closed_at), exitReason: rows.lastAssetExit.exit_reason == null ? null : String(rows.lastAssetExit.exit_reason) }
      : null,
    entriesInWindow: count,
    futureEntry: !!rows.futureEntry,
    pendingEntry: !!rows.pendingEntry,
    idempotencyReused: !!rows.idempotencyReused,
  };
}
