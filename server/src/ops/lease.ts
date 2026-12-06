import { get, inTransaction, run, tx } from '../db/db.js';
import { ownsFenceAt, proposeLease, validateLeaseRequest, type Lease, type LeaseFence } from './leaseContract.js';
export { validLeaseAt, type Lease, type LeaseFence } from './leaseContract.js';

/**
 * Renewable database lease (singleton scheduler). A holder acquires `name` if it is free, already its own, or expired;
 * otherwise it stays on standby. Acquire/renew is one transaction (BEGIN IMMEDIATE), so two processes sharing the
 * SQLite file cannot both win. The TTL must exceed the renewal interval with margin; a crashed holder is replaced only
 * after its lease expires. Write fences stop an in-flight pass from committing after expiry or takeover.
 */
/**
 * `epoch` is a never-reused fencing counter, bumped on every new acquisition or takeover. holder + acquired_at alone is
 * not enough: a ms timestamp is not guaranteed unique or monotonic, and release deletes the row, so the counter is
 * persisted separately in runtime_lease_epochs.
 */
export const currentLease = (name: string) => get<Lease>('SELECT * FROM runtime_leases WHERE name=?', name) ?? null;

export function acquireOrRenewLease(name: string, holder: string, ttlMs: number, clock?: number): Lease | null {
  validateLeaseRequest(name, holder, ttlMs);
  return tx(() => {
    const current = currentLease(name);
    const epoch = get<{ epoch: number }>('SELECT epoch FROM runtime_lease_epochs WHERE name=?', name)?.epoch ?? 0;
    const lease = proposeLease(current, epoch, name, holder, ttlMs, clock ?? Date.now());
    if (!lease) return null;
    if (lease.epoch !== current?.epoch) {
      run('INSERT INTO runtime_lease_epochs(name,epoch) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET epoch=excluded.epoch', name, lease.epoch);
    }
    run(
      'INSERT INTO runtime_leases(name,holder,acquired_at,renewed_at,expires_at,epoch) VALUES (?,?,?,?,?,?) ' +
      'ON CONFLICT(name) DO UPDATE SET holder=excluded.holder, acquired_at=excluded.acquired_at, renewed_at=excluded.renewed_at, expires_at=excluded.expires_at, epoch=excluded.epoch',
      lease.name, lease.holder, lease.acquired_at, lease.renewed_at, lease.expires_at, lease.epoch,
    );
    return lease;
  });
}
export const tryAcquireLease = (name: string, holder: string, ttlMs: number, nowTs?: number) =>
  acquireOrRenewLease(name, holder, ttlMs, nowTs) !== null;

export function ownsLease(fence: LeaseFence, nowTs = Date.now()) {
  return ownsFenceAt(currentLease(fence.name), fence, nowTs);
}

export class LeaseLostError extends Error {
  constructor() { super('engine lease lost'); }
}

export function assertWriteFence(fence?: LeaseFence) {
  if (!fence) return;
  if (!inTransaction()) throw new Error('engine write fence requires a transaction');
  if (!ownsLease(fence)) throw new LeaseLostError();
}

/** Release only our own lease (graceful shutdown), so a successor can start immediately instead of waiting for expiry. */
/** Releasing never resets the epoch counter (runtime_lease_epochs); passing the epoch releases only that generation. */
export function releaseLease(name: string, holder: string, acquiredAt?: number, epoch?: number) {
  const result = acquiredAt === undefined ? run('DELETE FROM runtime_leases WHERE name=? AND holder=?', name, holder) :
    epoch === undefined ? run('DELETE FROM runtime_leases WHERE name=? AND holder=? AND acquired_at=?', name, holder, acquiredAt) :
    run('DELETE FROM runtime_leases WHERE name=? AND holder=? AND acquired_at=? AND epoch=?', name, holder, acquiredAt, epoch);
  return Number(result.changes) > 0;
}
