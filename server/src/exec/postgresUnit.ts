/**
 * Helpers shared by every isolated PostgreSQL rehearsal unit of work (settlement, approvals, marks, policy). This module
 * writes no financial table itself; it fixes the common lock order, the audit-chain append and the request-clock bound so
 * that every unit serializes the same way.
 */
import { QUALITY_LIMITS } from '../market/quality.js';
import type { PgQuery } from '../ops/postgresMigration.js';

export { appendPostgresAudit } from '../core/postgresAudit.js';

/** A request clock may lag the database by the executable quote-age bound, but never run ahead of it. */
const FUTURE_SKEW_MS = 5_000;
export const requestClockDenial = (at: number, dbNow: number) =>
  !Number.isSafeInteger(at) || at - dbNow > FUTURE_SKEW_MS || dbNow - at > QUALITY_LIMITS.maxExecQuoteAgeMs;

/** Lock order shared by every financial unit after the fence and session: ledger, then audit. */
export async function lockFinancialTables(query: PgQuery) {
  await query('LOCK TABLE ledger_entries IN SHARE ROW EXCLUSIVE MODE');
  await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
}
