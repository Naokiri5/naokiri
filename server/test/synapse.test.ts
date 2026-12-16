import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { freshDb, seedInstrument } from './helpers.js';
import { buildApp } from '../src/index.js';
import { failureGate } from '../src/core/ratelimit.js';
import { buildPaperFillEvent } from '../src/exec/fillEvents.js';
import { buildEvent, type FabricEvent } from '../src/fabric/contracts.js';
import { topicSpec } from '../src/fabric/catalog.js';
import { ENGINES, SIGNALS, SIGNAL_NAMES, AUTHORITATIVE, LEVIATHAN_MODULES, validateEngineGraph, producersOf, type EngineSpec } from '../src/fabric/signals.js';
import { SequenceTracker, sourceSequences } from '../src/fabric/sequence.js';
import { SynapseDispatcher, MemoryDedupeStore, type DeadLetter } from '../src/fabric/dispatcher.js';
import { SOURCES, sourceRegistry, sourceStatus, entrySourceBlockers } from '../src/fabric/sourceRegistry.js';
import { market } from '../src/market/store.js';
import { evaluateRisk } from '../src/risk/gate.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';

const NOW = Date.parse('2026-12-05T08:00:00.000Z');
let n = 0;
const ticker = (over: Partial<FabricEvent> & { payload?: Record<string, unknown> } = {}) => buildEvent({
  eventId: over.eventId ?? `evt_${++n}`, eventType: SIGNALS.MARKET_UPDATED, source: 'market:fabric', sourceClass: 'MARKET',
  instrumentId: 'binance:BTCUSDT', traceId: over.traceId ?? `trace_${n}`, occurredAt: new Date(NOW - 100).toISOString(),
  producerVersion: '4.1.0', dataStatus: 'VERIFIED', accessClass: 'PUBLIC_MARKET',
  ...(over.causationId ? { causationId: over.causationId } : {}), ...(over.correlationId ? { correlationId: over.correlationId } : {}),
  ...(over.sourceSequence ? { sourceSequence: over.sourceSequence } : {}),
  payload: over.payload ?? { last: 64000 },
}, NOW);
const fill = (id: string) => buildPaperFillEvent({
  fillId: id, orderId: `order_${id}`, positionId: `position_${id}`, instrumentId: 'binance:BTCUSDT',
  decisionId: null, side: 'BUY', qty: 1, price: 64_000, fee: 64, impactBps: 0, at: NOW,
  closed: false, strategy: 'trend_pullback', netPnlAfterFill: 0,
}, { session: null });

describe('SYNAPSE signal and engine registry', () => {
  it('maps all 12 signals to catalogued topics', () => {
    expect(SIGNAL_NAMES).toHaveLength(12);
    for (const s of SIGNAL_NAMES) expect(topicSpec(SIGNALS[s]), s).toBeDefined();
  });
  it('the declared engine graph is coherent with the catalog', () => {
    expect(validateEngineGraph()).toEqual([]);
  });
  it('has one decision arbiter: only the risk gate approves, only the paper OMS reserves, fills and closes', () => {
    expect(producersOf('TRADE_APPROVED').map((e) => e.id)).toEqual(['risk:gate']);
    for (const s of ['CAPITAL_RESERVED', 'ORDER_FILLED', 'TRADE_CLOSED', 'POSITION_RISK_CHANGED'] as const) expect(producersOf(s).map((e) => e.id)).toEqual(['exec:oms']);
  });
  it('LEVIATHAN and other evidence engines can never produce an authoritative signal', () => {
    expect(LEVIATHAN_MODULES).toHaveLength(8);
    const rogue: EngineSpec = { ...ENGINES.find((e) => e.id === 'whales:prints')!, produces: ['WHALE_TRADE_DETECTED', 'TRADE_APPROVED'] };
    const errors = validateEngineGraph(ENGINES.map((e) => (e.id === rogue.id ? rogue : e)));
    expect(errors.join('\n')).toMatch(/whales:prints \(EVIDENCE\) may not produce authoritative TRADE_APPROVED/);
    expect(errors.join('\n')).toMatch(/TRADE_APPROVED must have exactly one producer, found 2/);
    for (const e of ENGINES.filter((x) => x.authority === 'EVIDENCE')) for (const s of e.produces) expect(AUTHORITATIVE[s], `${e.id}:${s}`).toBeUndefined();
  });
  it('planned engines produce nothing, so no activity can be faked', () => {
    for (const e of ENGINES.filter((x) => x.status === 'PLANNED')) expect(e.produces).toEqual([]);
    const fake: EngineSpec = { ...ENGINES.find((e) => e.status === 'PLANNED')!, produces: ['WHALE_TRADE_DETECTED'] };
    expect(validateEngineGraph([...ENGINES, { ...fake, id: 'planned:x' }]).join()).toMatch(/planned but declares produced signals/);
  });
  it('an engine may only produce topics it owns in the catalog', () => {
    const wrong: EngineSpec = { ...ENGINES.find((e) => e.id === 'market:scanner')!, produces: ['OPPORTUNITY_DETECTED', 'REGIME_CHANGED'] };
    expect(validateEngineGraph(ENGINES.map((e) => (e.id === wrong.id ? wrong : e))).join()).toMatch(/market:scanner produces REGIME_CHANGED but the catalog owner is regime:regime/);
  });
});

