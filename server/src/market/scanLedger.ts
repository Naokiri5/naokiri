/**
 * Scanner evaluation bookkeeping (BrainOS continuous multi-trade, CT01-04).
 *
 * A scan evaluates each instrument/strategy once per closed candle. Before this module, every evaluated key was
 * marked processed whatever the outcome, so a valid signal denied only because capacity was full (all slots used,
 * cash or open risk exhausted) was never reconsidered on that candle, even right after a settlement freed capacity.
 *
 * Now a key whose risk denial consists only of capacity codes is held as WAITING_CAPACITY instead of processed:
 *  - it is re-evaluated only after the capacity epoch changes (a paper position settled), never on every scan, and at
 *    most MAX_REEVALUATIONS_PER_SCAN waiting keys per scan;
 *  - it expires when its candle is superseded, so an old signal cannot re-enter later;
 *  - re-evaluation builds a fresh candidate, fresh QCI and a fresh risk decision; nothing old is reused;
 *  - any other denial (safety, data, strategy, breaker, cooldown, mode...) or any approval ends the key as before.
 * This only changes when the full decision pipeline runs again; it never relaxes a gate.
 */
import { all, get } from '../db/db.js';
import type { RiskDecision } from '../risk/gate.js';

/** Risk denial prefixes that a settlement can clear. Everything else is terminal for the candle. */
export const CAPACITY_CODES = ['MAX_CONCURRENT_POSITIONS', 'CORRELATION_LIMIT', 'INSUFFICIENT_BUYING_POWER', 'CASH_RESERVE_FLOOR_REACHED', 'AGGREGATE_OPEN_RISK', 'AGGREGATE_NOTIONAL_CAPACITY', 'CORRELATED_NOTIONAL_CAPACITY'] as const;
export const MAX_WAITING = 500;
/** Waiting keys re-evaluated per scan; the rest wait for the next scan (their epoch is still behind, so they stay due). */
export const MAX_REEVALUATIONS_PER_SCAN = 20;

/**
 * A size that rounds below the venue minimum is a consequence of capacity when capacity squeezed the size (no cash
 * headroom left); on its own it is terminal (for example an allocation too small for the instrument).
 */
export const CAPACITY_CONSEQUENCE_CODES = ['SIZE_BELOW_VENUE_MINIMUM'] as const;

const matches = (codes: readonly string[], code: string) => codes.some((c) => code === c || code.startsWith(`${c} `) || code.startsWith(`${c}:`));

/**
 * True only for a DENY whose every reason is a capacity code, or a capacity consequence accompanied by at least one
 * capacity code. Missing, approved or mixed decisions are false.
 */
export function isCapacityOnlyDenial(risk: Pick<RiskDecision, 'decision' | 'reasonCodes'> | null | undefined): boolean {
  if (!risk || risk.decision !== 'DENY' || !Array.isArray(risk.reasonCodes) || !risk.reasonCodes.length) return false;
  if (!risk.reasonCodes.every((c) => typeof c === 'string')) return false;
  return risk.reasonCodes.some((c) => matches(CAPACITY_CODES, c))
    && risk.reasonCodes.every((c) => matches(CAPACITY_CODES, c) || matches(CAPACITY_CONSEQUENCE_CODES, c));
}

export interface WaitingCandidate { key: string; instrumentId: string; strategyId: string; epoch: number; expiresAt: number; reasons: string[]; since: number; evaluations: number }
export type EvaluationVerdict = 'EVALUATE' | 'PROCESSED' | 'WAITING_CAPACITY' | 'EXPIRED';
/** Persistence metadata only: never substitutes a fresh decision, risk gate or OMS authority. */
export interface ScanDecisionCheckpoint {
  version: 1;
  key: string;
  settlementCursor: number;
  expiresAt: number;
  waitEligible: boolean;
}
const validCursor = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function validStoredCheckpoint(value: unknown, key: string, expiresAt: number, currentCursor: number): value is ScanDecisionCheckpoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const checkpoint = value as Partial<ScanDecisionCheckpoint>;
  return checkpoint.version === 1 && checkpoint.key === key && checkpoint.expiresAt === expiresAt
    && validCursor(checkpoint.settlementCursor) && checkpoint.settlementCursor <= currentCursor
    && typeof checkpoint.waitEligible === 'boolean';
}

