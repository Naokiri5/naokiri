import { config } from '../config.js';
import { getSetting, setSetting } from '../core/settings.js';
import { dbFilePath, getDb, inTransaction, tx } from '../db/db.js';
import { isShuttingDown } from '../ops/shutdown.js';

const USAGE_KEY = 'provider.anthropic.dailyRequests';
const UTC_DAY_MS = 86_400_000;

export interface AnthropicBudgetView {
  scope: 'SHARED_SQLITE_DATABASE';
  state: 'UNCONFIGURED' | 'AVAILABLE' | 'EXHAUSTED' | 'UNAVAILABLE';
  limit: number | null;
  used: number | null;
  resetsAt: number | null;
}

function dailyUsage() {
  const dayStart = Math.floor(Date.now() / UTC_DAY_MS) * UTC_DAY_MS;
  const resetsAt = dayStart + UTC_DAY_MS;
  if (!Number.isSafeInteger(resetsAt) || dayStart < 0) throw new Error('ANTHROPIC_BUDGET_CLOCK_INVALID');
  const stored = getSetting<unknown>(USAGE_KEY, undefined);
  if (stored === undefined) return { used: 0, dayStart, resetsAt };
  if (typeof stored !== 'object' || stored === null || Object.keys(stored).length !== 3 ||
      !('version' in stored) || stored.version !== 1 ||
      !('dayStart' in stored) || typeof stored.dayStart !== 'number' || !Number.isSafeInteger(stored.dayStart) ||
      stored.dayStart < 0 || stored.dayStart > dayStart || stored.dayStart % UTC_DAY_MS !== 0 ||
      !('used' in stored) || typeof stored.used !== 'number' || !Number.isSafeInteger(stored.used) || stored.used < 1) {
    throw new Error('ANTHROPIC_BUDGET_INVALID');
  }
  return { used: stored.dayStart === dayStart ? stored.used : 0, dayStart, resetsAt };
}

export function anthropicBudgetView(): AnthropicBudgetView {
  const limit = config.anthropicDailyRequestLimit;
  const unknown = { scope: 'SHARED_SQLITE_DATABASE' as const, limit: limit || null, used: null, resetsAt: null };
  if (limit === 0) return { ...unknown, state: 'UNCONFIGURED' };
  if (limit === null || !dbFilePath() || isShuttingDown()) return { ...unknown, state: 'UNAVAILABLE' };
  try {
    const { used, resetsAt } = dailyUsage();
    return { scope: unknown.scope, state: used >= limit ? 'EXHAUSTED' : 'AVAILABLE', limit, used, resetsAt };
  } catch {
    return { ...unknown, state: 'UNAVAILABLE' };
  }
}

/** Reserve in the canonical database and finish the commit before any optional external I/O. */
export function reserveAnthropicRequest(): 'RESERVED' | 'UNCONFIGURED' | 'EXHAUSTED' | 'UNAVAILABLE' {
  const limit = config.anthropicDailyRequestLimit;
  if (limit === 0) return 'UNCONFIGURED';
  // Joining an outer write would allow rollback after dispatch. tx() also refuses a read snapshot.
  if (limit === null || !dbFilePath() || isShuttingDown() || inTransaction()) return 'UNAVAILABLE';
  try {
    const db = getDb();
    const originalTimeout = db.prepare('PRAGMA busy_timeout').get()?.timeout;
    if (typeof originalTimeout !== 'number' || !Number.isSafeInteger(originalTimeout) || originalTimeout < 0) return 'UNAVAILABLE';
    // Do not block the engine thread on an optional call while another process owns the SQLite write lock.
    db.exec('PRAGMA busy_timeout=0');
    try {
      return tx(() => {
        const { used, dayStart } = dailyUsage();
        if (used >= limit) return 'EXHAUSTED';
        setSetting(USAGE_KEY, { version: 1, dayStart, used: used + 1 });
        return 'RESERVED';
      });
    } finally {
      db.exec(`PRAGMA busy_timeout=${originalTimeout}`);
    }
  } catch {
    return 'UNAVAILABLE';
  }
}
