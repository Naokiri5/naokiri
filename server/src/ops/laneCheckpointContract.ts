import type { LeaseFence } from './lease.js';

export const BRAINOS_LANES = ['protection','positionBooks','ticker','scan','background','research'] as const;
export type BrainosLane = typeof BRAINOS_LANES[number];
export type LaneResult = 'COMPLETED' | 'FAILED';
export interface LaneCheckpoint {
  lane: BrainosLane;
  attempt: number;
  lease_holder: string;
  lease_acquired_at: number;
  lease_epoch: number;
  state: 'RUNNING' | LaneResult;
  started_at: number;
  finished_at: number | null;
  interrupted_attempts: number;
}
export interface LaneClaim { lane: BrainosLane; attempt: number; fence: LeaseFence }
export const sameGeneration = (row: LaneCheckpoint, fence: LeaseFence) =>
  row.lease_holder === fence.holder && row.lease_acquired_at === fence.acquired_at && row.lease_epoch === fence.epoch;

/** Shared monotonic dispatch policy; a redelivery never reuses a completed or ambiguous attempt. */
export function nextLaneAttempt(previous: LaneCheckpoint | undefined, fence: LeaseFence, expectedAttempt?: number) {
  if (previous?.state === 'RUNNING' && sameGeneration(previous,fence)) return null;
  const attempt = (previous?.attempt ?? 0) + 1;
  const interrupted = (previous?.interrupted_attempts ?? 0) + (previous?.state === 'RUNNING' ? 1 : 0);
  if (!Number.isSafeInteger(attempt) || !Number.isSafeInteger(interrupted)) throw new Error('Lane checkpoint counter overflow');
  if (expectedAttempt !== undefined && expectedAttempt !== attempt) return null;
  return {attempt,interrupted};
}