export class ScanLedger {
  private processed = new Set<string>();
  private waiting = new Map<string, WaitingCandidate>();
  private reevaluationsLeft = MAX_REEVALUATIONS_PER_SCAN;

  /** The scanner obtains the current committed settlement cursor immediately before the synchronous decision. */
  checkpoint(key: string, settlementCursor: number, expiresAt: number): ScanDecisionCheckpoint {
    if (!validCursor(settlementCursor) || !Number.isSafeInteger(expiresAt) || expiresAt <= 0)
      throw new Error('INVALID_SCAN_CHECKPOINT');
    return { version: 1, key, settlementCursor, expiresAt, waitEligible: this.waiting.has(key) || this.waiting.size < MAX_WAITING };
  }

  /** Whether restore() would read the stored decision history for this key now (an async store reads it up front). */
  historyWanted(key: string, expiresAt: number, nowTs: number, epoch: number): boolean {
    if (this.processed.has(key)) return false;
    if (!validCursor(epoch) || !Number.isSafeInteger(nowTs) || nowTs >= expiresAt) return false;
    const previous = this.waiting.get(key);
    return !(previous && (epoch <= previous.epoch || this.reevaluationsLeft <= 0));
  }

  /**
   * Rehydrate only the current candle's key from canonical decision history (no second persistent queue).
   * Terminal or invalid reports consume the key. All-legacy capacity history keeps its previous one-time
   * fresh re-evaluation behavior; a valid checkpoint always waits for a strictly newer committed cursor.
   */
  restore(key: string, meta: { instrumentId: string; strategyId: string }, sinceTs: number, expiresAt: number, nowTs: number, epoch: number,
    readDenials: CapacityDenialReader = storedCapacityDenials) {
    if (this.processed.has(key)) return;
    if (!validCursor(epoch) || !Number.isSafeInteger(nowTs) || nowTs >= expiresAt) { this.markProcessed(key); return; }
    const previous = this.waiting.get(key);
    // Read again immediately before a due re-evaluation: a decision may have committed before
    // a publication failure prevented its in-memory record from updating.
    if (previous && (epoch <= previous.epoch || this.reevaluationsLeft <= 0)) return;
    const rows = readDenials(meta.instrumentId, meta.strategyId, sinceTs);
    if (!rows) { this.markProcessed(key); return; }
    let latest: { checkpoint: ScanDecisionCheckpoint; row: StoredCapacityDenial } | undefined;
    for (const row of rows) {
      if (row.at > nowTs || !Number.isSafeInteger(row.at)) { this.markProcessed(key); return; }
      if (row.checkpoint === undefined) continue; // legacy capacity-only denial
      if (!validStoredCheckpoint(row.checkpoint, key, expiresAt, epoch) || !row.checkpoint.waitEligible) {
        this.markProcessed(key); return;
      }
      if (!latest || row.checkpoint.settlementCursor > latest.checkpoint.settlementCursor
          || (row.checkpoint.settlementCursor === latest.checkpoint.settlementCursor && row.at > latest.row.at))
        latest = { checkpoint: row.checkpoint, row };
    }
    if (!latest || (previous && previous.epoch > latest.checkpoint.settlementCursor)) return;
    if (!previous && this.waiting.size >= MAX_WAITING) { this.markProcessed(key); return; }
    this.waiting.set(key, { key, ...meta, epoch: latest.checkpoint.settlementCursor, expiresAt,
      reasons: latest.row.risk.reasonCodes.slice(0, 5), since: rows[0].at, evaluations: rows.length });
  }

  /** Call at the start of every scan. */
  beginScan() { this.reevaluationsLeft = MAX_REEVALUATIONS_PER_SCAN; }

  /** Whether the full pipeline should run for this key now. */
  verdict(key: string, nowTs: number, epoch: number): EvaluationVerdict {
    if (this.processed.has(key)) return 'PROCESSED';
    const w = this.waiting.get(key);
    if (!w) return 'EVALUATE';
    if (nowTs >= w.expiresAt) { this.waiting.delete(key); this.processed.add(key); return 'EXPIRED'; }
    if (!validCursor(epoch) || epoch <= w.epoch || this.reevaluationsLeft <= 0) return 'WAITING_CAPACITY';
    this.reevaluationsLeft--;
    return 'EVALUATE';
  }

