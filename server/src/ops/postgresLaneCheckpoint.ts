import { BRAINOS_LANES, assertLaneClock, laneDueAt, nextLaneAttempt, sameGeneration, type BrainosLane, type LaneCheckpoint, type LaneClaim, type LaneResult } from './laneCheckpointContract.js';
import type { LeaseFence } from './leaseContract.js';
import { ownsFenceAt } from './leaseContract.js';
import type { PgQuery } from './postgresMigration.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from './postgresRehearsalSession.js';
import { lockPostgresFence } from './postgresLease.js';

export interface LaneDispatch {
  lane: BrainosLane;
  attempt: number;
  fence: LeaseFence;
  queuedAt: number;
}

function validateLane(lane: BrainosLane) {
  if (!BRAINOS_LANES.includes(lane)) throw new Error('Unknown BrainOS lane');
}

function validAttempt(attempt: number) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Invalid durable attempt');
}

async function readCheckpoint(query: PgQuery, lane: BrainosLane): Promise<LaneCheckpoint | undefined> {
  const raw = (await query(`SELECT lane,attempt::text,lease_holder,lease_acquired_at::text,lease_epoch::text,state,
    started_at::text,finished_at::text,interrupted_attempts::text FROM brainos_lane_checkpoints WHERE lane=$1 FOR UPDATE`, [lane]))[0];
  if (!raw) return undefined;
  if (raw.lane !== lane || typeof raw.lease_holder !== 'string' || !raw.lease_holder ||
      (raw.state !== 'RUNNING' && raw.state !== 'COMPLETED' && raw.state !== 'FAILED'))
    throw new Error('Invalid durable checkpoint');
  const previous: LaneCheckpoint = {
    lane, attempt: postgresInteger(raw.attempt), lease_holder: raw.lease_holder,
    lease_acquired_at: postgresInteger(raw.lease_acquired_at), lease_epoch: postgresInteger(raw.lease_epoch),
    state: raw.state, started_at: postgresInteger(raw.started_at),
    finished_at: raw.finished_at === null ? null : postgresInteger(raw.finished_at),
    interrupted_attempts: postgresInteger(raw.interrupted_attempts),
  };
  if (previous.attempt < 1 || previous.lease_acquired_at < 0 || previous.lease_epoch < 0 ||
      previous.started_at < previous.lease_acquired_at || previous.interrupted_attempts < 0 ||
      ((previous.state === 'RUNNING') !== (previous.finished_at === null)) ||
      (previous.finished_at !== null && previous.finished_at < previous.started_at))
    throw new Error('Invalid durable checkpoint');
  return previous;
}

function readDispatch(raw: Record<string, unknown>): LaneDispatch {
  const lane = raw.lane as BrainosLane;
  validateLane(lane);
  const attempt = postgresInteger(raw.attempt);
  validAttempt(attempt);
  if (typeof raw.lease_holder !== 'string' || !raw.lease_holder) throw new Error('Invalid dispatch holder');
  const acquired = postgresInteger(raw.lease_acquired_at);
  const epoch = postgresInteger(raw.lease_epoch);
  const queuedAt = postgresInteger(raw.queued_at);
  if (acquired < 0 || epoch < 0 || queuedAt < acquired) throw new Error('Invalid dispatch fence');
  return { lane, attempt, fence: { name: 'engine', holder: raw.lease_holder, acquired_at: acquired, epoch }, queuedAt };
}

const selectDispatch = `SELECT lane,attempt::text,lease_holder,lease_acquired_at::text,lease_epoch::text,queued_at::text
  FROM brainos_lane_dispatches`;
const canonicalFence = (fence: LeaseFence): LeaseFence => ({
  name: fence.name, holder: fence.holder, acquired_at: fence.acquired_at, epoch: fence.epoch,
});
const equalFence = (left: LeaseFence, right: LeaseFence) =>
  left.name === right.name && left.holder === right.holder && left.acquired_at === right.acquired_at && left.epoch === right.epoch;

/** Canonical bounded queue + checkpoint on one dedicated isolated PostgreSQL session. No order authority. */
export class PostgresLaneCheckpoints {
  constructor(private readonly session: PostgresRehearsalSession) {}
  private async transaction<T>(fence: LeaseFence, action: (query: PgQuery, now: number) => Promise<T>): Promise<T> {
    if (fence.name !== 'engine') throw new Error('Engine lease required');
    return this.session.transaction(async query => {
      const { lease, now } = await lockPostgresFence(query, fence);
      const outcome = await action(query, now);
      if (!ownsFenceAt(lease, fence, await postgresClock(query))) throw new Error('Engine lease lost');
      return outcome;
    });
  }
  /** Persist one intent per lane. Retransmission returns the same token; a successor may replace only a stale intent. */
  async schedule(lane: BrainosLane, fence: LeaseFence): Promise<LaneDispatch | null> {
    return this.scheduleInternal(lane, fence);
  }

  /** A durable periodic wake can only create a new intent when the lane is due.
   * Event-driven wakes use schedule() and still share the same one-intent queue. */
  async scheduleDue(lane: BrainosLane, fence: LeaseFence, cadenceMs: number): Promise<LaneDispatch | null> {
    if (!Number.isSafeInteger(cadenceMs) || cadenceMs <= 0) throw new Error('Invalid lane cadence');
    return this.scheduleInternal(lane, fence, cadenceMs);
  }

