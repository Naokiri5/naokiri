/** Canonical fence semantics shared by SQLite and isolated PostgreSQL rehearsal. */
export interface Lease {
  name: string;
  holder: string;
  acquired_at: number;
  renewed_at: number;
  expires_at: number;
  epoch: number;
}
export type LeaseFence = Pick<Lease, 'name' | 'holder' | 'acquired_at' | 'epoch'>;

/** Reject malformed persisted leases and observations from a clock that has moved backward. */
export function validLeaseAt(lease: Lease, at: number): boolean {
  return Number.isSafeInteger(at) && at >= 0 &&
    typeof lease.name === 'string' && lease.name.length > 0 &&
    typeof lease.holder === 'string' && lease.holder.length > 0 &&
    [lease.acquired_at, lease.renewed_at, lease.expires_at, lease.epoch].every(Number.isSafeInteger) && lease.epoch >= 0 &&
    lease.acquired_at >= 0 && lease.acquired_at <= lease.renewed_at &&
    lease.renewed_at <= at && lease.expires_at > lease.renewed_at;
}

export const matchesGeneration = (current: Lease | null, fence: LeaseFence) =>
  !!current && current.name === fence.name && current.holder === fence.holder &&
  current.acquired_at === fence.acquired_at && current.epoch === fence.epoch;

export const ownsFenceAt = (current: Lease | null, fence: LeaseFence, now: number) =>
  !!current && validLeaseAt(current, now) && matchesGeneration(current, fence) && current.expires_at >= now;

export function validateLeaseRequest(name: string, holder: string, ttlMs: number) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('lease ttl must be a positive safe integer');
  if (typeof name !== 'string' || !name || typeof holder !== 'string' || !holder)
    throw new Error('lease identity must not be empty');
}

/** Compute a lease under the caller's canonical database transaction/lock, never from cached state. */
export function proposeLease(current: Lease | null, priorEpoch: number, name: string, holder: string, ttlMs: number, now: number): Lease | null {
  validateLeaseRequest(name, holder, ttlMs);
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + ttlMs))
    throw new Error('invalid lease clock or expiry');
  if (!Number.isSafeInteger(priorEpoch) || priorEpoch < 0 ||
      (current && (!validLeaseAt(current, now) || current.name !== name))) return null;
  const renewable = current !== null && current.expires_at >= now;
  if (renewable && current.holder !== holder) return null;
  const epoch = renewable ? current.epoch : Math.max(priorEpoch, current?.epoch ?? 0) + 1;
  if (!Number.isSafeInteger(epoch)) return null;
  return { name, holder, acquired_at: renewable ? current.acquired_at : now, renewed_at: now, expires_at: now + ttlMs, epoch };
}
