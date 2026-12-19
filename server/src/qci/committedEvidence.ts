import { randomBytes } from 'node:crypto';
import { canonical } from '../core/signing.js';
import { sha256 } from '../core/util.js';
import { get, getDb, inTransaction, J, run, tx } from '../db/db.js';
import { record } from '../core/latency.js';
import { CONSENSUS_VALIDITY_MS, type ConsensusRecord, type EvidencePacket } from './schemas.js';

export const QCI_COMMIT_BUDGET_MS = 250;
const COMMIT_BUDGET_MS = QCI_COMMIT_BUDGET_MS;
type StoredConsensus = ConsensusRecord & { packets: EvidencePacket[]; evidence_hash: string; receipt_hash: string };
export type ConsensusRow = { id: string; candidate_id: string; instrument: string; state: string; created_at: number; expires_at: number; record: string };

/** A fresh single-use commit receipt; only its digest is ever stored. */
export const newCommitReceipt = () => randomBytes(32).toString('hex');

/**
 * The consensus_records row of a commit, in INSERT column order, shared by the SQLite commit and the PostgreSQL
 * port so both stores hold the same bytes for the same receipt. Pure: the record hashes the whole immutable payload,
 * including the original packets and the receipt digest, never the receipt itself.
 */
export function consensusCommitRow(consensus: ConsensusRecord, packets: EvidencePacket[], receipt: string) {
  const { commit_receipt: _previousReceipt, ...summary } = consensus;
  const receipt_hash = sha256(receipt);
  const payload = { ...summary, packets, receipt_hash };
  const evidence_hash = sha256(canonical(payload));
  return [consensus.consensus_id, consensus.candidate_id, consensus.instrument_id, consensus.state,
    Date.parse(consensus.created_at), Date.parse(consensus.expires_at), J({ ...payload, evidence_hash })] as const;
}

/** Persist evidence, not permission. Hash the entire immutable fresh payload, including
 * the original packets; expired compacted/legacy records remain readable but cannot authorize entry. */
export function commitConsensus(consensus: ConsensusRecord, packets: EvidencePacket[]) {
  if (inTransaction()) throw new Error('QCI_REQUIRES_OWN_COMMIT');
  const start = performance.now();
  const db = getDb();
  const previous = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout);
  // Commit only the challenge digest. If a synchronous commit finishes late or
  // throws, the raw receipt is never returned and the forensic row is unusable
  // for entry, even if the write actually reached disk.
  const receipt = newCommitReceipt();
  const row = consensusCommitRow(consensus, packets, receipt);
  try {
    db.exec('PRAGMA busy_timeout=250');
    tx(() => {
      run('INSERT INTO consensus_records(id,candidate_id,instrument,state,created_at,expires_at,record) VALUES (?,?,?,?,?,?,?)', ...row);
    });
    // Synchronous SQLite cannot interrupt fsync; never emit actionable evidence after a slow commit.
    if (performance.now() - start > COMMIT_BUDGET_MS) throw new Error('QCI_COMMIT_BUDGET_EXCEEDED');
    return receipt;
  } catch (error) {
    record('qci.persist.failed', performance.now() - start);
    throw new Error('QCI_EVIDENCE_NOT_DURABLY_COMMITTED', { cause: error });
  } finally {
    db.exec(`PRAGMA busy_timeout=${Number.isSafeInteger(previous) && previous >= 0 ? previous : 5000}`);
    record('qci.persist', performance.now() - start);
  }
}

/** Check the stored evidence and its SQL scope independently of entry authorization. */
function verifyStoredConsensus(row: ConsensusRow, record: unknown, expectedReceiptHash?: string) {
  try {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    const { evidence_hash, receipt_hash, packets, ...consensus } = record as StoredConsensus;
    const created = Date.parse(consensus.created_at), expires = Date.parse(consensus.expires_at);
    if (typeof evidence_hash !== 'string' || !/^[0-9a-f]{64}$/.test(evidence_hash) ||
        typeof receipt_hash !== 'string' || !/^[0-9a-f]{64}$/.test(receipt_hash) || !Array.isArray(packets) ||
        (expectedReceiptHash !== undefined && receipt_hash !== expectedReceiptHash) ||
        consensus.commit_receipt !== undefined ||
        sha256(canonical({ ...consensus, packets, receipt_hash })) !== evidence_hash ||
        consensus.consensus_id !== row.id || row.candidate_id !== consensus.candidate_id ||
        row.instrument !== consensus.instrument_id || row.state !== consensus.state ||
        row.created_at !== created || row.expires_at !== expires ||
        !Number.isSafeInteger(created) || created <= 0 || !Number.isSafeInteger(expires) ||
        expires <= created || expires - created > CONSENSUS_VALIDITY_MS) return null;
    return { consensus, packets, hash: evidence_hash };
  } catch { return null; }
}

/** Verify the digest and SQL metadata of a parsed record, including expired or rejected verdicts. */
export function verifiedConsensusObservation(row: ConsensusRow, record: unknown) {
  const verified = verifyStoredConsensus(row, record);
  return verified ? { consensus: verified.consensus, packets: verified.packets } : null;
}

/** Fail closed at both decision and execution boundaries. SQL metadata and serialized
 * scope must agree, and retention, invalid clocks, or inconsistent bytes deny new exposure. */
export function committedConsensus(id: string, at: number, receipt?: string): { consensus: ConsensusRecord; hash: string } | null {
  try {
    return committedConsensusFrom(get<ConsensusRow>('SELECT * FROM consensus_records WHERE id=?', id), id, at, receipt);
  } catch { return null; }
}

/** committedConsensus over an already read consensus_records row (any store), with the same checks. */
export function committedConsensusFrom(row: ConsensusRow | undefined, id: string, at: number, receipt?: string): { consensus: ConsensusRecord; hash: string } | null {
  try {
    if (!row || row.id !== id || !Number.isSafeInteger(at) || at <= 0 || typeof receipt !== 'string' || !/^[0-9a-f]{64}$/.test(receipt) ||
        row.created_at > at || row.expires_at <= at) return null;
    const verified = verifyStoredConsensus(row, JSON.parse(row.record), sha256(receipt));
    if (!verified) return null;
    const { consensus, hash } = verified;
    if (consensus.state !== 'STRONG_CONSENSUS' || typeof consensus.strategy_version !== 'string' || !consensus.strategy_version ||
        !Number.isFinite(consensus.weighted_support) || consensus.weighted_support < 0 || consensus.weighted_support > 1 ||
        !Number.isFinite(consensus.weighted_opposition) || consensus.weighted_opposition < 0 || consensus.weighted_opposition > 1) return null;
    return { consensus, hash };
  } catch { return null; }
}
