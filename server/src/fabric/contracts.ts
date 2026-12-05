/**
 * MIA NEXUS versioned event envelope.
 *
 * Shape follows the owner's NEXUS Ω V3 spec (V3-04.3), CloudEvents-inspired naming. This file only DESCRIBES and
 * VALIDATES events; it creates no tables, changes no producer and has no authority. In particular an event is a
 * record ABOUT committed state: it never replaces the OMS, ledger, DITAS or audit log as the source of truth.
 */
import { z } from 'zod';
import { sha256 } from '../core/util.js';
import { topicSpec } from './catalog.js';

export const SOURCE_CLASSES = ['MARKET', 'PROVIDER', 'STRATEGY', 'QMC', 'QCI', 'RISK', 'OMS', 'LEDGER', 'DITAS', 'SYSTEM'] as const;
export const DATA_STATUSES = ['VERIFIED', 'DEGRADED', 'UNVERIFIED', 'MISSING'] as const;
export const ACCESS_CLASSES = ['PUBLIC_MARKET', 'OWNER_PRIVATE', 'SYSTEM_RESTRICTED'] as const;

const ISO = z.string().datetime({ offset: false }); // ISO-8601 UTC ('Z') only, normalised at the boundary
const ID = z.string().min(1).max(128).regex(/^[A-Za-z0-9:_.\-]+$/);
/** DITAS snapshot ids are content addresses (`snap_<sha256>`); the fabric references them, never copies market data. */
const SNAPSHOT_ID = z.string().regex(/^snap_[0-9a-f]{64}$/);

/** Keys that must never appear anywhere in an event payload (secrets stay out of the fabric; F13). */
const FORBIDDEN_KEY = /^(password|passphrase|otp|secret|apikey|apisecret|clientsecret|privatekey|mnemonic|seed|accesstoken|refreshtoken|sessiontoken|token|authorization|cookie)$/i;
const MAX_JSON_DEPTH = 32;

export const FabricEventV1 = z.object({
  schemaVersion: z.literal('fabric.event.v1'),
  eventId: ID,
  eventType: z.string().regex(/^[a-z]+(\.[a-z]+)+\.v\d+$/),
  source: ID,
  sourceClass: z.enum(SOURCE_CLASSES),
  assetId: ID.optional(),
  instrumentId: ID.optional(),
  traceId: ID,
  correlationId: ID.optional(),
  causationId: ID.optional(),
  occurredAt: ISO.nullable(),
  receivedAt: ISO,
  recordedAt: ISO,
  snapshotId: SNAPSHOT_ID.optional(),
  accountId: ID.optional(),
  environment: z.literal('PAPER').optional(),
  strategyVersion: z.string().min(1).max(40).optional(),
  policyVersion: z.number().int().positive().optional(),
  expiresAt: ISO.optional(),
  sourceSequence: z.string().max(64).regex(/^(0|[1-9]\d*)$/).optional(),
  producerVersion: z.string().min(1).max(40),
  dataStatus: z.enum(DATA_STATUSES),
  accessClass: z.enum(ACCESS_CLASSES),
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
  payload: z.record(z.string(), z.unknown()),
}).strict();
export type FabricEvent = z.infer<typeof FabricEventV1>;

/**
 * Canonical JSON cannot quietly serialize unsupported objects (e.g. Date or Map)
 * to {} or a sparse array to []. Such collisions would make replay hashes lie.
 * The general-purpose receipt helper still omits undefined object properties, as
 * JSON.stringify does. Event payloads themselves must already be JSON data.
 */
