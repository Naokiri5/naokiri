import { BRAINOS_LANES, nextLaneAttempt, type BrainosLane, type LaneCheckpoint, type LaneClaim, type LaneResult } from './laneCheckpointContract.js';
import type { LeaseFence } from './lease.js';
import type { PgQuery } from './postgresMigration.js';

/** Rehearsal adapter for the same canonical lane table. Never imports the single-host runtime or opens SQLite. */
export class PostgresLaneCheckpoints {
  private busy = false;
  constructor(private readonly query: PgQuery, private readonly schema: string) {
    if (!/^mia_rehearsal_[a-z][a-z0-9_]{0,35}$/.test(schema)) throw new Error('Only an isolated migration rehearsal is permitted');
  }
  private async transaction<T>(fence: LeaseFence, action: (now:number) => Promise<T>): Promise<T> {
    if (this.busy) throw new Error('Concurrent operations require separate dedicated PostgreSQL connections');
    this.busy = true;
    let started = false, committing = false;
    try {
      await this.query('BEGIN');
      started = true;
      await this.query(`SET LOCAL search_path TO "${this.schema}", pg_catalog`);
      if (fence.name !== 'engine') throw new Error('Engine lease required');
      // All lane claims, completion and future lease takeover must lock this one canonical lease row.
      const current = (await this.query(`SELECT holder, acquired_at::text, renewed_at::text, expires_at::text, epoch::text
        FROM runtime_leases WHERE name='engine' FOR UPDATE`))[0];
      const now = Number((await this.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text AS now'))[0]?.now);
      const acquired = Number(current?.acquired_at), renewed = Number(current?.renewed_at), expiry = Number(current?.expires_at), epoch = Number(current?.epoch);
      if (!current || current.holder !== fence.holder || acquired !== fence.acquired_at || epoch !== fence.epoch ||
          ![now,acquired,renewed,expiry,epoch].every(Number.isSafeInteger) || acquired < 0 || epoch < 0 ||
          acquired > renewed || renewed > now || expiry <= renewed || expiry < now)
        throw new Error('Engine lease lost');
      const outcome = await action(now);
      committing = true;
      await this.query('COMMIT');
      return outcome;
    } catch (error) {
      if (committing) throw new Error('Lane checkpoint commit outcome unconfirmed; do not replay blindly');
      if (started) {
        try { await this.query('ROLLBACK'); } catch { throw new Error('Lane checkpoint rollback outcome unconfirmed'); }
      }
      throw error;
    } finally { this.busy = false; }
  }
  /** expectedAttempt is supplied by the durable scheduler, not inferred on retry. */
  async claim(lane: BrainosLane, fence: LeaseFence, expectedAttempt: number): Promise<LaneClaim|null> {
    if (!BRAINOS_LANES.includes(lane) || !Number.isSafeInteger(expectedAttempt) || expectedAttempt < 1) throw new Error('Invalid durable dispatch');
    return this.transaction(fence,async now => {
      const raw = (await this.query(`SELECT lane,attempt::text,lease_holder,lease_acquired_at::text,lease_epoch::text,state,
        started_at::text,finished_at::text,interrupted_attempts::text FROM brainos_lane_checkpoints WHERE lane=$1 FOR UPDATE`,[lane]))[0];
      const previous = raw ? {
        ...raw, attempt:Number(raw.attempt), lease_acquired_at:Number(raw.lease_acquired_at), lease_epoch:Number(raw.lease_epoch),
        started_at:Number(raw.started_at), finished_at:raw.finished_at===null?null:Number(raw.finished_at), interrupted_attempts:Number(raw.interrupted_attempts),
      } as LaneCheckpoint : undefined;
      if (previous && ![previous.attempt,previous.lease_acquired_at,previous.lease_epoch,previous.started_at,previous.interrupted_attempts].every(Number.isSafeInteger))
        throw new Error('Invalid durable checkpoint');
      const next = nextLaneAttempt(previous,fence,expectedAttempt);
      if (!next) return null;
      await this.query(`INSERT INTO brainos_lane_checkpoints(lane,attempt,lease_holder,lease_acquired_at,lease_epoch,state,started_at,finished_at,interrupted_attempts)
        VALUES($1,$2,$3,$4,$5,'RUNNING',$6,NULL,$7) ON CONFLICT(lane) DO UPDATE SET
        attempt=excluded.attempt,lease_holder=excluded.lease_holder,lease_acquired_at=excluded.lease_acquired_at,lease_epoch=excluded.lease_epoch,
        state='RUNNING',started_at=excluded.started_at,finished_at=NULL,interrupted_attempts=excluded.interrupted_attempts`,
        [lane,next.attempt,fence.holder,fence.acquired_at,fence.epoch,now,next.interrupted]);
      return {lane,attempt:next.attempt,fence};
    });
  }
  async finish(claim: LaneClaim, result: LaneResult): Promise<boolean> {
    if (result !== 'COMPLETED' && result !== 'FAILED') throw new Error('Invalid durable outcome');
    return this.transaction(claim.fence,async now => {
      const rows=await this.query(`UPDATE brainos_lane_checkpoints SET state=$1,finished_at=$2
        WHERE lane=$3 AND attempt=$4 AND state='RUNNING' AND lease_holder=$5 AND lease_acquired_at=$6 AND lease_epoch=$7 RETURNING lane`,
        [result,now,claim.lane,claim.attempt,claim.fence.holder,claim.fence.acquired_at,claim.fence.epoch]);
      return rows.length === 1;
    });
  }
}
