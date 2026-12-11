import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb } from './helpers.js';
import { buildApp } from '../src/index.js';
import { BUS_TOPICS, bus } from '../src/core/bus.js';
import { canonicalJson as coreCanonicalJson, payloadHash as corePayloadHash } from '../src/core/canonicalJson.js';
import { failureGate } from '../src/core/ratelimit.js';
import { CATALOG, topicSpec, catalogSummary } from '../src/fabric/catalog.js';
import { buildEvent, canonicalJson, payloadHash, validateEvent } from '../src/fabric/contracts.js';
import { scanOnce } from '../src/market/scanner.js';
import { market } from '../src/market/store.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const NOW = Date.parse('2026-11-19T08:00:00.000Z');
const base = () => ({
  eventId: 'evt_0001', eventType: 'market.ticker.updated.v1', source: 'market:fabric', sourceClass: 'MARKET' as const,
  instrumentId: 'binance:BTCUSDT', traceId: 'trace_1', occurredAt: '2026-11-19T07:59:59.500Z', producerVersion: '4.1.0',
  dataStatus: 'VERIFIED' as const, accessClass: 'PUBLIC_MARKET' as const, payload: { last: 64000.5, bid: 64000, ask: 64001 },
});

describe('canonical JSON and payload hash', () => {
  it('is independent of key order and stable across calls', () => {
    expect(canonicalJson).toBe(coreCanonicalJson);
    expect(payloadHash).toBe(corePayloadHash);
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[1,{"y":2,"z":1}]},"b":1}');
    const historicalHash = '689a8f1db95402580476e38c264278ce7b1e664320cfb4e9ae8d3a908cf09964';
    expect(payloadHash({ x: 1, y: 2 })).toBe(historicalHash);
    expect(payloadHash({ y: 2, x: 1 })).toBe(historicalHash);
  });
  it('refuses values JSON cannot represent faithfully', () => {
    expect(() => canonicalJson({ v: Number.NaN })).toThrow(/non-finite/);
    expect(() => canonicalJson([undefined])).toThrow(/undefined/);
    expect(() => canonicalJson(new Map([['a', 1]]))).toThrow(/non-plain/);
    expect(() => canonicalJson(new Date(NOW))).toThrow(/non-plain/);
    expect(() => canonicalJson(new Array(1))).toThrow(/sparse/);
    expect(() => canonicalJson({ callback: () => 1 })).toThrow(/unsupported JSON/);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => canonicalJson(circular)).toThrow(/cyclic/);
    expect(canonicalJson({ value: 3, missing: undefined })).toBe('{"value":3}');
  });
});