function encodeCanonicalJson(value: unknown, strictFields: boolean): string {
  const ancestors = new Set<object>();
  function encode(v: unknown, depth: number): string {
    if (depth > MAX_JSON_DEPTH) throw new Error('payload too deep');
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error('non-finite number in payload');
      return JSON.stringify(v);
    }
    if (v === undefined) throw new Error('undefined in payload');
    if (typeof v !== 'object') throw new Error('unsupported JSON value in payload');
    if (ancestors.has(v)) throw new Error('cyclic payload');
    if (Object.getOwnPropertySymbols(v).length) throw new Error('symbol keys in payload');
    ancestors.add(v);
    try {
      if (Array.isArray(v)) {
        if (Object.getPrototypeOf(v) !== Array.prototype) throw new Error('non-plain array in payload');
        if (Object.getOwnPropertyNames(v).length !== v.length + 1 || Object.keys(v).length !== v.length)
          throw new Error('sparse, hidden or extended array in payload');
        const values: string[] = [];
        for (let i = 0; i < v.length; i++) {
          const field = Object.getOwnPropertyDescriptor(v, String(i));
          if (!field || !('value' in field)) throw new Error('sparse or accessor array in payload');
          values.push(encode(field.value, depth + 1));
        }
        return `[${values.join(',')}]`;
      }
      const prototype: unknown = Object.getPrototypeOf(v);
      if (prototype !== null && prototype !== Object.prototype) throw new Error('non-plain object in payload');
      const fields: string[] = [];
      for (const key of Object.getOwnPropertyNames(v).sort()) {
        const field = Object.getOwnPropertyDescriptor(v, key)!;
        if (!field.enumerable) throw new Error('hidden property in payload');
        if (!('value' in field)) throw new Error('accessor property in payload');
        if (field.value === undefined && !strictFields) continue;
        fields.push(`${JSON.stringify(key)}:${encode(field.value, depth + 1)}`);
      }
      return `{${fields.join(',')}}`;
    } finally {
      ancestors.delete(v);
    }
  }
  return encode(value, 0);
}
/** Sort object keys recursively; preserve the historical hashes of JSON records. */
export const canonicalJson = (v: unknown): string => encodeCanonicalJson(v, false);
export const payloadHash = (payload: unknown) => sha256(canonicalJson(payload));

function forbiddenKeys(v: unknown, path = 'payload', out: string[] = [], depth = 0): string[] {
  if (depth > MAX_JSON_DEPTH) { out.push(`${path} (too deep)`); return out; }
  if (Array.isArray(v)) v.forEach((x, i) => forbiddenKeys(x, `${path}[${i}]`, out, depth + 1));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (FORBIDDEN_KEY.test(k.replace(/[-_]/g, ''))) out.push(`${path}.${k}`); forbiddenKeys(x, `${path}.${k}`, out, depth + 1); }
  return out;
}

/** The actual committed PAPER fill producer (exec/fillEvents.ts) and its replay
 * readers use this shape. It validates evidence, not account/financial authority. */
const FillRecordedPayload = z.object({
  orderId: ID,
  positionId: ID,
  decisionId: z.string().nullable(),
  strategy: z.string(),
  side: z.enum(['BUY', 'SELL']),
  qty: z.number().positive(),
  price: z.number().positive(),
  fee: z.number().nonnegative(),
  impactBps: z.number(),
  closed: z.boolean(),
  netPnlAfterFill: z.number(),
  sessionEvidence: z.object({
    sessionId: ID,
    sessionVersion: z.number().int().positive(),
    fencingEpoch: z.number().int().positive(),
  }).strict().optional(),
}).strict();

function validateFillEvidence(e: FabricEvent, errors: string[]): void {
  const parsed = FillRecordedPayload.safeParse(e.payload);
  if (!parsed.success) {
    errors.push(...parsed.error.issues.map(i => `fill.recorded.v1 payload.${i.path.join('.')}: ${i.message}`));
    return;
  }
  const fill = parsed.data;
  if (e.environment !== 'PAPER' || !e.accountId || e.dataStatus !== 'VERIFIED' || e.occurredAt === null)
    errors.push('recorded fill requires verified PAPER account and occurrence evidence');
  if (e.causationId !== fill.orderId || e.correlationId !== fill.positionId)
    errors.push('recorded fill causal order/position references do not match the payload');
  if (fill.side === 'BUY' && fill.closed)
    errors.push('recorded BUY fill cannot close a PAPER position');
  if (fill.side === 'SELL' && fill.sessionEvidence)
    errors.push('recorded SELL fill cannot claim a new entry session authorization');
}

export type ValidationResult = { ok: true; event: FabricEvent } | { ok: false; errors: string[] };
/**
 * Full validation: envelope schema, an implemented catalog topic, matching producer identity,
 * source class and access class match the catalog, payload hash matches, payload size within the topic's limit,
 * no secret-looking keys, and time is coherent (receivedAt ≤ recordedAt; occurredAt not after receivedAt + skew).
 * Anything unknown is rejected (V3-04 F04): never silently accepted. An identity
 * string and checksum are not authentication or trading authorization; the
 * owning transaction and readers still verify their authoritative records.
 */
