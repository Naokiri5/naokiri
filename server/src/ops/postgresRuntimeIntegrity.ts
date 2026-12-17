/**
 * PostgreSQL rehearsal reader for the runtime integrity latch the risk gate consults (BrainOS G2). Reads the stored
 * result on the caller's query and applies the incumbent verdict (runtimeIntegrityFrom), so a malformed, failed,
 * future-dated or stale result denies exactly as in SQLite. Not wired into any runtime path.
 */
import { validatedSettingFrom } from '../core/settings.js';
import type { LeaseFence } from './leaseContract.js';
import type { PgQuery } from './postgresMigration.js';
import { isRuntimeIntegrityRecord, runtimeIntegrityFrom, RUNTIME_INTEGRITY_KEY, type RuntimeIntegrityStatus } from './runtimeIntegrity.js';

export async function postgresRuntimeIntegrity(query: PgQuery, nowTs: number, fence?: LeaseFence): Promise<RuntimeIntegrityStatus> {
  const row = (await query('SELECT value FROM settings WHERE key=$1', [RUNTIME_INTEGRITY_KEY]))[0] as { value: unknown } | undefined;
  const { value, invalid } = validatedSettingFrom(row, isRuntimeIntegrityRecord);
  return runtimeIntegrityFrom({ record: value, invalid }, nowTs, fence);
}