describe('event envelope validation (fail closed)', () => {
  it('builds a valid event with hash and UTC times', () => {
    const e = buildEvent(base(), NOW);
    expect(e).toMatchObject({ schemaVersion: 'fabric.event.v1', receivedAt: '2026-11-19T08:00:00.000Z', recordedAt: '2026-11-19T08:00:00.000Z' });
    expect(e.payloadHash).toBe(payloadHash(base().payload));
    expect(validateEvent(e).ok).toBe(true);
  });
  it.each([
    ['an unknown field', (e: any) => ({ ...e, extra: 1 }), /Unrecognized key/],
    ['an unknown schema version', (e: any) => ({ ...e, schemaVersion: 'fabric.event.v2' }), /schemaVersion/],
    ['an uncatalogued topic', (e: any) => ({ ...e, eventType: 'market.price.guessed.v1' }), /unknown event type/],
    ['a producer that does not own the topic', (e: any) => ({ ...e, source: 'joe:joe' }), /may only be produced by market:fabric/],
    ['the wrong source class', (e: any) => ({ ...e, sourceClass: 'OMS' }), /sourceClass MARKET/],
    ['a tampered payload', (e: any) => ({ ...e, payload: { ...e.payload, last: 1 } }), /payloadHash does not match/],
    ['a non-UTC timestamp', (e: any) => ({ ...e, receivedAt: '2026-11-19T10:00:00+02:00' }), /receivedAt/],
    ['a future event time', (e: any) => ({ ...e, occurredAt: '2026-11-19T09:00:00.000Z' }), /future/],
    ['received after it was recorded', (e: any) => ({ ...e, receivedAt: '2026-11-19T08:00:01.000Z' }), /receivedAt is after recordedAt/],
    ['a malformed DITAS snapshot reference', (e: any) => ({ ...e, snapshotId: 'snap_latest' }), /snapshotId/],
    ['noncanonical source sequence', (e: any) => ({ ...e, sourceSequence: '01' }), /sourceSequence/],
    ['self-caused event', (e: any) => ({ ...e, causationId: e.eventId }), /own cause/],
    ['a claimed LIVE environment', (e: any) => ({ ...e, environment: 'LIVE' }), /environment/],
  ])('rejects %s', (_n, mutate, why) => {
    const r = validateEvent(mutate(buildEvent(base(), NOW)));
    expect(r.ok).toBe(false); expect((r as any).errors.join(' ')).toMatch(why);
  });
  it('rejects secret-looking keys anywhere in the payload, even with a correct hash', () => {
    const payload = { order: { meta: [{ apiKey: 'x' }] } };
    const e = { ...buildEvent({ ...base(), eventType: 'market.ticker.updated.v1', payload: { ok: 1 } }, NOW), payload, payloadHash: payloadHash(payload) };
    const r = validateEvent(e); expect(r.ok).toBe(false); expect((r as any).errors.join(' ')).toMatch(/secret-like keys: payload\.order\.meta\[0\]\.apiKey/);
  });
  it('rejects common hyphenated and underscored secret variants', () => {
    for (const key of ['api-key', 'private-key', 'client_secret', 'access_token', 'session-token']) {
      const payload = { [key]: 'untrusted-fixture' };
      const e = { ...buildEvent(base(), NOW), payload, payloadHash: payloadHash(payload) };
      expect(validateEvent(e).ok).toBe(false);
    }
  });
  it('refuses malformed event payloads even if the omitted fields would hash identically', () => {
    const event = buildEvent(base(), NOW);
    const payload = { ...event.payload, missing: undefined };
    expect(payloadHash(payload)).toBe(event.payloadHash);
    expect(validateEvent({ ...event, payload }).ok).toBe(false);
    expect(validateEvent({ ...event, payload: { nested: new Date(NOW) } }).ok).toBe(false);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(validateEvent({ ...event, payload: cyclic }).ok).toBe(false);
    expect(validateEvent(event, { maxClockSkewMs: NaN }).ok).toBe(false);
    // The parser must not silently strip raw keys and vouch for a sanitized hash.
    expect(validateEvent({ ...event, payload: JSON.parse('{"__proto__":{"apiKey":"x"}}'),
      payloadHash: payloadHash({}) }).ok).toBe(false);
    expect(validateEvent({ ...event, payload: { [Symbol('field')]: 1 }, payloadHash: payloadHash({}) }).ok).toBe(false);
  });
  it('rejects non-JSON envelope and payload fields before invoking accessors', () => {
    const event = buildEvent(base(), NOW);
    let reads = 0;
    const getter = () => { reads++; return 'market:fabric'; };
    const raw = Object.defineProperty({ ...event }, 'source', { enumerable: true, get: getter });
    expect(validateEvent(raw).ok).toBe(false);
    const nested = Object.defineProperty({}, 'value', { enumerable: true, get: getter });
    expect(validateEvent({ ...event, payload: nested, payloadHash: payloadHash({}) }).ok).toBe(false);
    const input = Object.defineProperty(base(), 'source', { enumerable: true, get: getter });
    expect(() => buildEvent(input, NOW)).toThrow(/accessor/);
    expect(reads).toBe(0);
    expect(validateEvent(Object.create(event)).ok).toBe(false);
    expect(validateEvent({ ...event, [Symbol('hidden')]: 1 }).ok).toBe(false);
    expect(validateEvent(Object.defineProperty({ ...event }, 'extra', { value: 1 })).ok).toBe(false);
    expect(validateEvent({ ...event, payload: Object.defineProperty({ ...event.payload }, 'secret', { value: 'hidden' }) }).ok).toBe(false);
    const extended = Object.defineProperty([1], 'extra', { value: 2 });
    expect(() => canonicalJson(extended)).toThrow(/hidden or extended/);
    expect(validateEvent({ ...event, payload: { extended } }).ok).toBe(false);
  });
  it('preserves valid replay bytes and optional producer fields', () => {
    const event = buildEvent({ ...base(), accountId: undefined }, NOW);
    const replay = JSON.parse(JSON.stringify(event));
    expect(validateEvent(replay).ok).toBe(true);
    expect(payloadHash(replay.payload)).toBe(event.payloadHash);
    expect(canonicalJson(event)).toBe(canonicalJson(replay));
  });
  it('enforces the per-topic payload size limit', () => {
    expect(() => buildEvent({ ...base(), payload: { blob: 'x'.repeat(5_000) } }, NOW)).toThrow(/exceeds 4096 bytes/);
  });
  it('a RESERVED topic cannot be emitted, so nothing can fake QMC activity', () => {
    const spec = topicSpec('qmc.vote.sealed.v1')!;
    expect(() => buildEvent({ ...base(), eventType: spec.topic, source: spec.producer, sourceClass: 'QMC', accessClass: 'OWNER_PRIVATE', payload: { vote: 'SUPPORT' } }, NOW)).toThrow(/reserved: no producer/);
  });
  it('a state-only topic cannot masquerade as an implemented producer', () => {
    const spec = topicSpec('market.book.synced.v1')!;
    expect(() => buildEvent({ ...base(), eventType: spec.topic }, NOW)).toThrow(/no event producer/);
  });
  it('accepts a valid DITAS content-addressed snapshot reference', () => {
    expect(validateEvent(buildEvent({ ...base(), snapshotId: `snap_${'a'.repeat(64)}` }, NOW)).ok).toBe(true);
  });
});