export function validateEvent(raw: unknown, opts: { maxClockSkewMs?: number } = {}): ValidationResult {
  let parsed: ReturnType<typeof FabricEventV1.safeParse>;
  let originalEnvelope: string;
  let encoded: string;
  try {
    // Validate descriptors and the raw payload before the schema parser can read
    // an accessor, discard an inherited/hidden field, or normalize a different object.
    // Optional envelope fields may be undefined in the internal producer, but
    // event payloads must be strict JSON, with no omitted fields.
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('event is not an object');
    originalEnvelope = encodeCanonicalJson(raw, false);
    const original = Object.getOwnPropertyDescriptor(raw, 'payload');
    if (!original || !('value' in original)) throw new Error('payload is not an own JSON field');
    encoded = encodeCanonicalJson(original.value, true);
    parsed = FabricEventV1.safeParse(raw);
  } catch { return { ok: false, errors: ['event or payload is not canonical JSON'] }; }
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.map(String).join('.') || 'event'}: ${i.message}`) };
  const e = parsed.data; const errors: string[] = [];
  try {
    // Never certify a checksum over a sanitized shape that differs from the
    // supplied envelope, including fields outside the hashed payload.
    if (originalEnvelope !== encodeCanonicalJson(e, false) || encoded !== encodeCanonicalJson(e.payload, true))
      throw new Error('event changed during schema parsing');
  } catch { return { ok: false, errors: ['event or payload is not canonical JSON'] }; }
  const secrets = forbiddenKeys(e.payload);
  if (secrets.length) return { ok: false, errors: [`payload contains secret-like keys: ${secrets.slice(0, 5).join(', ')}`] };
  const spec = topicSpec(e.eventType);
  if (!spec) errors.push(`unknown event type ${e.eventType}`);
  else {
    if (spec.status === 'RESERVED') errors.push(`${e.eventType} is reserved: no producer is implemented yet`);
    if (spec.status === 'STATE_EXISTS_NO_EVENT') errors.push(`${e.eventType} has authoritative state but no event producer`);
    if (e.source !== spec.producer) errors.push(`${e.eventType} may only be produced by ${spec.producer}`);
    if (e.sourceClass !== spec.sourceClass) errors.push(`${e.eventType} must have sourceClass ${spec.sourceClass}`);
    if (e.accessClass !== spec.accessClass) errors.push(`${e.eventType} must have accessClass ${spec.accessClass}`);
    if (Buffer.byteLength(encoded) > spec.maxPayloadBytes) errors.push(`payload exceeds ${spec.maxPayloadBytes} bytes for ${e.eventType}`);
  }
  if (sha256(encoded) !== e.payloadHash) errors.push('payloadHash does not match the payload');
  const skew = opts.maxClockSkewMs ?? 5_000;
  if (!Number.isFinite(skew) || skew < 0) errors.push('invalid clock skew limit');
  if (Date.parse(e.receivedAt) > Date.parse(e.recordedAt)) errors.push('receivedAt is after recordedAt');
  if (e.occurredAt !== null && Date.parse(e.occurredAt) > Date.parse(e.receivedAt) + skew) errors.push('occurredAt is in the future relative to receivedAt');
  if (e.causationId === e.eventId) errors.push('event cannot be its own cause');
  if (e.eventType === 'fill.recorded.v1') validateFillEvidence(e, errors);
  return errors.length ? { ok: false, errors } : { ok: true, event: e };
}

/** Builds a valid envelope (computes hash and times). Throws with every reason if the result would be invalid. */
export function buildEvent(input: Omit<FabricEvent, 'schemaVersion' | 'payloadHash' | 'recordedAt' | 'receivedAt'> & { receivedAt?: string; recordedAt?: string }, nowMs = Date.now()): FabricEvent {
  // The producer must not evaluate getters while spreading an input envelope.
  encodeCanonicalJson(input, false);
  const now = new Date(nowMs).toISOString();
  const candidate = { schemaVersion: 'fabric.event.v1' as const, ...input, receivedAt: input.receivedAt ?? now, recordedAt: input.recordedAt ?? now, payloadHash: payloadHash(input.payload) };
  const r = validateEvent(candidate);
  if (!r.ok) throw new Error(`invalid fabric event: ${r.errors.join('; ')}`);
  return r.event;
}
