/**
 * SYNAPSE V2 dispatcher: the delivery layer of the NEXUS fabric. It accepts validated `fabric.event.v1` envelopes and
 * delivers them to engines that DECLARED the signal in signals.ts. Guarantees, each covered by tests:
 *  - validation first: an envelope that fails `validateEvent` (unknown/reserved topic, wrong producer, bad hash,
 *    secret-like keys) is rejected, never delivered;
 *  - unique event IDs and idempotent consumers: a (consumer, eventId) pair is processed at most once, through a
 *    pluggable dedupe store (in-memory by default; a durable store can be injected, see `DedupeStore`);
 *  - source sequences: `payload.providerId` + `payload.streamId` + `sourceSequence` are checked by the shared
 *    SequenceTracker. Duplicates and out-of-order events are dropped; gaps are delivered but stay open, so the source
 *    registry reports the stream as unverifiable until it is resynced;
 *  - causation tracking and loop limits: depth along `causationId` and repeats of one (trace, topic, producer) are
 *    bounded;
 *  - backpressure: one bounded queue drained P0 first, FIFO within a priority. When full, a BEST_EFFORT event of lower
 *    priority is evicted; DURABLE and NEVER_COALESCE events are never evicted, and the producer gets QUEUE_FULL;
 *  - failure isolation: a throwing consumer is retried up to `maxAttempts`, then dead-lettered and reported to the
 *    `onWorkerFailed` hook. Other consumers still receive the event.
 * The dispatcher has no financial authority. It imports nothing from risk, OMS, ledger, wallet, decision, QCI or db.
 */
import { validateEvent, type FabricEvent } from './contracts.js';
import { topicSpec, type Priority } from './catalog.js';
import { engineSpec, signalForTopic } from './signals.js';
import { sourceSequences, type SequenceTracker, type SequenceVerdict } from './sequence.js';

export type Handler = (event: FabricEvent) => void;
/** Durable implementations persist processed (consumer, eventId) pairs so idempotency survives restarts. */
export interface DedupeStore { has(consumer: string, eventId: string): boolean; add(consumer: string, eventId: string): void }

export class MemoryDedupeStore implements DedupeStore {
  private seen = new Map<string, true>();
  constructor(private readonly max = 50_000) {}
  has(c: string, id: string) { return this.seen.has(`${c}\u0000${id}`); }
  add(c: string, id: string) {
    this.seen.set(`${c}\u0000${id}`, true);
    if (this.seen.size > this.max) this.seen.delete(this.seen.keys().next().value!);
  }
}

export type PublishResult =
  | { accepted: true; eventId: string; sequence: SequenceVerdict | null; evicted: string | null }
  | { accepted: false; eventId: string | null; reason: 'INVALID' | 'DUPLICATE_EVENT' | 'DUPLICATE_SEQUENCE' | 'OUT_OF_ORDER' | 'CAUSATION_DEPTH' | 'CAUSATION_LOOP' | 'QUEUE_FULL' | 'NOT_A_SIGNAL'; errors?: string[] };

export interface DeadLetter { consumer: string; eventId: string; eventType: string; attempts: number; error: string; at: number }
export interface DispatcherOptions {
  capacity?: number; maxCausationDepth?: number; loopLimit?: number; maxAttempts?: number;
  dedupe?: DedupeStore; sequences?: SequenceTracker; now?: () => number;
  onWorkerFailed?: (d: DeadLetter) => void;
}

const RANK: Record<Priority, number> = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4 };
type Queued = { event: FabricEvent; rank: number; seq: number; evictable: boolean };

export class SynapseDispatcher {
  private readonly handlers = new Map<string, Map<string, Handler>>(); // topic → consumer → handler
  private readonly queue: Queued[] = [];
  private readonly accepted = new Set<string>();
  private readonly depth = new Map<string, number>();
  private readonly repeats = new Map<string, number>();
  private readonly deadLetters: DeadLetter[] = [];
  private counter = 0;
  readonly stats = { published: 0, rejected: 0, delivered: 0, skippedDuplicate: 0, evicted: 0, deadLettered: 0 };
  private readonly o: Required<Omit<DispatcherOptions, 'onWorkerFailed'>> & Pick<DispatcherOptions, 'onWorkerFailed'>;

  constructor(opts: DispatcherOptions = {}) {
    this.o = { capacity: 10_000, maxCausationDepth: 8, loopLimit: 16, maxAttempts: 3, dedupe: new MemoryDedupeStore(), sequences: sourceSequences, now: Date.now, ...opts };
  }

  /** Only an implemented engine that declares the signal in signals.ts may subscribe to it (fail closed). */
  subscribe(consumer: string, topic: string, handler: Handler): () => void {
    const signal = signalForTopic(topic);
    const spec = engineSpec(consumer);
    if (!signal) throw new Error(`${topic} is not a SYNAPSE signal`);
    if (!spec || spec.status !== 'IMPLEMENTED') throw new Error(`${consumer} is not an implemented engine`);
    if (!spec.receives.includes(signal)) throw new Error(`${consumer} does not declare ${signal} in signals.ts`);
    let m = this.handlers.get(topic);
    if (!m) this.handlers.set(topic, (m = new Map()));
    m.set(consumer, handler);
    return () => { m!.delete(consumer); };
  }

