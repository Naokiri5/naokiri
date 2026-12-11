import { sha256 } from '../core/util.js';
import { appendPostgresAudit } from '../core/postgresAudit.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { AuthError, createSessionToken, SESSION_MS } from './authSession.js';
import { reservePrivyAttempt, settlePrivyAttempt } from './postgresPrivyThrottle.js';
import { isPrivyUserId, privyAppId, verifyPrivyProof, type PrivyLink } from './privyToken.js';

const SESSION_TOKEN = /^[a-f0-9]{64}$/;

/** Scope opaque tokens to one provider app and binding, separate from imported SQLite hashes. */
const sessionHash = (appId: string, owner: PrivyLink, token: string) =>
  sha256(`mia-privy-postgres/v1:${appId}:${owner.userId}:${owner.linkedAt}:${token}`);

function verifyIssuanceWindow(proof: Awaited<ReturnType<typeof verifyPrivyProof>>, attemptExpiresAt: number | null, now: number) {
  if (!attemptExpiresAt || attemptExpiresAt <= now) throw new AuthError('The MIA sign-in attempt expired. Try again.', 503);
  if (privyAppId() !== proof.appId) throw new AuthError('MIA Privy app configuration changed during sign-in.', 503);
  if (proof.expiresAt <= now) throw new AuthError('The Privy proof expired while sign-in was being verified.');
}

async function readOwner(query: PgQuery, lock: boolean): Promise<PrivyLink | null> {
  const row = (await query("SELECT value FROM settings WHERE key='privy_link'" + (lock ? ' FOR UPDATE' : '')))[0];
  if (!row) return null;
  try {
    if (typeof row.value !== 'string') throw new Error('INVALID_OWNER_LINK');
    const owner: Partial<PrivyLink> | null = JSON.parse(row.value);
    if (owner === null) return null;
    if (!isPrivyUserId(owner.userId) || typeof owner.linkedAt !== 'number' ||
        !Number.isSafeInteger(owner.linkedAt) || owner.linkedAt <= 0) throw new Error('INVALID_OWNER_LINK');
    return { userId: owner.userId, linkedAt: owner.linkedAt };
  } catch {
    throw new AuthError('MIA owner binding could not be verified.', 503);
  }
}

/**
 * P2 rehearsal against imported canonical settings and sessions. Callers must never expose this
 * through HTTP without a trusted client identifier, the production origin, scoped DB grants and hosting/data approvals.
 */
export class PostgresPrivySessions {
  constructor(private readonly db: PostgresRehearsalSession) {}

  async signIn(accessToken: unknown, client: string): Promise<string> {
    const attempt = await this.db.transaction(query => reservePrivyAttempt(query, client));
    try {
      const proof = await verifyPrivyProof(accessToken);
      return await this.db.transaction(async query => {
        const attemptExpiresAt = await settlePrivyAttempt(query, attempt, 'accepted');
        // Verification may wait for Privy. Read the binding after it finishes and lock it through issuance.
        const owner = await readOwner(query, true);
        if (!owner || owner.userId !== proof.subject) throw new AuthError('This Privy account is not the configured MIA owner.');
        const now = await postgresClock(query);
        verifyIssuanceWindow(proof, attemptExpiresAt, now);
        const token = createSessionToken();
        await query('DELETE FROM sessions WHERE expires_at <= $1', [now]);
        await query('INSERT INTO sessions(token_hash, created_at, expires_at) VALUES($1,$2,$3)',
          [sessionHash(proof.appId, owner, token), now, now + SESSION_MS]);
        await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
        verifyIssuanceWindow(proof, attemptExpiresAt, await postgresClock(query));
        await appendPostgresAudit(query, 'owner', 'auth.login', { method: 'privy', rehearsal: true }, 'AUTH_AUDIT_UNVERIFIED');
        return token;
      });
    } catch (error) {
      const outcome = error instanceof AuthError && error.statusCode === 401 ? 'rejected' : 'unavailable';
      try {
        await this.db.transaction(async query => {
          await settlePrivyAttempt(query, attempt, outcome);
          if (outcome === 'rejected') {
            await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
            await appendPostgresAudit(query, 'anonymous', 'auth.login.failed',
              { method: 'privy', reason: 'proof-or-owner-rejected', rehearsal: true }, 'AUTH_AUDIT_UNVERIFIED');
          }
        });
      } catch { throw new AuthError('MIA could not finalize the sign-in attempt.', 503); }
      throw error;
    }
  }

  async activeSessionExpiry(token?: string): Promise<number | null> {
    const appId = privyAppId();
    if (!appId || !token || !SESSION_TOKEN.test(token)) return null;
    return this.db.readSnapshot(async query => {
      const owner = await readOwner(query, false);
      if (!owner) return null;
      const row = (await query('SELECT expires_at::text FROM sessions WHERE token_hash=$1', [sessionHash(appId, owner, token)]))[0];
      if (!row) return null;
      const expiresAt = postgresInteger(row.expires_at);
      return expiresAt > await postgresClock(query) ? expiresAt : null;
    });
  }

  async logout(token?: string): Promise<void> {
    const appId = privyAppId();
    if (!appId || !token || !SESSION_TOKEN.test(token)) return;
    await this.db.transaction(async query => {
      const owner = await readOwner(query, true);
      if (owner) await query('DELETE FROM sessions WHERE token_hash=$1', [sessionHash(appId, owner, token)]);
    });
  }
}
