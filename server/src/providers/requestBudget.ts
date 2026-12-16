import { getSetting, setSetting } from '../core/settings.js';
import { dbFilePath, getDb, inTransaction, tx } from '../db/db.js';
import { isShuttingDown } from '../ops/shutdown.js';

const UTC_DAY_MS = 86_400_000;

export function dailyUsage(key: string, cumulative = false) {
  const dayStart = Math.floor(Date.now() / UTC_DAY_MS) * UTC_DAY_MS;
  const resetsAt = dayStart + UTC_DAY_MS;
  if (!Number.isSafeInteger(resetsAt) || dayStart < 0) throw new Error('PROVIDER_BUDGET_CLOCK_INVALID');
  const stored = getSetting<unknown>(key, undefined);
  if (stored === undefined) return { used: 0, total: 0, dayStart, resetsAt };
  if (typeof stored !== 'object' || stored === null || Object.keys(stored).length !== (cumulative ? 4 : 3) ||
      !('version' in stored) || stored.version !== 1 ||
      !('dayStart' in stored) || typeof stored.dayStart !== 'number' || !Number.isSafeInteger(stored.dayStart) ||
      stored.dayStart < 0 || stored.dayStart > dayStart || stored.dayStart % UTC_DAY_MS !== 0 ||
      !('used' in stored) || typeof stored.used !== 'number' || !Number.isSafeInteger(stored.used) || stored.used < 1) {
    throw new Error('PROVIDER_BUDGET_INVALID');
  }
  const total = cumulative && 'total' in stored ? stored.total : 0;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || (cumulative && total < stored.used))
    throw new Error('PROVIDER_TOTAL_INVALID');
  return { total, used: stored.dayStart === dayStart ? stored.used : 0, dayStart, resetsAt };
}

/** Reserve in the canonical database and finish the commit before any optional external I/O. */
export function reserveProviderRequest(key: string, limit: number | null, totalLimit?: number | null): 'RESERVED' | 'UNCONFIGURED' | 'EXHAUSTED' | 'UNAVAILABLE' {
  if (limit === 0 || totalLimit === 0) return 'UNCONFIGURED';
  // Joining an outer write would allow rollback after dispatch. tx() also refuses a read snapshot.
  if (limit === null || totalLimit === null || !dbFilePath() || isShuttingDown() || inTransaction()) return 'UNAVAILABLE';
  try {
    const db = getDb();
    const originalTimeout = db.prepare('PRAGMA busy_timeout').get()?.timeout;
    if (typeof originalTimeout !== 'number' || !Number.isSafeInteger(originalTimeout) || originalTimeout < 0) return 'UNAVAILABLE';
    // Do not block the engine thread on an optional call while another process owns the SQLite write lock.
    db.exec('PRAGMA busy_timeout=0');
    try {
      return tx(() => {
        const { used, dayStart, total } = dailyUsage(key, totalLimit !== undefined);
        if (used >= limit || (totalLimit !== undefined && total >= totalLimit)) return 'EXHAUSTED';
        setSetting(key, { version: 1, dayStart, used: used + 1, ...(totalLimit !== undefined ? { total: total + 1 } : {}) });
        return 'RESERVED';
      });
    } finally {
      db.exec(`PRAGMA busy_timeout=${originalTimeout}`);
    }
  } catch {
    return 'UNAVAILABLE';
  }
}
