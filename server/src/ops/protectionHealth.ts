import { config } from '../config.js';
import { readSnapshot } from '../db/db.js';
import { QUALITY_LIMITS } from '../market/quality.js';
import { currentLease } from './lease.js';
import { ownsFenceAt, type LeaseFence } from './leaseContract.js';
import { laneCheckpoint } from './laneCheckpoint.js';
import { sameGeneration, type LaneCheckpoint } from './laneCheckpointContract.js';

/** One clock contract for readiness, scheduler, preflight and the existing OMS boundary. */
export const protectionIntervalMs = () => Math.max(1_000, Math.min(config.tickerIntervalMs, Math.floor(QUALITY_LIMITS.maxExecBookAgeMs / 3)));
export const protectionMaxAgeMs = () => protectionIntervalMs() * 3;
export function currentProtectionHeartbeat(lastAt: number, failing: boolean, at: number) {
  return failing === false && Number.isSafeInteger(at) && at > 0 &&
    Number.isSafeInteger(lastAt) && lastAt > 0 && lastAt <= at && at - lastAt <= protectionMaxAgeMs();
}

/** A completed protective attempt must belong to the current lease generation.
 * A RUNNING/FAILED/missing checkpoint is not evidence, even if local timestamps are fresh.
 * This is readiness evidence, not authorization or an alternative protection worker.
 */
export function currentProtectionCheckpoint(row: LaneCheckpoint | undefined, fence: LeaseFence, at: number) {
  return !!row && fence.name === 'engine' && row.lane === 'protection' && row.state === 'COMPLETED' &&
    sameGeneration(row, fence) && Number.isSafeInteger(row.attempt) && row.attempt > 0 &&
    Number.isSafeInteger(row.started_at) && row.started_at >= fence.acquired_at &&
    row.finished_at !== null && row.finished_at >= row.started_at &&
    currentProtectionHeartbeat(row.finished_at, false, at) &&
    // A long-running pass may have evaluated its first position at start.
    // Completing it late must not renew the freshness of that older evidence.
    currentProtectionHeartbeat(row.started_at, false, at);
}

/** Local heartbeat must be from that completed attempt, not a prior generation. */
export function protectionCheckpointMatchesMonitor(row: LaneCheckpoint | undefined, monitorAt: number) {
  return !!row && row.finished_at !== null && monitorAt >= row.started_at && monitorAt <= row.finished_at;
}

/** Read both facts in the same snapshot. Call inside the incumbent OMS transaction
 * for new online exposure; never call for protective exits.
 */
export function hasCurrentProtection(fence: LeaseFence, at: number, monitorAt?: number): boolean {
  try {
    return readSnapshot(() => {
      const row = laneCheckpoint('protection');
      return ownsFenceAt(currentLease('engine'), fence, at) && currentProtectionCheckpoint(row, fence, at) &&
        (monitorAt === undefined || protectionCheckpointMatchesMonitor(row, monitorAt));
    });
  } catch { return false; }
}
