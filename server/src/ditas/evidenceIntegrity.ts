/**
 * Evidence integrity guard (owner-approved, 26 Nov 2026): new paper entries pause while the closed-trade evidence the
 * learning loop depends on is broken. Exits, protection and monitoring never pass through the risk gate and are never
 * affected.
 *
 * Broken means any of:
 *  - a ledger settlement that disagrees with its fills or recorded PnL (outcome settlement MISMATCH);
 *  - a closed paper position still unlinked to an outcome record after LINK_GRACE_MS, or closed without a close time;
 *  - an outcome record whose content no longer matches its stored hash (tampering or corruption);
 *  - an invalid, stale or failed background hash check (a check that cannot run is not a clean result).
 *
 * Settlement and linking are cheap and computed inline on every gate evaluation, so they cannot be stale. The full hash
 * check reads every record, so the background lane runs it and stores the result; flagged records are re-hashed inline.
 * A missing result does not deny (nothing has been checked yet); a malformed or failed one does. Anyone able to alter
 * outcome rows can also alter the stored result, so this detects corruption; it does not defend against an attacker
 * with database write access.
 *
 * The owner clears an investigated finding by acknowledging the exact version reviewed: position id, finding kind,
 * stored hash and content hash (step-up at the route). An acknowledgement stops applying when either hash changes, and
 * a settlement acknowledgement never clears a tamper finding. Unlinked positions cannot be acknowledged.
 */
import { all, get, tx } from '../db/db.js';
import { audit } from '../core/audit.js';
import { getSetting, readValidatedSetting, setSetting } from '../core/settings.js';
import { assertWriteFence, type LeaseFence } from '../ops/lease.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { storedContentHash, verifyTradeOutcomes } from './tradeOutcomes.js';

export const HASH_CHECK_KEY = 'evidence.integrity.hashCheck';
export const ACK_KEY = 'evidence.integrity.acknowledged';
/** A closed position must be linked within this window; the linker runs on every background pass. */
export const LINK_GRACE_MS = 30 * 60_000;
export const MAX_ACKNOWLEDGE = 100;
/**
 * The background lane attempts the hash check every pass (about once a minute). Once a check exists, an attempt older
 * than this means the check stopped running: entries pause rather than trust an old clean result. Ten passes of slack
 * keep a single slow pass from pausing trading.
 */
export const HASH_CHECK_MAX_AGE_MS = 10 * 60_000;

export type FindingKind = 'MISMATCH' | 'TAMPERED';
/** One record as the owner reviews it; an acknowledgement must name exactly this. */
export interface Finding { positionId: string; kind: FindingKind; storedHash: string; contentHash: string | null }
export interface Acknowledgement extends Finding { acknowledgedAt: number }
export interface HashCheck { checkedAt: number | null; checked: number; tampered: string[]; lastAttemptAt: number; lastError: string | null }
export interface EvidenceIntegrity {
  ok: boolean;
  reasons: string[];
  findings: { mismatched: Finding[]; tampered: Finding[]; unlinked: string[] };
  hashCheck: { checkedAt: number | null; lastAttemptAt: number | null; lastError: string | null };
  evaluatedAt: number;
}

const str = (v: unknown) => typeof v === 'string';
const time = (v: unknown) => Number.isSafeInteger(v);
const positiveTime = (v: unknown): v is number => typeof v === 'number' && time(v) && v > 0;
const isAck = (v: any): v is Acknowledgement => !!v && typeof v === 'object' && str(v.positionId) && (v.kind === 'MISMATCH' || v.kind === 'TAMPERED')
  && str(v.storedHash) && (v.contentHash === null || str(v.contentHash)) && time(v.acknowledgedAt);
function isHashCheck(v: any): v is HashCheck {
  if (!v || typeof v !== 'object' || !positiveTime(v.lastAttemptAt) || !time(v.checked) || v.checked < 0 ||
      !Array.isArray(v.tampered) || v.tampered.length > v.checked || !v.tampered.every(str)) return false;
  if (v.lastError === null) return v.checkedAt === v.lastAttemptAt;
  return str(v.lastError) && v.lastError.length > 0 &&
    (v.checkedAt === null || (positiveTime(v.checkedAt) && v.checkedAt <= v.lastAttemptAt));
}

const readSetting = readValidatedSetting;

/** A stored outcome row with the incumbent SQLite field types (integers as numbers, REAL as numbers, text as strings). */
export type OutcomeRow = Parameters<typeof storedContentHash>[0] & { hash: string };

/**
 * What the verdict reads from a store (BrainOS G2): both settings, validated; the MISMATCH outcomes in order; the
 * unlinked closed positions; and the stored outcome rows for every finding candidate (mismatched and flagged ids).
 */
