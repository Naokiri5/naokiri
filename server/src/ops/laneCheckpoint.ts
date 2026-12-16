import { get, run, tx } from '../db/db.js';
import { assertWriteFence, LeaseLostError, type LeaseFence } from './lease.js';

import { BRAINOS_LANES, nextLaneAttempt, type BrainosLane, type LaneResult, type LaneCheckpoint, type LaneClaim } from './laneCheckpointContract.js';
export { BRAINOS_LANES, type BrainosLane, type LaneResult, type LaneCheckpoint, type LaneClaim } from './laneCheckpointContract.js';
export const laneCheckpoint = (lane: BrainosLane) => get<LaneCheckpoint>('SELECT * FROM brainos_lane_checkpoints WHERE lane=?', lane);
const requireEngine = (fence: LeaseFence) => {
  if (fence.name !== 'engine') throw new LeaseLostError();
  assertWriteFence(fence);
};

/** Persist at most six checkpoints; a new fenced generation records, but never replays, an ambiguous predecessor. */
export function claimLaneCheckpoint(lane: BrainosLane, fence: LeaseFence, expectedAttempt?: number): LaneClaim | null {
  if (!BRAINOS_LANES.includes(lane)) throw new Error('Unknown BrainOS lane');
  return tx(() => {
    requireEngine(fence);
    const next = nextLaneAttempt(laneCheckpoint(lane), fence, expectedAttempt);
    if (!next) return null;
    const {attempt,interrupted} = next;
    run(`INSERT INTO brainos_lane_checkpoints(lane,attempt,lease_holder,lease_acquired_at,lease_epoch,state,started_at,finished_at,interrupted_attempts)
      VALUES(?,?,?,?,?,'RUNNING',?,NULL,?) ON CONFLICT(lane) DO UPDATE SET
      attempt=excluded.attempt,lease_holder=excluded.lease_holder,lease_acquired_at=excluded.lease_acquired_at,
      lease_epoch=excluded.lease_epoch,state='RUNNING',started_at=excluded.started_at,finished_at=NULL,
      interrupted_attempts=excluded.interrupted_attempts`,lane,attempt,fence.holder,fence.acquired_at,fence.epoch,Date.now(),interrupted);
    return {lane,attempt,fence};
  });
}

/** CAS completion under the very same engine fence; a replaced process cannot certify a successor's work. */
export function finishLaneCheckpoint(claim: LaneClaim, result: LaneResult): boolean {
  if (result !== 'COMPLETED' && result !== 'FAILED') throw new Error('Unknown checkpoint outcome');
  return tx(() => {
    requireEngine(claim.fence);
    const outcome = run(`UPDATE brainos_lane_checkpoints SET state=?,finished_at=?
      WHERE lane=? AND attempt=? AND state='RUNNING' AND lease_holder=? AND lease_acquired_at=? AND lease_epoch=?`,
      result,Date.now(),claim.lane,claim.attempt,claim.fence.holder,claim.fence.acquired_at,claim.fence.epoch);
    return Number(outcome.changes) === 1;
  });
}
