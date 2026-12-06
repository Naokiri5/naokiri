/**
 * Helpers shared by every isolated PostgreSQL rehearsal unit of work (settlement, approvals, marks, policy). This module
 * writes no financial table itself; it fixes the common lock order, the audit-chain append and the request-clock bound so
 * that every unit serializes the same way.
 */
import { auditRecord } from '../core/audit.js';
import { QUALITY_LIMITS } from '../market/quality.js';
import { postgresClock } from '../ops/postgresRehearsalSession.js';
import type { PgQuery } from '../ops/postgresMigration.js';

/** A request clock may lag the database by the executable quote-age bound, but never run ahead of it. */
const FUTURE_SKEW_MS = 5_000;
export const requestClockDenial = (at: number, dbNow: number) =>
  !Number.isSafeInteger(at) || at - dbNow > FUTURE_SKEW_MS || dbNow - at > QUALITY_LIMITS.maxExecQuoteAgeMs;

/** Lock order shared by every financial unit after the fence and session: ledger, then audit. */
export async function lockFinancialTables(query: PgQuery) {
  await query('LOCK TABLE ledger_entries IN SHARE ROW EXCLUSIVE MODE');
  await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
}

/** Append one hash-chained audit row under the caller's audit_log lock (same record shape as core/audit.ts). */
export async function appendPostgresAudit(query: PgQuery, actor: string, action: string, detail: unknown, unverified: string) {
  const previous = (await query('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1'))[0];
  if (previous && (typeof previous.hash !== 'string' || !/^[a-f0-9]{64}$/.test(previous.hash))) throw new Error(unverified);
  const audit = auditRecord(previous ? String(previous.hash) : null, await postgresClock(query), actor, action, detail);
  await query('INSERT INTO audit_log(ts,actor,action,detail,prev_hash,hash) VALUES($1,$2,$3,$4,$5,$6)',
    [audit.ts, audit.actor, audit.action, audit.detail, audit.prev_hash, audit.hash]);
}
