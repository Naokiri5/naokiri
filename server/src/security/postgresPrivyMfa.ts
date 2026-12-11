/**
 * Server-verified owner MFA (authenticator app, RFC 6238) for the Postgres identity gateway.
 *
 * A Privy access token cannot show that anyone just completed a challenge (the SDK refreshes it silently), so
 * risk-increasing capabilities require a fresh authenticator code that this server verifies itself. The browser
 * never supplies "MFA verified": the gateway derives it from the `verified` map below.
 *
 * State lives in two `settings` rows that the restricted runtime role can reach under RLS (see the grant scripts):
 *  - `privy_mfa_v1`: the enrolled secret, the last accepted step (replay protection), one pending enrollment and
 *    the session hashes that passed a code. Rows for ended sessions are pruned on every write.
 *  - `privy_mfa_enroll_v1`: written ONLY by an operator (scripts/privy-mfa-provision.mjs, as the schema owner). It
 *    holds the SHA-256 of a one-time code that the FIRST enrollment must present, so a stolen browser session alone
 *    can never add a second factor. The runtime can only mark it consumed. Re-enrollment needs a current code.
 *
 * Failures use their own throttle lane, so guessing codes cannot lock the owner out of signing in. Requests without a
 * live owner session are refused before they reach that budget.
 * Limit: the restricted runtime role can read and write this state, so MFA does not protect against a leaked runtime
 * database credential (the same trust level as the SQLite design).
 * Every accepted step and every rejected code is appended to the hash-chained audit log.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { appendPostgresAudit } from '../core/postgresAudit.js';
import { sha256 } from '../core/util.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { AuthError, SESSION_MS } from './authSession.js';
import { readOwner, sessionHash, SESSION_TOKEN } from './postgresPrivyOwner.js';
import { MFA_LANE, reservePrivyAttempt, settlePrivyAttempt } from './postgresPrivyThrottle.js';
import { privyAppId } from './privyToken.js';
import { base32Decode, base32Encode, matchCounter, otpauthUri } from './totpCore.js';

export const MFA_KEY = 'privy_mfa_v1';
export const MFA_ENROLL_KEY = 'privy_mfa_enroll_v1';
export const MFA_PENDING_TTL_MS = 10 * 60_000;
/** A verification lasts for the session that earned it, never longer than a session can live. */
export const MFA_VERIFIED_MS = SESSION_MS;
const MAX_VERIFIED = 64;
const AUDIT_UNVERIFIED = 'MFA_AUDIT_UNVERIFIED';

const hash64 = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.int().nonnegative();
const secret = z.string().regex(/^[A-Z2-7]{32}$/);
const mfaState = z.strictObject({
  secret: secret.nullable(),
  enrolledAt: instant.nullable(),
  lastCounter: instant,
  pending: z.strictObject({ secret, createdAt: instant, session: hash64 }).nullable(),
  verified: z.record(hash64, instant),
});
export type MfaState = z.infer<typeof mfaState>;
const EMPTY: MfaState = { secret: null, enrolledAt: null, lastCounter: 0, pending: null, verified: {} };
const enrollGrant = z.union([
  z.strictObject({ codeHash: hash64, expiresAt: instant }),
  z.strictObject({ consumedAt: instant }),
]);

export const enrollmentCodeHash = (code: string) => sha256(`mia-mfa-enroll/v1:${code.toUpperCase().replace(/[^A-Z0-9]/g, '')}`);

function parseState(value: unknown): MfaState {
  if (value === undefined) return { ...EMPTY, verified: {} };
  try {
    if (typeof value !== 'string' || value.length > 64_000) throw new Error('MFA_STATE_INVALID');
    return mfaState.parse(JSON.parse(value));
  } catch {
    throw new AuthError('MIA could not verify the authenticator state.', 503);
  }
}

/** Read-only view for session state: never throws for an absent row; malformed state fails closed. */
export async function readMfaStatus(query: PgQuery, session: string | null, now: number) {
  const state = parseState((await query('SELECT value FROM settings WHERE key=$1', [MFA_KEY]))[0]?.value);
  const at = session ? state.verified[session] : undefined;
  return { enrolled: state.secret !== null, verified: state.secret !== null && at !== undefined && now - at < MFA_VERIFIED_MS };
}

