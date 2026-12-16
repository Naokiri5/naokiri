import { describe, expect, it } from 'vitest';
import { laneDueAt, type LaneCheckpoint } from '../src/ops/laneCheckpointContract.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';

const fence: LeaseFence = { name: 'engine', holder: 'old', acquired_at: 100, epoch: 1 };
const completed: LaneCheckpoint = {
  lane: 'protection', attempt: 1, lease_holder: fence.holder, lease_acquired_at: fence.acquired_at,
  lease_epoch: fence.epoch, state: 'COMPLETED', started_at: 1000, finished_at: 1100, interrupted_attempts: 0,
};
describe('database-clock durable lane cadence', () => {
  it('fires at the exact start-to-start cadence and immediately after a takeover', () => {
    expect(laneDueAt(undefined, fence, 1000, 15_000)).toBe(true);
    expect(laneDueAt(completed, fence, 15_999, 15_000)).toBe(false);
    expect(laneDueAt(completed, fence, 16_000, 15_000)).toBe(true);
    expect(laneDueAt(completed, { ...fence, holder: 'new', epoch: 2 }, 1100, 15_000)).toBe(true);
  });
  it('never replays a running generation or starts on regressed/invalid time', () => {
    expect(laneDueAt({ ...completed, state: 'RUNNING', finished_at: null }, fence, 50_000, 15_000)).toBe(false);
    expect(() => laneDueAt(completed, fence, 1099, 15_000)).toThrow(/clock regression/);
    expect(() => laneDueAt(completed, fence, 1100, 0)).toThrow(/cadence/);
  });
});
