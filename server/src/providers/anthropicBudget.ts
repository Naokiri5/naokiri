import { config } from '../config.js';
import { dbFilePath } from '../db/db.js';
import { isShuttingDown } from '../ops/shutdown.js';
import { dailyUsage, reserveProviderRequest } from './requestBudget.js';

const USAGE_KEY = 'provider.anthropic.dailyRequests';

export interface AnthropicBudgetView {
  scope: 'SHARED_SQLITE_DATABASE';
  state: 'UNCONFIGURED' | 'AVAILABLE' | 'EXHAUSTED' | 'UNAVAILABLE';
  limit: number | null;
  used: number | null;
  resetsAt: number | null;
}

export function anthropicBudgetView(): AnthropicBudgetView {
  const limit = config.anthropicDailyRequestLimit;
  const unknown = { scope: 'SHARED_SQLITE_DATABASE' as const, limit: limit || null, used: null, resetsAt: null };
  if (limit === 0) return { ...unknown, state: 'UNCONFIGURED' };
  if (limit === null || !dbFilePath() || isShuttingDown()) return { ...unknown, state: 'UNAVAILABLE' };
  try {
    const { used, resetsAt } = dailyUsage(USAGE_KEY);
    return { scope: unknown.scope, state: used >= limit ? 'EXHAUSTED' : 'AVAILABLE', limit, used, resetsAt };
  } catch {
    return { ...unknown, state: 'UNAVAILABLE' };
  }
}

export function reserveAnthropicRequest() {
  return reserveProviderRequest(USAGE_KEY, config.anthropicDailyRequestLimit);
}
