/** Machine-only monitoring contract. This Web Crypto/fetch module deliberately does
 * not import runtime configuration, database, execution or notification authority. */
export const WATCHDOG_PATH = '/api/ops/watchdog-health';
export const WATCHDOG_NONCE_HEADER = 'x-mia-watchdog-nonce';
export const WATCHDOG_SCHEMA = 'mia.watchdog.health.v1';
export const WATCHDOG_MAX_AGE_MS = 30_000;
const hex256 = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
const stamp = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
const decode = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], byte => Number.parseInt(byte, 16));
const encode = (bytes: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
export const validWatchdogKey = (key: unknown): key is string => typeof key === 'string' && hex256.test(key);
export const validWatchdogNonce = validWatchdogKey;

export interface WatchdogHealth {
  schema: typeof WATCHDOG_SCHEMA;
  nonce: string;
  generatedAt: number;
  role: 'LEADER' | 'STANDBY' | 'STOPPED' | 'OFFLINE';
  ready: boolean;
  paperControl: boolean;
  protectionAt: number | null;
  integrityAt: number | null;
}
export interface SignedWatchdogHealth { health: WatchdogHealth; signature: string }
const requestMessage = (nonce: string) => JSON.stringify(['mia.watchdog.request.v1', WATCHDOG_PATH, nonce]);
const responseMessage = (h: WatchdogHealth) => JSON.stringify([WATCHDOG_SCHEMA, h.nonce, h.generatedAt, h.role,
  h.ready, h.paperControl, h.protectionAt, h.integrityAt]);
async function hmacKey(key: string) {
  if (!validWatchdogKey(key)) throw new Error('Invalid watchdog key');
  return crypto.subtle.importKey('raw', decode(key), {name:'HMAC', hash:'SHA-256'}, false, ['sign','verify']);
}
async function mac(key: string, message: string) {
  return encode(await crypto.subtle.sign('HMAC', await hmacKey(key), encoder.encode(message)));
}
async function checkMac(key: string, signature: unknown, message: string) {
  if (!validWatchdogKey(key) || typeof signature !== 'string' || !hex256.test(signature)) return false;
  return crypto.subtle.verify('HMAC', await hmacKey(key), decode(signature), encoder.encode(message));
}
export async function watchdogRequestProof(key: string, nonce: string) {
  if (!validWatchdogNonce(nonce)) throw new Error('Invalid watchdog nonce');
  return mac(key, requestMessage(nonce));
}
export async function authorizeWatchdogRequest(key: string, nonce: unknown, authorization: unknown) {
  return validWatchdogNonce(nonce) && typeof authorization === 'string' &&
    authorization.startsWith('Bearer ') && checkMac(key, authorization.slice(7), requestMessage(nonce));
}

/** Enforce the exact wire path and unambiguous credentials before any runtime
 * observation. Node may discard or merge duplicate Authorization headers in
 * its parsed header map, so inspect raw header pairs instead. This preserves the
 * v1 nonce challenge protocol; it is not a durable request replay registry. */
export function watchdogRequestCredentials(method: string, url: string | undefined,
  rawHeaders: readonly string[]): { nonce: string; authorization: string } | null {
  if (method !== 'GET' || url !== WATCHDOG_PATH || rawHeaders.length % 2 !== 0) return null;
  let nonce: string | undefined, authorization: string | undefined;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase(), value = rawHeaders[i + 1];
    if (name === WATCHDOG_NONCE_HEADER) {
      if (nonce !== undefined) return null;
      nonce = value;
    } else if (name === 'authorization') {
      if (authorization !== undefined) return null;
      authorization = value;
    }
  }
  return validWatchdogNonce(nonce) && typeof authorization === 'string' ? { nonce, authorization } : null;
}
export async function signWatchdogHealth(key: string, health: WatchdogHealth): Promise<SignedWatchdogHealth> {
  return {health, signature: await mac(key, responseMessage(health))};
}
const keysExact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));

/** Authenticate exact, nonce-bound, fresh observations. No response or replay can
 * be treated as verified health solely because the HTTP code was successful. */
