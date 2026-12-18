import type { PgQuery } from './postgresMigration.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from './postgresRehearsalSession.js';
import { matchesGeneration, ownsFenceAt, proposeLease, validateLeaseRequest, type Lease, type LeaseFence } from './leaseContract.js';

/** Lock order for every shared-runtime writer: persistent epoch, then current lease, then domain rows. */
async function lockLease(query: PgQuery, name: string, lock = true): Promise<{ current: Lease | null; epoch: number } | null> {
  const forUpdate = lock ? ' FOR UPDATE' : '';
  const counter = (await query(`SELECT epoch::text AS epoch FROM runtime_lease_epochs WHERE name=$1${forUpdate}`, [name]))[0];
  if (!counter) return null;
  const epoch = postgresInteger(counter.epoch);
  const raw = (await query(`SELECT name,holder,acquired_at::text,renewed_at::text,expires_at::text,epoch::text
    FROM runtime_leases WHERE name=$1${forUpdate}`, [name]))[0];
  if (epoch < 0) throw new Error('Invalid lease epoch');
  if (!raw) return { current: null, epoch };
  if (raw.name !== name || typeof raw.holder !== 'string' || !raw.holder)
    throw new Error('Invalid persisted lease identity');
  const current: Lease = {
    name, holder: raw.holder, acquired_at: postgresInteger(raw.acquired_at),
    renewed_at: postgresInteger(raw.renewed_at), expires_at: postgresInteger(raw.expires_at), epoch: postgresInteger(raw.epoch),
  };
  if (current.epoch !== epoch) throw new Error('Inconsistent lease epoch; reconcile before resuming');
  return { current, epoch };
}

/** The current lease without locking it (read-only snapshots); the same validation as the writers. */
export async function readPostgresLease(query: PgQuery, name: string): Promise<Lease | null> {
  return (await lockLease(query, name, false))?.current ?? null;
}

/** Require and hold the exact generation under the same transaction that writes a durable checkpoint. */
export async function lockPostgresFence(query: PgQuery, fence: LeaseFence) {
  const locked = await lockLease(query, fence.name);
  const now = await postgresClock(query);
  if (!locked || !ownsFenceAt(locked.current, fence, now)) throw new Error('Engine lease lost');
  return { lease: locked.current!, now };
}

async function persistLease(query: PgQuery, lease: Lease, previousEpoch: number) {
  if (lease.epoch !== previousEpoch)
    await query('UPDATE runtime_lease_epochs SET epoch=$1 WHERE name=$2', [lease.epoch, lease.name]);
  await query(`INSERT INTO runtime_leases(name,holder,acquired_at,renewed_at,expires_at,epoch) VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(name) DO UPDATE SET holder=excluded.holder,acquired_at=excluded.acquired_at,
    renewed_at=excluded.renewed_at,expires_at=excluded.expires_at,epoch=excluded.epoch`,
    [lease.name, lease.holder, lease.acquired_at, lease.renewed_at, lease.expires_at, lease.epoch]);
  if (!ownsFenceAt(lease, lease, await postgresClock(query))) throw new Error('Lease expired before acquisition committed');
  return lease;
}

/** Isolated write-capable lease rehearsal, not the production runtime. */
export class PostgresLeases {
  constructor(private readonly session: PostgresRehearsalSession) {}
  async acquireOrRenew(name: string, holder: string, ttlMs: number): Promise<Lease | null> {
    validateLeaseRequest(name, holder, ttlMs);
    return this.session.transaction(async query => {
      // The epoch row is the permanent lock even when no current lease exists.
      await query('INSERT INTO runtime_lease_epochs(name,epoch) VALUES($1,0) ON CONFLICT(name) DO NOTHING', [name]);
      const locked = await lockLease(query, name);
      if (!locked) throw new Error('Lease epoch missing');
      const next = proposeLease(locked.current, locked.epoch, name, holder, ttlMs, await postgresClock(query));
      if (!next) return null;
      return persistLease(query, next, locked.epoch);
    });
  }
  /** Renew only an unexpired exact generation; never reacquire automatically after a lost fence. */
  async renew(fence: LeaseFence, ttlMs: number): Promise<Lease | null> {
    validateLeaseRequest(fence.name, fence.holder, ttlMs);
    return this.session.transaction(async query => {
      const locked = await lockLease(query, fence.name);
      const now = await postgresClock(query);
      if (!locked || !ownsFenceAt(locked.current, fence, now)) return null;
      const next = proposeLease(locked.current, locked.epoch, fence.name, fence.holder, ttlMs, now);
      return next ? persistLease(query, next, locked.epoch) : null;
    });
  }
  /** Release exactly one generation; the persistent epoch counter is never deleted or reset. */
  async release(fence: LeaseFence): Promise<boolean> {
    return this.session.transaction(async query => {
      const locked = await lockLease(query, fence.name);
      if (!locked || !matchesGeneration(locked.current, fence)) return false;
      const rows = await query(`DELETE FROM runtime_leases WHERE name=$1 AND holder=$2 AND acquired_at=$3 AND epoch=$4 RETURNING name`,
        [fence.name, fence.holder, fence.acquired_at, fence.epoch]);
      return rows.length === 1;
    });
  }
}