async function lockState(query: PgQuery) {
  await query('INSERT INTO settings(key,value,updated_at) VALUES($1,$2,0) ON CONFLICT(key) DO NOTHING',
    [MFA_KEY, JSON.stringify(EMPTY)]);
  return parseState((await query('SELECT value FROM settings WHERE key=$1 FOR UPDATE', [MFA_KEY]))[0]?.value);
}

async function saveState(query: PgQuery, state: MfaState, now: number) {
  // Keep only verifications for sessions that still exist, bounded, so revoked sessions lose MFA immediately.
  const live = new Set((await query('SELECT token_hash FROM sessions WHERE expires_at > $1', [now])).map(row => String(row.token_hash)));
  const kept = Object.entries(state.verified).filter(([hash, at]) => live.has(hash) && now - at < MFA_VERIFIED_MS)
    .sort((a, b) => b[1] - a[1]).slice(0, MAX_VERIFIED);
  state.verified = Object.fromEntries(kept);
  await query('UPDATE settings SET value=$1, updated_at=$2 WHERE key=$3', [JSON.stringify(state), now, MFA_KEY]);
}

async function audit(query: PgQuery, actor: 'owner' | 'anonymous', action: string, detail: object) {
  await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
  await appendPostgresAudit(query, actor, action, detail, AUDIT_UNVERIFIED);
}

/** Accepts a code only for a step newer than the last accepted one (single use), then records the step. */
function acceptCode(state: MfaState, code: unknown, now: number): boolean {
  if (!state.secret || typeof code !== 'string') return false;
  const hit = matchCounter(base32Decode(state.secret), code.trim(), now);
  if (hit === null || hit <= state.lastCounter) return false;
  state.lastCounter = hit;
  return true;
}

function consumeEnrollCode(row: { value?: unknown } | undefined, code: unknown, now: number): boolean {
  if (typeof code !== 'string' || code.length > 64 || typeof row?.value !== 'string') return false;
  let grant: z.infer<typeof enrollGrant>;
  try { grant = enrollGrant.parse(JSON.parse(row.value)); } catch { return false; }
  if (!('codeHash' in grant) || grant.expiresAt <= now) return false;
  return timingSafeEqual(Buffer.from(enrollmentCodeHash(code)), Buffer.from(grant.codeHash));
}

type Rejection = { mfaReason: string };
function reject(reason: string, message: string): never {
  throw Object.assign(new AuthError(message, 403), { mfaReason: reason } satisfies Rejection);
}

export type EnrollProof = { enrollCode?: unknown; otp?: unknown };
export type EnrollBegin = { secret: string; otpauth: string; expiresInSec: number };

export class PostgresPrivyMfa {
  constructor(private readonly db: PostgresRehearsalSession, private readonly expectedOwner?: string) {}

  /** The caller's session hash if it is a live owner session, else null. */
  private async liveSession(query: PgQuery, appId: string, token: string, lock: boolean) {
    const owner = await readOwner(query, lock, this.expectedOwner);
    if (!owner) return null;
    const session = sessionHash(appId, owner, token);
    const now = await postgresClock(query);
    const live = await query('SELECT expires_at::text FROM sessions WHERE token_hash=$1', [session]);
    return live.length === 1 && postgresInteger(live[0].expires_at) > now ? { session, now } : null;
  }

  /** Runs one throttled MFA step for a live owner session; rejected codes are counted and audited in their own commit. */
  private async attempt<T>(token: unknown, client: string, step: string,
    work: (query: PgQuery, session: string, now: number) => Promise<T>): Promise<T> {
    const appId = privyAppId();
    const noSession = () => new AuthError('An active MIA owner session is required.');
    if (!appId || typeof token !== 'string' || !SESSION_TOKEN.test(token)) throw noSession();
    // Check the session before reserving: requests with invented cookies must not spend the shared MFA budget
    // (that would let anyone lock the owner out of verification).
    if (!await this.db.readSnapshot(query => this.liveSession(query, appId, token, false))) throw noSession();
    const reservation = await this.db.transaction(query => reservePrivyAttempt(query, client, MFA_LANE));
    try {
      return await this.db.transaction(async query => {
        // Successful and rejected attempts both acquire the throttle before the audit lock.
        // A failed check rolls back this settlement before the rejection is counted.
        await settlePrivyAttempt(query, reservation, 'accepted', MFA_LANE);
        const live = await this.liveSession(query, appId, token, true);
        if (!live) throw noSession();
        return work(query, live.session, live.now);
      });
    } catch (error) {
      const reason = (error as Partial<Rejection>).mfaReason;
      const outcome = error instanceof AuthError && (error.statusCode === 401 || error.statusCode === 403) ? 'rejected' : 'unavailable';
      try {
        await this.db.transaction(async query => {
          await settlePrivyAttempt(query, reservation, outcome, MFA_LANE);
          if (reason) await audit(query, 'anonymous', 'auth.mfa.failed', { step, reason });
        });
      } catch { throw new AuthError('MIA could not finalize the authenticator attempt.', 503); }
      throw error;
    }
  }