describe('source sequence tracking', () => {
  it('classifies first, next, gap, duplicate and out-of-order numbers, and keeps a gap open until a valid resync', () => {
    const t = new SequenceTracker(); const k = { providerId: 'binance', streamId: 'BTCUSDT' };
    expect(t.observe(k, '100', NOW)).toBe('FIRST');
    expect(t.observe(k, '101', NOW)).toBe('NEXT');
    expect(t.observe(k, '101', NOW)).toBe('DUPLICATE');
    expect(t.observe(k, '99', NOW)).toBe('OUT_OF_ORDER');
    expect(t.observe(k, '105', NOW)).toBe('GAP');
    expect(t.observe(k, '106', NOW)).toBe('NEXT');
    expect(t.openGaps('binance')).toEqual([{ providerId: 'binance', streamId: 'BTCUSDT', expected: '102', received: '105', missing: '3', detectedAt: NOW }]);
    expect(t.resync(k, '104', NOW)).toBe(false); // a snapshot older than the gap cannot cover it
    expect(t.openGaps()).toHaveLength(1);
    expect(t.resync(k, '200', NOW)).toBe(true);
    expect(t.openGaps()).toHaveLength(0);
    expect(t.observe(k, '201', NOW)).toBe('NEXT');
    expect(t.resync(k, '150', NOW)).toBe(false); // never moves the baseline backwards
  });
  it('rejects malformed sequence numbers and never evicts a stream with an open gap', () => {
    const t = new SequenceTracker(2);
    expect(t.observe({ providerId: 'p', streamId: 's' }, '-1')).toBe('INVALID');
    expect(t.observe({ providerId: 'p', streamId: 's' }, '1.5')).toBe('INVALID');
    t.observe({ providerId: 'p', streamId: 'a' }, '1', 1); t.observe({ providerId: 'p', streamId: 'a' }, '5', 2); // gap
    t.observe({ providerId: 'p', streamId: 'b' }, '1', 3);
    t.observe({ providerId: 'p', streamId: 'c' }, '1', 4); // evicts b, not a
    expect(t.openGaps('p').map((g) => g.streamId)).toEqual(['a']);
    expect(t.streamsFor('p').map((s) => s.streamId).sort()).toEqual(['a', 'c']);
    const full = new SequenceTracker(1);
    for (const id of ['x', 'y']) { full.observe({ providerId: 'p', streamId: id }, '1'); full.observe({ providerId: 'p', streamId: id }, '3'); }
    expect(full.observe({ providerId: 'p', streamId: 'z' }, '1')).toBe('INVALID'); // hard cap when every stream holds a gap
    expect(full.openGaps('p')).toHaveLength(2);
  });
});

