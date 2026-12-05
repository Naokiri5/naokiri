/** Shared readers for the canonical DITAS bytes. These verify stored content,
 * not execution authority or the integrity of the entire event chain. */
import { get, J } from '../db/db.js';
import { canonical } from '../core/signing.js';
import { sha256 } from '../core/util.js';

export interface MemoryEventContent {
  id: string; dedupe_key: string; created_at: number; kind: string; instrument: string;
  strategy: string | null; decision_id: string | null; snapshot_id: string | null;
  parent_event_id: string | null; payload: string; prev_hash: string;
}

/** Keep the original byte contract: existing chain hashes must not change. */
export function memoryEventContentHash(row: MemoryEventContent): string {
  return sha256(J([row.id, row.dedupe_key, row.created_at, row.kind, row.instrument, row.strategy,
    row.decision_id, row.snapshot_id, row.parent_event_id, row.payload, row.prev_hash]));
}

/** Verify immutable snapshot bytes and the versioned worker-input projection.
 * An expected hash additionally binds this snapshot to a committed QCI record.
 * Historical records without the projection remain readable elsewhere, but
 * cannot establish the inputs used in a new review. */
export function readVerifiedWorkerContextSnapshot(snapshotId: string, instrumentId: string, expectedHash?: string): {
  asOf: unknown; context: unknown; contextHash: string; fingerprint: unknown; recall: unknown;
} | null {
  if (!/^snap_[a-f0-9]{64}$/.test(snapshotId) ||
      (expectedHash !== undefined && !/^[a-f0-9]{64}$/.test(expectedHash))) return null;
  // Storage faults must remain visible to the runtime. Only malformed evidence
  // is unavailable; a failed database read is not a successful empty recall.
  const row = get<{ instrument: string; payload: string; hash: string }>(
    'SELECT instrument,payload,hash FROM ditas_snapshots WHERE id=?', snapshotId);
  try {
    if (!row || row.instrument !== instrumentId || row.hash !== sha256(row.payload) || snapshotId !== `snap_${row.hash}`) return null;
    const payload = JSON.parse(row.payload);
    const evidence = payload?.workerContextEvidence;
    const contextHash = payload?.workerContextHash;
    if (payload?.instrumentId === instrumentId && typeof contextHash === 'string' &&
      /^[a-f0-9]{64}$/.test(contextHash) && (expectedHash === undefined || contextHash === expectedHash) &&
      evidence?.schemaVersion === 'mia.worker-context.v1' && evidence.context?.candidate?.instrumentId === instrumentId &&
      sha256(canonical(evidence)) === contextHash) return { asOf: payload.asOf, context: evidence.context,
        contextHash, fingerprint: payload.fingerprint, recall: payload.recall };
    return null;
  } catch { return null; }
}

export function verifyWorkerContextSnapshot(snapshotId: string, instrumentId: string, expectedHash: string): boolean {
  return typeof expectedHash === 'string' && /^[a-f0-9]{64}$/.test(expectedHash) &&
    readVerifiedWorkerContextSnapshot(snapshotId, instrumentId, expectedHash) !== null;
}