describe('durable fill replay boundary', () => {
  // Same shape as the canonical fill producer, including legacy absence of the
  // optional session/expiry metadata. Neither a receipt hash nor this schema
  // proves that a position or ledger entry actually exists.
  const fill = () => buildEvent({
    eventId: 'fill_1', eventType: 'fill.recorded.v1', source: 'exec:oms', sourceClass: 'OMS',
    traceId: 'trace_1', correlationId: 'position_1', causationId: 'order_1',
    occurredAt: '2026-11-19T08:00:00.000Z', producerVersion: 'paper-oms/1', dataStatus: 'VERIFIED',
    accessClass: 'OWNER_PRIVATE', accountId: 'paper-account', environment: 'PAPER',
    payload: { orderId: 'order_1', positionId: 'position_1', decisionId: null, strategy: 'spot',
      side: 'SELL', qty: 0.25, price: 64_000, fee: 0, impactBps: -1, closed: true, netPnlAfterFill: -5 },
  }, NOW);
  it('validates recorded SELL/BUY evidence but does not require entry freshness on historical replay', () => {
    const sell = fill();
    expect(validateEvent({ ...sell, expiresAt: '2026-11-19T07:00:00.000Z' }).ok).toBe(true);
    const payload = { ...sell.payload, side: 'BUY', closed: false,
      sessionEvidence: { sessionId: 'spot_paper', sessionVersion: 1, fencingEpoch: 1 } };
    expect(validateEvent({ ...sell, payload, payloadHash: payloadHash(payload) }).ok).toBe(true);
  });
  it.each([
    ['wrong order', { orderId: 'order_2' }],
    ['wrong position', { positionId: 'position_2' }],
    ['zero quantity', { qty: 0 }],
    ['negative price', { price: -1 }],
    ['negative fee', { fee: -1 }],
    ['unknown side', { side: 'HOLD' }],
    ['entry marked closed', { side: 'BUY' }],
    ['exit with entry authorization', { sessionEvidence: { sessionId: 'spot_paper', sessionVersion: 1, fencingEpoch: 1 } }],
    ['entry with malformed fencing evidence', { side: 'BUY', closed: false, sessionEvidence: { sessionId: 'spot_paper', sessionVersion: 1, fencingEpoch: 0 } }],
  ])('rejects %s even with a recomputed checksum', (_name, patch) => {
    const event = fill();
    const payload = { ...event.payload, ...patch };
    expect(validateEvent({ ...event, payload, payloadHash: payloadHash(payload) }).ok).toBe(false);
  });
  it('requires verified PAPER account, occurrence, order and position provenance', () => {
    const event = fill();
    for (const patch of [{ dataStatus: 'UNVERIFIED' }, { environment: undefined }, { accountId: undefined },
      { occurredAt: null }, { correlationId: undefined }, { causationId: undefined }])
      expect(validateEvent({ ...event, ...patch }).ok).toBe(false);
  });
});