describe('SYNAPSE dispatcher', () => {
  let seq: SequenceTracker;
  beforeEach(() => { seq = new SequenceTracker(); });
  const make = (o: ConstructorParameters<typeof SynapseDispatcher>[0] = {}) => new SynapseDispatcher({ sequences: seq, now: () => NOW, ...o });

  it('only lets an implemented engine subscribe to a signal it declared', () => {
    const d = make();
    expect(() => d.subscribe('market:scanner', SIGNALS.MARKET_UPDATED, () => {})).not.toThrow();
    expect(() => d.subscribe('market:scanner', SIGNALS.ORDER_FILLED, () => {})).toThrow(/does not declare ORDER_FILLED/);
    expect(() => d.subscribe('planned:leviathan-confluence', SIGNALS.WHALE_TRADE_DETECTED, () => {})).toThrow(/not an implemented engine/);
    expect(() => d.subscribe('market:scanner', 'decision.certificate.issued.v1', () => {})).toThrow(/not a SYNAPSE signal/);
  });
  it('rejects invalid envelopes and duplicate event IDs; consumers process each event once', () => {
    const d = make(); const seen: string[] = [];
    d.subscribe('market:scanner', SIGNALS.MARKET_UPDATED, (e) => seen.push(e.eventId));
    const e = ticker({ eventId: 'evt_dup' });
    expect(d.publish(e).accepted).toBe(true);
    expect(d.publish(e)).toMatchObject({ accepted: false, reason: 'DUPLICATE_EVENT' });
    expect(d.publish({ ...e, eventId: 'evt_tampered', payload: { last: 1 } })).toMatchObject({ accepted: false, reason: 'INVALID' });
    d.drain();
    expect(seen).toEqual(['evt_dup']);
  });
  it('a durable dedupe store keeps consumers idempotent across dispatcher restarts', () => {
    const store = new MemoryDedupeStore(); const seen: string[] = [];
    const first = make({ dedupe: store }); first.subscribe('market:scanner', SIGNALS.MARKET_UPDATED, (e) => seen.push(e.eventId));
    const e = ticker({ eventId: 'evt_replay' });
    first.publish(e); first.drain();
    const restarted = make({ dedupe: store }); restarted.subscribe('market:scanner', SIGNALS.MARKET_UPDATED, (x) => seen.push(x.eventId));
    restarted.publish(e); restarted.drain();
    expect(seen).toEqual(['evt_replay']);
    expect(restarted.stats.skippedDuplicate).toBe(1);
  });
  it('drops duplicate and out-of-order source sequences and records gaps', () => {
    const d = make(); const got: string[] = [];
    d.subscribe('market:scanner', SIGNALS.MARKET_UPDATED, (e) => got.push(e.sourceSequence!));
    const p = { providerId: 'binance', streamId: 'BTCUSDT', last: 1 };
    expect(d.publish(ticker({ sourceSequence: '10', payload: p }))).toMatchObject({ accepted: true, sequence: 'FIRST' });
    expect(d.publish(ticker({ sourceSequence: '10', payload: p }))).toMatchObject({ accepted: false, reason: 'DUPLICATE_SEQUENCE' });
    expect(d.publish(ticker({ sourceSequence: '9', payload: p }))).toMatchObject({ accepted: false, reason: 'OUT_OF_ORDER' });
    expect(d.publish(ticker({ sourceSequence: '13', payload: p }))).toMatchObject({ accepted: true, sequence: 'GAP' });
    d.drain();
    expect(got).toEqual(['10', '13']);
    expect(seq.openGaps('binance')).toHaveLength(1);
  });
  it('refuses venue sequences on non-market topics, so other producers cannot open or poison a venue stream', () => {
    const d = make();
    const e = { ...fill('fill_seq'), sourceSequence: '999999' };
    expect(d.publish(e)).toMatchObject({ accepted: false, eventId: e.eventId, reason: 'INVALID',
      errors: [`${SIGNALS.ORDER_FILLED} may not carry a venue sourceSequence`] });
    expect(seq.openGaps()).toHaveLength(0); expect(seq.streamsFor('binance')).toHaveLength(0);
  });
  it('bounds causation depth and repeated loops', () => {
    const d = make({ maxCausationDepth: 3, loopLimit: 2 });
    const a = ticker({ eventId: 'c1' }); d.publish(a);
    const b = ticker({ eventId: 'c2', causationId: 'c1', correlationId: 'loop' }); expect(d.publish(b).accepted).toBe(true);
    const c = ticker({ eventId: 'c3', causationId: 'c2', correlationId: 'loop' }); expect(d.publish(c).accepted).toBe(true);
    expect(d.publish(ticker({ eventId: 'c4', causationId: 'c3', correlationId: 'loop' }))).toMatchObject({ accepted: false, reason: 'CAUSATION_DEPTH' });
    expect(d.publish(ticker({ eventId: 'c5', causationId: 'c1', correlationId: 'loop' }))).toMatchObject({ accepted: false, reason: 'CAUSATION_LOOP' });
  });
  it('does not charge independent root events sharing a correlation id to the loop budget', () => {
    const d = make({ loopLimit: 2 });
    for (let i = 0; i < 5; i++) expect(d.publish(ticker({ eventId: `root${i}`, correlationId: 'session' })).accepted).toBe(true);
    expect(d.publish(ticker({ eventId: 'child', causationId: 'root4', correlationId: 'session' }))).toMatchObject({ accepted: true });
  });
  it('drains P1 before P2, evicts only lower-priority best-effort events, and never evicts financial events', () => {
    const d = make({ capacity: 2 }); const order: string[] = [];
    d.subscribe('market:scanner', SIGNALS.MARKET_UPDATED, (e) => order.push(e.eventId));
    d.subscribe('market:quality', SIGNALS.MARKET_UPDATED, () => {});
    expect(d.publish(ticker({ eventId: 'p2_a' })).accepted).toBe(true);
    expect(d.publish(fill('fill_1')).accepted).toBe(true);
    // Full: an incoming P1 fill evicts the P2 best-effort ticker…
    expect(d.publish(fill('fill_2'))).toMatchObject({ accepted: true, evicted: 'p2_a' });
    // …but nothing evicts a NEVER_COALESCE fill: the producer gets backpressure and can retry.
    expect(d.publish(fill('fill_3'))).toMatchObject({ accepted: false, reason: 'QUEUE_FULL' });
    expect(d.publish(ticker({ eventId: 'p2_b' }))).toMatchObject({ accepted: false, reason: 'QUEUE_FULL' });
    expect(d.drain()).toBe(2);
    expect(d.publish(ticker({ eventId: 'p2_c' })).accepted).toBe(true);
    expect(d.publish(fill('fill_3')).accepted).toBe(true);
    // The later P1 fill drains before the queued P2 ticker even without a fill subscriber.
    expect(d.drain(1)).toBe(1);
    expect(order).toEqual([]);
    expect(d.drain()).toBe(1);
    expect(order).toEqual(['p2_c']);
    expect(topicSpec(SIGNALS.ORDER_FILLED)!.durability).toBe('NEVER_COALESCE');
  });
  it('a QUEUE_FULL rejection does not consume the source sequence, so the retry is accepted', () => {
    const d = make({ capacity: 1 });
    expect(d.publish(fill('f_block')).accepted).toBe(true);
    const p = { providerId: 'binance', streamId: 'ETHUSDT', last: 1 };
    expect(d.publish(fill('f_more'))).toMatchObject({ reason: 'QUEUE_FULL' });
    const e = ticker({ eventId: 'seq_retry', sourceSequence: '7', payload: p });
    expect(d.publish(e)).toMatchObject({ reason: 'QUEUE_FULL' });
    d.drain();
    expect(d.publish(e)).toMatchObject({ accepted: true, sequence: 'FIRST' });
  });
  it('isolates a failing consumer: retries, dead-letters, reports, and still delivers to the others', () => {
    const failed: DeadLetter[] = []; const d = make({ maxAttempts: 2, onWorkerFailed: (x) => failed.push(x) });
    let tries = 0; const ok: string[] = [];
    d.subscribe('market:quality', SIGNALS.MARKET_UPDATED, () => { tries++; throw new Error('boom'); });
    d.subscribe('market:scanner', SIGNALS.MARKET_UPDATED, (e) => ok.push(e.eventId));
    d.publish(ticker({ eventId: 'evt_fail' })); d.drain();
    expect(tries).toBe(2); expect(ok).toEqual(['evt_fail']);
    expect(failed).toMatchObject([{ consumer: 'market:quality', eventId: 'evt_fail', attempts: 2, error: 'boom' }]);
    expect(d.deadLetterQueue()).toHaveLength(1);
  });
});