  private async scheduleInternal(lane: BrainosLane, fence: LeaseFence, cadenceMs?: number): Promise<LaneDispatch | null> {
    validateLane(lane);
    return this.transaction(fence, async (query, now) => {
      const previous = await readCheckpoint(query, lane);
      assertLaneClock(previous, now);
      const next = nextLaneAttempt(previous, fence);
      if (!next) return null;
      const raw = (await query(selectDispatch + ' WHERE lane=$1 FOR UPDATE', [lane]))[0];
      if (raw) {
        const pending = readDispatch(raw);
        assertLaneClock(previous, now, pending.queuedAt);
        if (equalFence(pending.fence, fence)) {
          if (pending.attempt !== next.attempt) throw new Error('Inconsistent queued attempt');
          return pending;
        }
      }
      if (cadenceMs !== undefined && !laneDueAt(previous, fence, now, cadenceMs)) return null;
      await query(`INSERT INTO brainos_lane_dispatches(lane,attempt,lease_holder,lease_acquired_at,lease_epoch,queued_at)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(lane) DO UPDATE SET attempt=excluded.attempt,
        lease_holder=excluded.lease_holder,lease_acquired_at=excluded.lease_acquired_at,lease_epoch=excluded.lease_epoch,queued_at=excluded.queued_at`,
        [lane, next.attempt, fence.holder, fence.acquired_at, fence.epoch, now]);
      return { lane, attempt: next.attempt, fence: canonicalFence(fence), queuedAt: now };
    });
  }

  /** Resume only the current generation's pending transport messages after invocation restart. */
  async pending(fence: LeaseFence): Promise<LaneDispatch[]> {
    return this.transaction(fence, async (query, now) => {
      const pending = (await query(selectDispatch + ' WHERE lease_holder=$1 AND lease_acquired_at=$2 AND lease_epoch=$3 ORDER BY lane',
        [fence.holder, fence.acquired_at, fence.epoch])).map(readDispatch);
      for (const dispatch of pending) assertLaneClock(undefined, now, dispatch.queuedAt);
      return pending;
    });
  }

  /** Claim and consume the exact persistent intent atomically. A redelivery cannot replay financial side effects. */
  async claim(lane: BrainosLane, fence: LeaseFence, expectedAttempt: number): Promise<LaneClaim | null> {
    validateLane(lane);
    validAttempt(expectedAttempt);
    return this.transaction(fence, async (query, now) => {
      const previous = await readCheckpoint(query, lane);
      const raw = (await query(selectDispatch + ' WHERE lane=$1 FOR UPDATE', [lane]))[0];
      if (!raw) return null;
      const dispatch = readDispatch(raw);
      assertLaneClock(previous, now, dispatch.queuedAt);
      if (!equalFence(dispatch.fence, fence) || dispatch.attempt !== expectedAttempt) return null;
      const next = nextLaneAttempt(previous, fence, expectedAttempt);
      if (!next) throw new Error('Inconsistent queued attempt');
      await query(`INSERT INTO brainos_lane_checkpoints(lane,attempt,lease_holder,lease_acquired_at,lease_epoch,state,started_at,finished_at,interrupted_attempts)
        VALUES($1,$2,$3,$4,$5,'RUNNING',$6,NULL,$7) ON CONFLICT(lane) DO UPDATE SET
        attempt=excluded.attempt,lease_holder=excluded.lease_holder,lease_acquired_at=excluded.lease_acquired_at,lease_epoch=excluded.lease_epoch,
        state='RUNNING',started_at=excluded.started_at,finished_at=NULL,interrupted_attempts=excluded.interrupted_attempts`,
        [lane, next.attempt, fence.holder, fence.acquired_at, fence.epoch, now, next.interrupted]);
      await query('DELETE FROM brainos_lane_dispatches WHERE lane=$1', [lane]);
      return { lane, attempt: next.attempt, fence: canonicalFence(fence) };
    });
  }

  async finish(claim: LaneClaim, result: LaneResult): Promise<boolean> {
    validateLane(claim.lane);
    validAttempt(claim.attempt);
    if (result !== 'COMPLETED' && result !== 'FAILED') throw new Error('Invalid durable outcome');
    return this.transaction(claim.fence, async (query, now) => {
      const previous = await readCheckpoint(query, claim.lane);
      if (!previous || !sameGeneration(previous, claim.fence) || previous.attempt !== claim.attempt ||
          previous.state !== 'RUNNING') return false;
      if (now < previous.started_at) throw new Error('Invalid checkpoint completion time');
      const rows = await query(`UPDATE brainos_lane_checkpoints SET state=$1,finished_at=$2
        WHERE lane=$3 AND attempt=$4 AND state='RUNNING' AND lease_holder=$5 AND lease_acquired_at=$6 AND lease_epoch=$7 RETURNING lane`,
        [result, now, claim.lane, claim.attempt, claim.fence.holder, claim.fence.acquired_at, claim.fence.epoch]);
      return rows.length === 1;
    });
  }
}