  /** Records the outcome of a completed evaluation. Returns true when the key is held for capacity. */
  record(key: string, meta: { instrumentId: string; strategyId: string }, risk: RiskDecision | null, epoch: number, expiresAt: number, nowTs: number): boolean {
    const previous = this.waiting.get(key);
    if (isCapacityOnlyDenial(risk) && nowTs < expiresAt && (previous || this.waiting.size < MAX_WAITING)) {
      this.waiting.set(key, { key, ...meta, epoch, expiresAt, reasons: risk!.reasonCodes.slice(0, 5), since: previous?.since ?? nowTs, evaluations: (previous?.evaluations ?? 0) + 1 });
      return true;
    }
    this.waiting.delete(key);
    this.processed.add(key);
    return false;
  }

  /** A terminal decision found in storage (restart) ends the key. */
  markProcessed(key: string) { this.waiting.delete(key); this.processed.add(key); }

  /** A failed evaluation is retried on the next scan, as before. */
  forget(key: string) { this.processed.delete(key); }

  prune(nowTs: number) {
    for (const [k, w] of this.waiting) if (nowTs >= w.expiresAt) { this.waiting.delete(k); this.processed.add(k); }
    if (this.processed.size > 50_000) this.processed.clear();
  }

  waitingList(nowTs = Date.now()): WaitingCandidate[] {
    return [...this.waiting.values()].filter((w) => nowTs < w.expiresAt).sort((a, b) => a.expiresAt - b.expiresAt);
  }

  clear() { this.processed.clear(); this.waiting.clear(); }
}

export interface StoredCapacityDenial {
  risk: Pick<RiskDecision, 'decision' | 'reasonCodes'>;
  checkpoint: unknown;
  at: number;
}
/** A candle's stored automated decision history: its capacity-only denials, or null when anything else ended the key. */
export type CapacityDenialReader = (instrumentId: string, strategyId: string, sinceTs: number) => StoredCapacityDenial[] | null;

/** The classification both stores share: a terminal decision, or a denial that is not capacity-only, ends the key. */
export function capacityDenialsFrom(terminal: boolean, rows: readonly { report: string; created_at: number }[]): StoredCapacityDenial[] | null {
  if (terminal) return null;
  const denials: StoredCapacityDenial[] = [];
  for (const row of rows) {
    try {
      const report = JSON.parse(row.report) as { risk?: StoredCapacityDenial['risk']; scanCheckpoint?: unknown } | null;
      if (!report?.risk || !isCapacityOnlyDenial(report.risk)) return null;
      denials.push({ risk: report.risk, checkpoint: report.scanCheckpoint, at: row.created_at });
    } catch { return null; }
  }
  return denials;
}
/** Read canonical automated decision history; null means some terminal outcome was found. */
export function storedCapacityDenials(instrumentId: string, strategyId: string, sinceTs: number): StoredCapacityDenial[] | null {
  // On-demand analysis writes evidence but cannot consume an automated scan's candle. Old or unreadable
  // reports retain the conservative restart behavior.
  const automated = "CASE WHEN json_valid(report) THEN json_extract(report, '$.source') IS NOT 'MANUAL' ELSE 1 END";
  if (get(`SELECT 1 FROM decisions WHERE instrument=? AND strategy=? AND created_at>=? AND ${automated} AND (risk_decision IS NULL OR risk_decision<>'DENY') LIMIT 1`,
    instrumentId, strategyId, sinceTs)) return null;
  return capacityDenialsFrom(false, all<{ report: string; created_at: number }>(`SELECT report,created_at FROM decisions WHERE instrument=? AND strategy=? AND created_at>=? AND ${automated} AND risk_decision='DENY' ORDER BY created_at,id`,
    instrumentId, strategyId, sinceTs));
}

/** A terminal automated decision from this candle prevents any re-evaluation, even after an interruption. */
export function storedDecisionsEndKey(instrumentId: string, strategyId: string, sinceTs: number): boolean {
  return storedCapacityDenials(instrumentId, strategyId, sinceTs) === null;
}