describe('source registry', () => {
  beforeEach(() => { sourceSequences.reset(); });
  it('lists the six researched sources plus the current venue, and never claims a source without an adapter is connected', () => {
    for (const id of ['yellowstone-grpc', 'solana-rpc', 'jupiter', 'dexscreener', 'hyperliquid', 'binance-futures', 'binance-spot']) expect(SOURCES.map((s) => s.id)).toContain(id);
    const reg = sourceRegistry(NOW);
    for (const id of ['yellowstone-grpc', 'jupiter', 'hyperliquid']) {
      const row = reg.sources.find((s) => s.id === id)!;
      expect(row.status, id).toBe('MISSING'); expect(row.adapter).toBe('NOT_IMPLEMENTED');
    }
    // Nothing has been fetched in this test process, so implemented sources are not verified either.
    for (const row of reg.sources.filter((s) => s.adapter === 'IMPLEMENTED')) expect(row.status, row.id).not.toBe('VERIFIED');
    expect(reg.counts.total).toBe(SOURCES.length);
  });
  it('reports configured rate budgets and degrades a source with an open gap', () => {
    const spot = SOURCES.find((s) => s.id === 'binance-spot')!;
    expect(sourceStatus(spot, NOW).providers[0].rateLimitPerMin).toBe(600);
    sourceSequences.observe({ providerId: 'binance', streamId: 'BTCUSDT' }, '1');
    sourceSequences.observe({ providerId: 'binance', streamId: 'BTCUSDT' }, '4');
    const row = sourceStatus(spot, NOW);
    expect(row.openGaps).toHaveLength(1); expect(row.sequence.gaps).toBe(1);
    expect(row.reasons.join()).toMatch(/unresolved sequence gap/);
    expect(entrySourceBlockers('binance', ['BTCUSDT'])).toEqual(['SOURCE_SEQUENCE_GAP:binance:BTCUSDT missing 2 after 1']);
    expect(entrySourceBlockers('binance', ['ETHUSDT'])).toEqual([]); // another symbol's gap does not block this one
    expect(entrySourceBlockers('kraken', ['BTCUSDT'])).toEqual([]);
  });
  it('flags a source whose sequences are not fed, so zero gaps is not read as verified integrity', () => {
    expect(sourceStatus(SOURCES.find((s) => s.id === 'dexscreener')!, NOW).sequence.tracking).toBe('NOT_FED');
  });
});