export async function verifyWatchdogHealth(key: string, nonce: string, raw: unknown, at: number): Promise<WatchdogHealth | null> {
  if (!validWatchdogNonce(nonce) || !stamp(at) || !keysExact(raw, ['health','signature'])) return null;
  const h = raw.health;
  if (!keysExact(h, ['schema','nonce','generatedAt','role','ready','paperControl','protectionAt','integrityAt']) ||
      h.schema !== WATCHDOG_SCHEMA || h.nonce !== nonce || !stamp(h.generatedAt) ||
      h.generatedAt > at || at - h.generatedAt > WATCHDOG_MAX_AGE_MS ||
      (typeof h.role !== 'string' || !['LEADER','STANDBY','STOPPED','OFFLINE'].includes(h.role)) ||
      typeof h.ready !== 'boolean' || typeof h.paperControl !== 'boolean' ||
      ![h.protectionAt, h.integrityAt].every(x => x === null || (stamp(x) && x <= (h.generatedAt as number)))) return null;
  const health = h as unknown as WatchdogHealth;
  if (health.ready && (health.role !== 'LEADER' || !health.paperControl || health.protectionAt === null || health.integrityAt === null)) return null;
  return await checkMac(key, raw.signature, responseMessage(health)) ? health : null;
}

export type WatchdogObservation = { status: 'HEALTHY' | 'UNHEALTHY'; health: WatchdogHealth;
  qualificationBreaches: string[]; tradingAuthority: false } |
  { status: 'UNKNOWN'; reason: 'INVALID_CONFIG' | 'TRANSPORT_FAILED' | 'UNVERIFIED_RESPONSE'; tradingAuthority: false };

/** The observer's sampled qualification thresholds, not authorization rules.
 * Re-evaluate at durable observation time as a signed receipt can outlive
 * the protection checkpoint that it describes. */
export function watchdogQualificationBreaches(health: WatchdogHealth, at: number): string[] {
  return [
    ...(health.protectionAt === null || at - health.protectionAt > 15_000 ? ['PROTECTION_15S_UNVERIFIED'] : []),
    ...(health.integrityAt === null || at - health.integrityAt > 120_000 ? ['INTEGRITY_120S_UNVERIFIED'] : []),
  ];
}

/** Shared small machine-response parser; no raw provider payload is persisted. */
export async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body || response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json')
    throw new Error('Invalid response');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', {fatal:true});
  let size = 0, data = '';
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) throw new Error('Response too large');
      data += decoder.decode(value, {stream:true});
    }
    return JSON.parse(data + decoder.decode());
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** Actual externally runnable probe; network/config failures are UNKNOWN, never
 * implicitly healthy. The tighter design-brief SLAs are advisory, not OMS rules. */
export async function pollWatchdog(url: string, key: string, fetcher: typeof fetch = fetch, clock = Date.now): Promise<WatchdogObservation> {
  const unknown = (reason: 'INVALID_CONFIG' | 'TRANSPORT_FAILED' | 'UNVERIFIED_RESPONSE') =>
    ({status:'UNKNOWN' as const, reason, tradingAuthority:false as const});
  let target: URL;
  try {
    target = new URL(url);
    if (!validWatchdogKey(key) || target.protocol !== 'https:' || target.username || target.password ||
        target.pathname !== WATCHDOG_PATH || target.hash || target.search) return unknown('INVALID_CONFIG');
  } catch { return unknown('INVALID_CONFIG'); }
  const nonce = encode(crypto.getRandomValues(new Uint8Array(32)));
  let response: Response;
  try {
    response = await fetcher(target, {method:'GET', redirect:'error', credentials:'omit', cache:'no-store', signal:AbortSignal.timeout(5_000),
      headers:{authorization:'Bearer ' + await watchdogRequestProof(key, nonce), [WATCHDOG_NONCE_HEADER]:nonce, accept:'application/json'}});
  } catch { return unknown('TRANSPORT_FAILED'); }
  try {
    if (response.redirected || ![200,503].includes(response.status)) return unknown('UNVERIFIED_RESPONSE');
    const raw = await boundedJson(response);
    const now = clock();
    const health = await verifyWatchdogHealth(key, nonce, raw, now);
    if (!health || (response.status === 200) !== health.ready) return unknown('UNVERIFIED_RESPONSE');
    const breaches = watchdogQualificationBreaches(health, now);
    return {status:health.ready ? 'HEALTHY' : 'UNHEALTHY', health, qualificationBreaches:breaches, tradingAuthority:false};
  } catch { return unknown('UNVERIFIED_RESPONSE'); }
  finally { await response.body?.cancel().catch(() => {}); }
}