export interface EvidenceIntegrityFacts {
  acks: { value: Acknowledgement[] | null; invalid: boolean };
  check: { value: HashCheck | null; invalid: boolean };
  mismatchedIds: string[];
  unlinked: string[];
  outcomes: ReadonlyMap<string, OutcomeRow>;
}

export const isAcknowledgements = (v: unknown): v is Acknowledgement[] => Array.isArray(v) && v.every(isAck);
export { isHashCheck };
/** Explicit dialect choices for the evidence queries; the order is part of the verdict. */
export function evidenceIntegrityQueries(dialect: 'sqlite' | 'postgres') {
  const n = (i: number) => (dialect === 'sqlite' ? '?' : `$${i}`);
  return {
    setting: `SELECT value FROM settings WHERE key=${n(1)}`,
    mismatched: "SELECT position_id FROM ditas_trade_outcomes WHERE settlement='MISMATCH' ORDER BY closed_at, position_id",
    unlinked: `SELECT p.id FROM positions p LEFT JOIN ditas_trade_outcomes t ON t.position_id=p.id
    WHERE p.account=${n(1)} AND p.status='CLOSED' AND (p.closed_at IS NULL OR p.closed_at<${n(2)}) AND t.position_id IS NULL ORDER BY p.closed_at, p.id LIMIT 100`,
  };
}
const SQLITE = evidenceIntegrityQueries('sqlite');

/** Incumbent SQLite facts. */
export function readEvidenceIntegritySqlite(nowTs: number): EvidenceIntegrityFacts {
  const acks = readSetting(ACK_KEY, isAcknowledgements);
  const check = readSetting(HASH_CHECK_KEY, isHashCheck);
  const mismatchedIds = all<{ position_id: string }>(SQLITE.mismatched).map((r) => r.position_id);
  const unlinked = all<{ id: string }>(SQLITE.unlinked, PAPER_ACCOUNT, nowTs - LINK_GRACE_MS).map((r) => r.id);
  const outcomes = new Map<string, OutcomeRow>();
  for (const id of [...mismatchedIds, ...(check.value?.tampered ?? [])]) {
    const row = get<OutcomeRow>('SELECT * FROM ditas_trade_outcomes WHERE position_id=?', id);
    if (row) outcomes.set(id, row);
  }
  return { acks, check, mismatchedIds, unlinked, outcomes };
}

/** The finding for one stored outcome row, re-hashed now. A row that cannot be hashed has no content hash. */
function finding(row: OutcomeRow | undefined, positionId: string, kind: FindingKind): Finding | null {
  if (!row) return null;
  let contentHash: string | null = null;
  try { contentHash = storedContentHash(row); } catch { contentHash = null; }
  return { positionId, kind, storedHash: row.hash, contentHash };
}
const sameVersion = (a: Finding, b: Finding) => a.positionId === b.positionId && a.kind === b.kind && a.storedHash === b.storedHash && a.contentHash === b.contentHash;

export function evaluateEvidenceIntegrity(nowTs = Date.now()): EvidenceIntegrity {
  if (!positiveTime(nowTs)) throw new Error('INVALID_INTEGRITY_TIME');
  return evidenceIntegrityFrom(readEvidenceIntegritySqlite(nowTs), nowTs);
}

/** The pure verdict over facts from either store, in the incumbent reason order. */
export function evidenceIntegrityFrom(facts: EvidenceIntegrityFacts, nowTs: number): EvidenceIntegrity {
  if (!positiveTime(nowTs)) throw new Error('INVALID_INTEGRITY_TIME');
  const reasons: string[] = [];
  const { acks, check } = facts;
  if (acks.invalid) reasons.push('EVIDENCE_INTEGRITY_INVALID: stored acknowledgements are malformed');
  if (check.invalid) reasons.push('EVIDENCE_INTEGRITY_INVALID: stored hash check is malformed');
  const acknowledged = (f: Finding) => (acks.value ?? []).some((a) => sameVersion(a, f));
  const open = (ids: string[], kind: FindingKind) => ids.map((id) => finding(facts.outcomes.get(id), id, kind)).filter((f): f is Finding => !!f && !acknowledged(f));

  const mismatched = open(facts.mismatchedIds, 'MISMATCH');
  if (mismatched.length) reasons.push(`SETTLEMENT_MISMATCH: ${mismatched.length} unacknowledged trade settlement(s) disagree with the ledger`);
  const unlinked = facts.unlinked;
  if (unlinked.length) reasons.push(`OUTCOMES_NOT_LINKED: ${unlinked.length}${unlinked.length === 100 ? '+' : ''} closed trade(s) unlinked for more than ${LINK_GRACE_MS / 60_000} minutes or without a close time`);
  const tampered = open(check.value?.tampered ?? [], 'TAMPERED');
  // A flagged record that has since disappeared stays a finding; it cannot be acknowledged.
  const vanished = (check.value?.tampered ?? []).filter((id) => !facts.outcomes.has(id));
  if (vanished.length) reasons.push(`TAMPERED_RECORD_MISSING: ${vanished.length} flagged outcome record(s) no longer exist`);
  if (tampered.length) reasons.push(`OUTCOME_RECORDS_ALTERED: ${tampered.length} unacknowledged outcome record(s) fail hash verification`);
  if (check.value?.lastError) reasons.push(`HASH_CHECK_FAILED: the last outcome hash check could not run (${check.value.lastError})`);
  if (check.value && check.value.lastAttemptAt > nowTs)
    reasons.push('EVIDENCE_INTEGRITY_INVALID: stored hash check is dated in the future');
  else if (check.value && nowTs - check.value.lastAttemptAt > HASH_CHECK_MAX_AGE_MS)
    reasons.push(`HASH_CHECK_STALE: the outcome hash check has not run for more than ${HASH_CHECK_MAX_AGE_MS / 60_000} minutes`);
  return { ok: reasons.length === 0, reasons, findings: { mismatched, tampered, unlinked },
    hashCheck: { checkedAt: check.value?.checkedAt ?? null, lastAttemptAt: check.value?.lastAttemptAt ?? null, lastError: check.value?.lastError ?? null }, evaluatedAt: nowTs };
}