describe('risk gate: unverifiable source data fails closed for new entries', () => {
  let id = ''; let last = 0;
  beforeEach(() => {
    freshDb(); market.reset(); sourceSequences.reset();
    ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
  });
  afterAll(() => { sourceSequences.reset(); });
  const prop = () => ({ instrumentId: id, strategyId: 'trend_pullback', side: 'buy' as const, entryPrice: last, stopPrice: last * 0.97, idempotencyKey: `k${Math.random()}`, traceId: 't' });
  it('denies while the venue stream has an unresolved gap and allows again after a resync', () => {
    const venue = market.instruments.get(id)!.venue;
    expect(evaluateRisk(prop()).decision).toBe('ALLOW');
    sourceSequences.observe({ providerId: venue, streamId: 'ETHUSDT' }, '50');
    sourceSequences.observe({ providerId: venue, streamId: 'ETHUSDT' }, '60');
    const denied = evaluateRisk(prop());
    expect(denied.decision).toBe('DENY');
    expect(denied.reasonCodes.join()).toMatch(/SOURCE_SEQUENCE_GAP/);
    expect(denied.evaluated.sourceGaps).toBe(1);
    expect(sourceSequences.resync({ providerId: venue, streamId: 'ETHUSDT' }, '75')).toBe(true);
    expect(evaluateRisk(prop()).decision).toBe('ALLOW');
  });
});

describe('/api/fabric/synapse', () => {
  let app: Awaited<ReturnType<typeof buildApp>>; let cookie = '';
  beforeAll(async () => {
    freshDb(); failureGate.reset(); app = await buildApp();
    cookie = String((await app.inject({ method: 'POST', url: '/api/auth/setup', headers: { 'content-type': 'application/json' }, payload: { password: 'synapse route owner' } })).headers['set-cookie']).split(';')[0];
  });
  afterAll(async () => { await app.close(); });
  it('needs an owner session and reports the graph, sources and that the dispatcher is not yet wired', async () => {
    expect((await app.inject({ url: '/api/fabric/synapse' })).statusCode).toBe(401);
    const j = (await app.inject({ url: '/api/fabric/synapse', headers: { cookie } })).json();
    expect(j.signals).toHaveLength(12); expect(j.graphErrors).toEqual([]);
    expect(j.sources.schemaVersion).toBe('synapse.sources.v1');
    expect(j.dispatcher).toMatch(/^NOT_WIRED/);
  });
});
