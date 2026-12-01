import { canonical } from '../core/signing.js';
import { sha256 } from '../core/util.js';
import { get, getDb, inTransaction, J, run, tx } from '../db/db.js';
import { record } from '../core/latency.js';
import { CONSENSUS_VALIDITY_MS, type ConsensusRecord, type EvidencePacket } from './schemas.js';

const COMMIT_BUDGET_MS = 250;
type StoredConsensus = ConsensusRecord & { packets: EvidencePacket[]; evidence_hash: string };
type ConsensusRow = { id: string; candidate_id: string; instrument: string; state: string; created_at: number; expires_at: number; record: string };

/** Persist evidence, not permission. Hash the entire immutable fresh payload, including
 * the original packets; expired compacted/legacy records remain readable but cannot authorize entry. */
export function commitConsensus(consensus: ConsensusRecord, packets: EvidencePacket[]) {
  if (inTransaction()) throw new Error('QCI_REQUIRES_OWN_COMMIT');
  const start = performance.now();
  const db = getDb();
  const previous = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout);
  const payload = { ...consensus, packets };
  const evidence_hash = sha256(canonical(payload));
  try {
    db.exec('PRAGMA busy_timeout=250');
    tx(() => {
      run('INSERT INTO consensus_records(id,candidate_id,instrument,state,created_at,expires_at,record) VALUES (?,?,?,?,?,?,?)',
        consensus.consensus_id, consensus.candidate_id, consensus.instrument_id, consensus.state,
        Date.parse(consensus.created_at), Date.parse(consensus.expires_at), J({ ...payload, evidence_hash }));
    });
    // Synchronous SQLite cannot interrupt fsync; never emit actionable evidence after a slow commit.
    if (performance.now() - start > COMMIT_BUDGET_MS) throw new Error('QCI_COMMIT_BUDGET_EXCEEDED');
  } catch (error) {
    record('qci.persist.failed', performance.now() - start);
    throw new Error('QCI_EVIDENCE_NOT_DURABLY_COMMITTED', { cause: error });
  } finally {
    db.exec(`PRAGMA busy_timeout=${Number.isSafeInteger(previous) && previous >= 0 ? previous : 5000}`);
    record('qci.persist', performance.now() - start);
  }
}

/** Fail closed at both decision and execution boundaries. SQL metadata and serialized
 * scope must agree, and retention, invalid clocks, or inconsistent bytes deny new exposure. */
export function committedConsensus(id: string, at: number): { consensus: ConsensusRecord; hash: string } | null {
  try {
    const row = get<ConsensusRow>('SELECT * FROM consensus_records WHERE id=?', id);
    if (!row || !Number.isSafeInteger(at) || at <= 0) return null;
    const { evidence_hash, packets, ...consensus } = JSON.parse(row.record) as StoredConsensus;
    const created = Date.parse(consensus.created_at), expires = Date.parse(consensus.expires_at);
    if (!/^[0-9a-f]{64}$/.test(evidence_hash) || !Array.isArray(packets) ||
        sha256(canonical({ ...consensus, packets })) !== evidence_hash ||
        consensus.consensus_id !== id || row.id !== id || row.candidate_id !== consensus.candidate_id ||
        row.instrument !== consensus.instrument_id || row.state !== consensus.state ||
        row.created_at !== created || row.expires_at !== expires ||
        !Number.isSafeInteger(created) || created <= 0 || created > at ||
        !Number.isSafeInteger(expires) || expires <= at || expires <= created ||
        expires - created > CONSENSUS_VALIDITY_MS || consensus.state !== 'STRONG_CONSENSUS' || typeof consensus.strategy_version !== 'string' || !consensus.strategy_version ||
        !Number.isFinite(consensus.weighted_support) || consensus.weighted_support < 0 || consensus.weighted_support > 1 ||
        !Number.isFinite(consensus.weighted_opposition) || consensus.weighted_opposition < 0 || consensus.weighted_opposition > 1) return null;
    return { consensus, hash: evidence_hash };
  } catch { return null; }
}