  publish(raw: unknown): PublishResult {
    const reject = (reason: Exclude<PublishResult, { accepted: true }>['reason'], eventId: string | null, errors?: string[]): PublishResult => { this.stats.rejected++; return { accepted: false, eventId, reason, errors }; };
    const v = validateEvent(raw);
    if (!v.ok) return reject('INVALID', null, v.errors);
    const ev = v.event; const spec = topicSpec(ev.eventType)!;
    if (!signalForTopic(ev.eventType)) return reject('NOT_A_SIGNAL', ev.eventId);
    if (this.accepted.has(ev.eventId)) return reject('DUPLICATE_EVENT', ev.eventId);

    const parentDepth = ev.causationId ? this.depth.get(ev.causationId) ?? 0 : 0;
    const d = parentDepth + 1;
    if (d > this.o.maxCausationDepth) return reject('CAUSATION_DEPTH', ev.eventId);
    // Only caused events count toward the loop budget: independent root events may share a correlation id.
    const loopKey = ev.causationId ? `${ev.correlationId ?? ev.traceId}\u0000${ev.eventType}\u0000${ev.source}` : null;
    const repeats = loopKey ? (this.repeats.get(loopKey) ?? 0) + 1 : 0;
    if (repeats > this.o.loopLimit) return reject('CAUSATION_LOOP', ev.eventId);

    // Capacity is checked BEFORE the sequence is consumed, so a QUEUE_FULL producer can retry the same event.
    let evicted: string | null = null;
    const rank = RANK[spec.priority];
    let victim = -1;
    if (this.queue.length >= this.o.capacity) {
      // Evict the newest lowest-priority BEST_EFFORT event that ranks strictly below the incoming one.
      for (let i = 0; i < this.queue.length; i++) {
        const q = this.queue[i];
        if (q.evictable && q.rank > rank && (victim < 0 || q.rank > this.queue[victim].rank || (q.rank === this.queue[victim].rank && q.seq > this.queue[victim].seq))) victim = i;
      }
      if (victim < 0) return reject('QUEUE_FULL', ev.eventId);
    }
    let sequence: SequenceVerdict | null = null;
    const providerId = typeof ev.payload.providerId === 'string' ? ev.payload.providerId : null;
    const streamId = typeof ev.payload.streamId === 'string' ? ev.payload.streamId : ev.instrumentId ?? null;
    // Only market/provider topics may carry venue sequences, so an unrelated producer cannot open (or poison) a venue stream.
    if (ev.sourceSequence !== undefined && spec.sourceClass !== 'MARKET' && spec.sourceClass !== 'PROVIDER') return reject('INVALID', ev.eventId, [`${ev.eventType} may not carry a venue sourceSequence`]);
    if (ev.sourceSequence !== undefined && providerId && streamId) {
      sequence = this.o.sequences.observe({ providerId, streamId }, ev.sourceSequence, this.o.now());
      if (sequence === 'DUPLICATE') return reject('DUPLICATE_SEQUENCE', ev.eventId);
      if (sequence === 'OUT_OF_ORDER') return reject('OUT_OF_ORDER', ev.eventId);
      if (sequence === 'INVALID') return reject('INVALID', ev.eventId, ['sourceSequence must be a non-negative integer string with payload.providerId and a stream']);
    }

    if (victim >= 0) { evicted = this.queue.splice(victim, 1)[0].event.eventId; this.stats.evicted++; }
    this.queue.push({ event: ev, rank, seq: this.counter++, evictable: spec.durability === 'BEST_EFFORT' });
    this.remember(this.accepted, ev.eventId);
    this.depth.set(ev.eventId, d); this.trim(this.depth);
    if (loopKey) { this.repeats.set(loopKey, repeats); this.trim(this.repeats); }
    this.stats.published++;
    return { accepted: true, eventId: ev.eventId, sequence, evicted };
  }

  /** Deliver up to `max` queued events, highest priority first. Returns the number of events drained. */
  drain(max = Infinity): number {
    let n = 0;
    while (this.queue.length && n < max) {
      let best = 0;
      for (let i = 1; i < this.queue.length; i++) {
        const a = this.queue[i], b = this.queue[best];
        if (a.rank < b.rank || (a.rank === b.rank && a.seq < b.seq)) best = i;
      }
      const { event } = this.queue.splice(best, 1)[0];
      this.deliver(event); n++;
    }
    return n;
  }

  private deliver(event: FabricEvent) {
    for (const [consumer, handler] of this.handlers.get(event.eventType) ?? []) {
      if (this.o.dedupe.has(consumer, event.eventId)) { this.stats.skippedDuplicate++; continue; }
      let lastError = '';
      for (let attempt = 1; attempt <= this.o.maxAttempts; attempt++) {
        try { handler(event); this.o.dedupe.add(consumer, event.eventId); this.stats.delivered++; lastError = ''; break; }
        catch (err) { lastError = err instanceof Error ? err.message : String(err); }
      }
      if (lastError) {
        const dl: DeadLetter = { consumer, eventId: event.eventId, eventType: event.eventType, attempts: this.o.maxAttempts, error: lastError.slice(0, 300), at: this.o.now() };
        this.deadLetters.push(dl); if (this.deadLetters.length > 1_000) this.deadLetters.shift();
        this.stats.deadLettered++;
        try { this.o.onWorkerFailed?.(dl); } catch { /* the failure hook must never break delivery */ }
      }
    }
  }

  pending() { return this.queue.length; }
  deadLetterQueue() { return [...this.deadLetters]; }

  private remember(set: Set<string>, id: string) { set.add(id); if (set.size > 100_000) set.delete(set.values().next().value!); }
  private trim(map: Map<string, number>) { if (map.size > 100_000) map.delete(map.keys().next().value!); }
}
