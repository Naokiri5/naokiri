/**
 * Per-stream source sequence tracking for SYNAPSE V2. A stream is one provider feed (for example one venue's trade
 * stream for one instrument). The tracker classifies each observed sequence number:
 *  - FIRST      the first number seen establishes the baseline;
 *  - NEXT       exactly the expected next number;
 *  - GAP        numbers were skipped. The gap stays OPEN until the stream owner proves a resync from a snapshot;
 *               open gaps make the stream's data unverifiable, so new risk-increasing entries fail closed;
 *  - DUPLICATE  the same number again (dropped by the dispatcher, consumers stay idempotent);
 *  - OUT_OF_ORDER  an older number (dropped).
 * In-memory and bounded; it holds no authority and imports nothing from the financial core.
 */
export type SequenceVerdict = 'FIRST' | 'NEXT' | 'GAP' | 'DUPLICATE' | 'OUT_OF_ORDER' | 'INVALID';
export interface StreamKey { providerId: string; streamId: string }
export interface SequenceGap { providerId: string; streamId: string; expected: string; received: string; missing: string; detectedAt: number }
export interface StreamState { providerId: string; streamId: string; last: string; observed: number; duplicates: number; outOfOrder: number; gaps: number; openGap: SequenceGap | null; updatedAt: number }

const SEQ = /^(0|[1-9][0-9]{0,30})$/;
const keyOf = (k: StreamKey) => `${k.providerId}\u0000${k.streamId}`;

export class SequenceTracker {
  private streams = new Map<string, StreamState & { lastN: bigint }>();
  constructor(private readonly maxStreams = 5_000) {}

  observe(k: StreamKey, sequence: string, nowTs = Date.now()): SequenceVerdict {
    if (!k.providerId || !k.streamId || !SEQ.test(sequence)) return 'INVALID';
    const n = BigInt(sequence); const id = keyOf(k);
    const s = this.streams.get(id);
    if (!s) {
      this.evictIfFull();
      // Every stream holds an open gap: refuse new streams rather than grow without bound or forget a gap.
      if (this.streams.size >= this.maxStreams * 2) return 'INVALID';
      this.streams.set(id, { providerId: k.providerId, streamId: k.streamId, last: sequence, lastN: n, observed: 1, duplicates: 0, outOfOrder: 0, gaps: 0, openGap: null, updatedAt: nowTs });
      return 'FIRST';
    }
    s.updatedAt = nowTs;
    if (n === s.lastN) { s.duplicates++; return 'DUPLICATE'; }
    if (n < s.lastN) { s.outOfOrder++; return 'OUT_OF_ORDER'; }
    s.observed++;
    const expected = s.lastN + 1n;
    const verdict: SequenceVerdict = n === expected ? 'NEXT' : 'GAP';
    if (verdict === 'GAP') {
      s.gaps++;
      // Keep the first unresolved gap: later traffic does not make the missing range any less missing.
      s.openGap ??= { providerId: k.providerId, streamId: k.streamId, expected: expected.toString(), received: sequence, missing: (n - expected).toString(), detectedAt: nowTs };
    }
    s.last = sequence; s.lastN = n;
    return verdict;
  }

  /**
   * The stream owner rebuilt its state from an authoritative snapshot at `sequence`. Clears the open gap and
   * re-baselines. The caller must have actually re-read the source; this is not a way to silence a gap.
   */
  resync(k: StreamKey, sequence: string, nowTs = Date.now()): boolean {
    if (!SEQ.test(sequence)) return false;
    const s = this.streams.get(keyOf(k));
    if (!s) return false;
    const n = BigInt(sequence);
    if (s.openGap && n < BigInt(s.openGap.received)) return false; // a snapshot older than the gap cannot cover it
    if (n < s.lastN) return false; // a resync never moves the baseline backwards (replayed numbers would count as NEXT)
    s.openGap = null; s.last = sequence; s.lastN = n; s.updatedAt = nowTs;
    return true;
  }

  openGaps(providerId?: string, streamIds?: readonly string[]): SequenceGap[] {
    return [...this.streams.values()].filter((s) => s.openGap && (!providerId || s.providerId === providerId) && (!streamIds || streamIds.includes(s.streamId))).map((s) => ({ ...s.openGap! }));
  }

  streamsFor(providerId?: string): StreamState[] {
    return [...this.streams.values()].filter((s) => !providerId || s.providerId === providerId).map(({ lastN: _n, openGap, ...rest }) => ({ ...rest, openGap: openGap ? { ...openGap } : null }));
  }

  reset() { this.streams.clear(); }

  private evictIfFull() {
    if (this.streams.size < this.maxStreams) return;
    // Evict the least recently updated stream WITHOUT an open gap; an unresolved gap is never forgotten.
    let victim: string | null = null; let oldest = Infinity;
    for (const [id, s] of this.streams) if (!s.openGap && s.updatedAt < oldest) { oldest = s.updatedAt; victim = id; }
    if (victim) this.streams.delete(victim);
  }
}

/** Process-wide tracker shared by the dispatcher and the source registry. */
export const sourceSequences = new SequenceTracker();