describe('topic catalog', () => {
  it('lists the 23 NEXUS V3 topics plus 7 SYNAPSE V2 signal topics, each once, with a versioned name', () => {
    expect(CATALOG).toHaveLength(30);
    expect(new Set(CATALOG.map((t) => t.topic)).size).toBe(30);
    for (const t of CATALOG) expect(t.topic).toMatch(/^[a-z]+(\.[a-z]+)+\.v1$/);
  });
  it('every implemented topic names ONE existing owner file; reserved topics name none', () => {
    for (const t of CATALOG) {
      if (t.status === 'RESERVED') { expect(t.ownerFile).toBeNull(); expect(t.producer).toMatch(/^reserved:/); }
      else { expect(t.ownerFile, t.topic).not.toBeNull(); expect(existsSync(join(SRC, t.ownerFile!)), t.ownerFile!).toBe(true); }
    }
  });
  it('every ACTIVE_BEST_EFFORT topic maps to a bus topic its owner really publishes today', () => {
    for (const t of CATALOG.filter((x) => x.status === 'ACTIVE_BEST_EFFORT')) {
      expect(t.busTopic, t.topic).not.toBeNull();
      expect(BUS_TOPICS, t.topic).toContain(t.busTopic);
      expect(t).toMatchObject({ durability: 'BEST_EFFORT', retention: 'HOT_ONLY' });
      const owner = readFileSync(join(SRC, t.ownerFile!), 'utf8');
      expect(owner, t.topic).toMatch(new RegExp(`\\bbus\\.publish\\(\\s*['"]${t.busTopic}['"]`));
    }
  });
  it.each([
    'qci.consensus.finalized.v1',
    'filter.candidate.evaluated.v1',
    'strategy.signal.proposed.v1',
    'market.source.degraded.v1',
    'risk.halt.activated.v1',
    'order.intent.accepted.v1',
    'order.state.changed.v1',
    'ledger.updated.v1',
  ])('does not advertise or accept an event for state-only topic %s', (eventType) => {
    const spec = topicSpec(eventType)!;
    expect(spec).toMatchObject({ status: 'STATE_EXISTS_NO_EVENT', busTopic: null });
    expect(() => buildEvent({ ...base(), eventType, source: spec.producer, sourceClass: spec.sourceClass,
      accessClass: spec.accessClass, payload: { id: 'record_1' } }, NOW)).toThrow(/no event producer/);
  });
  it('observes one scan cycle summary without candidate or proposal envelopes', async () => {
    freshDb();
    const universe = market.universe;
    const lastScanAt = market.lastScanAt;
    const notices: unknown[] = [];
    const listener = (payload: unknown) => notices.push(payload);
    market.universe = ['catalog:unavailable:TEST'];
    bus.on('scan', listener);
    try {
      await scanOnce();
      expect(notices).toEqual([{ at: market.lastScanAt, universe: 1, candidates: 0 }]);
    } finally {
      bus.off('scan', listener);
      market.universe = universe;
      market.lastScanAt = lastScanAt;
    }
  });
  it('lists transactional PAPER fill replay without treating the order notification as the fill envelope', () => {
    expect(topicSpec('fill.recorded.v1')).toMatchObject({
      status: 'ACTIVE_DURABLE', busTopic: null, producer: 'exec:oms', accessClass: 'OWNER_PRIVATE',
    });
    expect(CATALOG.filter(t => t.status === 'ACTIVE_DURABLE').map(t => t.topic)).toEqual(['fill.recorded.v1']);
  });
  it('financial state topics are never coalesced; halts and outages are P0', () => {
    for (const name of ['order.intent.accepted.v1', 'order.state.changed.v1', 'fill.recorded.v1', 'ledger.updated.v1']) expect(topicSpec(name)!.durability).toBe('NEVER_COALESCE');
    expect(topicSpec('risk.halt.activated.v1')!.priority).toBe('P0');
    expect(topicSpec('ops.system.degraded.v1')!.priority).toBe('P0');
  });
  it('protects declared ownership and consumer routes from mutation in-process', () => {
    const spec = topicSpec('fill.recorded.v1')!;
    expect(Object.isFrozen(spec)).toBe(true);
    expect(Object.isFrozen(spec.consumers)).toBe(true);
    expect(Reflect.set(spec, 'producer', 'joe:joe')).toBe(false);
    expect(Reflect.set(spec.consumers, '0', 'unauthorized')).toBe(false);
    expect(spec.producer).toBe('exec:oms');
  });
  it('all QMC topics are RESERVED (the 1,000-profile registry was not supplied)', () => {
    const qmc = CATALOG.filter((t) => t.topic.startsWith('qmc.'));
    expect(qmc.length).toBe(4); expect(qmc.every((t) => t.status === 'RESERVED')).toBe(true);
  });
  it('the fabric module has no authority: it imports nothing from risk, OMS, ledger, wallet, decision or QCI', () => {
    const dir = join(SRC, 'fabric');
    const src = readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile()).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    expect(src).not.toMatch(/from ['"][^'"]*(risk\/|exec\/|portfolio\/|wallet\/|decision\/|qci\/|db\/)/);
  });
});

describe('fabric catalog route', () => {
  let app: Awaited<ReturnType<typeof buildApp>>; let cookie = '';
  beforeAll(async () => {
    freshDb(); failureGate.reset(); app = await buildApp();
    cookie = String((await app.inject({ method: 'POST', url: '/api/auth/setup', headers: { 'content-type': 'application/json' }, payload: { password: 'fabric route owner' } })).headers['set-cookie']).split(';')[0];
  });
  afterAll(async () => { await app.close(); });
  it('needs an owner session and returns the catalog with honest counts', async () => {
    expect((await app.inject({ url: '/api/fabric/catalog' })).statusCode).toBe(401);
    const j = (await app.inject({ url: '/api/fabric/catalog', headers: { cookie } })).json();
    expect(j.counts).toEqual(catalogSummary().counts);
    expect(j.counts).toEqual({ total: 30, activeBestEffort: 4, activeDurable: 1, stateExistsNoEvent: 19, reserved: 6 });
    expect(j.note).toMatch(/sources of truth/);
    expect((await app.inject({ url: '/api/fabric/events' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/fabric/events?limit=101', headers: { cookie } })).statusCode).toBe(400);
  });
});
