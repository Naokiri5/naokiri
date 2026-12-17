import { classifyStorage, type StorageStatus } from './storage.js';
import type { PgQuery } from './postgresMigration.js';
import { postgresInteger } from './postgresRehearsalSession.js';

/**
 * Storage capacity of the authoritative PostgreSQL database, in the incumbent StorageStatus shape (ops/storage.ts).
 *
 * A managed PostgreSQL host does not expose its disk, so capacity is measured against the plan's storage quota, which
 * the operator states in MIA_POSTGRES_STORAGE_QUOTA_MB: used = pg_database_size(current_database()), free = quota − used,
 * and the same CRITICAL/LOW thresholds as the SQLite volume apply. A missing or invalid quota, or a failed read, is
 * UNKNOWN, which the risk gate treats as CRITICAL (storageBlocksEntries): new exposure is refused, protection keeps running.
 */
const MB = 1024 * 1024;
export const POSTGRES_STORAGE_QUOTA_ENV = 'MIA_POSTGRES_STORAGE_QUOTA_MB';

/** The stated quota in bytes, or null when it is missing or not a positive whole number of megabytes. */
export function postgresStorageQuotaBytes(source: Record<string, string | undefined> = process.env): number | null {
  const raw = source[POSTGRES_STORAGE_QUOTA_ENV]?.trim();
  if (!raw || !/^[1-9][0-9]{0,8}$/.test(raw)) return null;
  return Number(raw) * MB;
}

const unknown = (checkedAt: number, databaseBytes: number | null = null): StorageStatus =>
  ({ level: 'UNKNOWN', freeBytes: null, totalBytes: null, databaseBytes, checkedAt });

/** Never throws: a failed or implausible read is UNKNOWN. */
export async function postgresStorageStatus(query: PgQuery, quotaBytes: number | null, nowTs: number): Promise<StorageStatus> {
  let databaseBytes: number;
  try {
    const [row] = await query('SELECT pg_database_size(current_database())::text AS bytes');
    databaseBytes = postgresInteger(row?.bytes);
  } catch {
    return unknown(nowTs);
  }
  if (!Number.isSafeInteger(databaseBytes) || databaseBytes < 0) return unknown(nowTs);
  if (quotaBytes === null || !Number.isSafeInteger(quotaBytes) || quotaBytes <= 0) return unknown(nowTs, databaseBytes);
  const freeBytes = Math.max(0, quotaBytes - databaseBytes);
  return { level: classifyStorage(freeBytes, quotaBytes), freeBytes, totalBytes: quotaBytes, databaseBytes, checkedAt: nowTs };
}