/**
 * Background lane: verify every outcome hash and store the result under the engine write fence. A failed attempt is
 * stored too (keeping the last completed result), so the gate denies instead of trusting an old clean result.
 */
export function refreshOutcomeHashCheck(nowTs = Date.now(), fence?: LeaseFence): HashCheck {
  if (!positiveTime(nowTs)) throw new Error('INVALID_INTEGRITY_TIME');
  let result: HashCheck;
  try {
    const v = verifyTradeOutcomes();
    result = { checkedAt: nowTs, checked: v.checked, tampered: v.tampered, lastAttemptAt: nowTs, lastError: null };
  } catch (error) {
    const previous = readSetting(HASH_CHECK_KEY, isHashCheck).value;
    result = { checkedAt: previous?.checkedAt ?? null, checked: previous?.checked ?? 0, tampered: previous?.tampered ?? [], lastAttemptAt: nowTs,
      lastError: String((error as Error)?.message ?? error).slice(0, 200) || 'unknown error' };
  }
  tx(() => { assertWriteFence(fence); setSetting(HASH_CHECK_KEY, result); });
  return result;
}

/**
 * Owner acknowledgement of investigated findings (the route enforces step-up). Each entry must equal a current open
 * finding exactly, including both hashes, so the owner acknowledges only the version they reviewed. Re-evaluates at once.
 */
export function acknowledgeEvidenceFindings(actor: string, reviewed: Finding[], nowTs = Date.now()): EvidenceIntegrity {
  if (actor !== 'owner') throw new Error('only the owner may acknowledge evidence integrity findings');
  if (!reviewed.length || reviewed.length > MAX_ACKNOWLEDGE) throw new Error(`acknowledge between 1 and ${MAX_ACKNOWLEDGE} records`);
  // A record that cannot be hashed cannot be bound to a reviewed version, so it can only be repaired, not acknowledged.
  if (reviewed.some((f) => f.contentHash === null)) throw new Error('a record without a content hash cannot be acknowledged; repair it first');
  return tx(() => {
    const current = evaluateEvidenceIntegrity(nowTs);
    if (current.reasons.some((r) => r.startsWith('EVIDENCE_INTEGRITY_INVALID'))) throw new Error('stored integrity settings are malformed; repair them before acknowledging');
    const openFindings = [...current.findings.mismatched, ...current.findings.tampered];
    const stale = reviewed.filter((f) => !openFindings.some((o) => sameVersion(o, f)));
    if (stale.length) throw new Error(`not an open finding in the reviewed version (it may have changed): ${stale.slice(0, 10).map((f) => `${f.positionId}/${f.kind}`).join(', ')}`);
    const existing = getSetting<Acknowledgement[]>(ACK_KEY, []);
    const replaced = (a: Acknowledgement) => reviewed.some((f) => f.positionId === a.positionId && f.kind === a.kind);
    setSetting(ACK_KEY, [...existing.filter((a) => !replaced(a)), ...reviewed.map((f) => ({ ...f, acknowledgedAt: nowTs }))]);
    const issues = (id: string) => { try { return (JSON.parse(get<{ payload: string }>('SELECT payload FROM ditas_trade_outcomes WHERE position_id=?', id)?.payload ?? 'null')?.settlement?.issues ?? []) as string[]; } catch { return ['PAYLOAD_UNREADABLE']; } };
    audit(actor, 'evidence.integrity.acknowledge', { records: reviewed.map((f) => ({ ...f, settlementIssues: f.kind === 'MISMATCH' ? issues(f.positionId) : undefined })) });
    return evaluateEvidenceIntegrity(nowTs);
  });
}