  /**
   * Starts enrollment and returns the new secret once. The first enrollment needs the operator's one-time code;
   * replacing an enrolled authenticator needs a current code from it.
   */
  beginEnrollment(token: unknown, proof: EnrollProof, client: string): Promise<EnrollBegin> {
    return this.attempt(token, client, 'enroll.begin', async (query, session, now) => {
      const state = await lockState(query);
      const replacing = state.secret !== null;
      if (replacing) {
        // Replacing the second factor needs a session that already passed it, plus a fresh code.
        if (!(now - (state.verified[session] ?? -Infinity) < MFA_VERIFIED_MS))
          throw new AuthError('Verify this session with your current authenticator before replacing it.', 409);
        if (!acceptCode(state, proof.otp, now)) reject('bad-code', 'A current code from your existing authenticator is required to replace it.');
      } else {
        const row = (await query('SELECT value FROM settings WHERE key=$1 FOR UPDATE', [MFA_ENROLL_KEY]))[0];
        if (!consumeEnrollCode(row, proof.enrollCode, now))
          reject('bad-enroll-code', 'That setup code is wrong, used or expired. Ask the MIA operator for a new one.');
        await query('UPDATE settings SET value=$1, updated_at=$2 WHERE key=$3',
          [JSON.stringify({ consumedAt: now }), now, MFA_ENROLL_KEY]);
      }
      const newSecret = base32Encode(randomBytes(20));
      state.pending = { secret: newSecret, createdAt: now, session };
      await saveState(query, state, now);
      await audit(query, 'owner', 'auth.mfa.enroll.begin', { replacing });
      return { secret: newSecret, otpauth: otpauthUri(newSecret), expiresInSec: MFA_PENDING_TTL_MS / 1000 };
    });
  }

  /** Completes enrollment with a code from the new authenticator. The confirming session counts as verified. */
  confirmEnrollment(token: unknown, otp: unknown, client: string): Promise<{ enrolled: true }> {
    return this.attempt(token, client, 'enroll.confirm', async (query, session, now) => {
      const state = await lockState(query);
      const pending = state.pending;
      if (!pending || pending.session !== session || now - pending.createdAt >= MFA_PENDING_TTL_MS)
        throw new AuthError('No authenticator setup is in progress for this session, or it expired. Start again.', 409);
      const hit = typeof otp === 'string' ? matchCounter(base32Decode(pending.secret), otp.trim(), now) : null;
      if (hit === null) reject('bad-code', 'That code does not match the new authenticator. Check the device clock and try the current code.');
      Object.assign(state, { secret: pending.secret, enrolledAt: now, lastCounter: hit, pending: null,
        verified: { [session]: now } });
      await saveState(query, state, now);
      await audit(query, 'owner', 'auth.mfa.enrolled', {});
      return { enrolled: true as const };
    });
  }

  /** Verifies a fresh authenticator code for this session. Codes are single use. */
  verify(token: unknown, otp: unknown, client: string): Promise<{ verified: true }> {
    return this.attempt(token, client, 'verify', async (query, session, now) => {
      const state = await lockState(query);
      if (!state.secret) throw new AuthError('Set up an authenticator app in Security Center first.', 409);
      if (!acceptCode(state, otp, now)) reject('bad-code', 'That authenticator code is wrong or was already used. Wait for the next code.');
      state.verified[session] = now;
      await saveState(query, state, now);
      await audit(query, 'owner', 'auth.mfa.verified', {});
      return { verified: true as const };
    });
  }
}
