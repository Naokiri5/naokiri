import { sha256 } from '../core/util.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { AuthError } from './authSession.js';
import { isPrivyUserId, type PrivyLink } from './privyToken.js';

/** Opaque MIA session tokens are 32 random bytes in hex. */
export const SESSION_TOKEN = /^[a-f0-9]{64}$/;

/** Scope opaque tokens to one provider app and binding, separate from imported SQLite hashes. */
export const sessionHash = (appId: string, owner: PrivyLink, token: string) =>
  sha256(`mia-privy-postgres/v1:${appId}:${owner.userId}:${owner.linkedAt}:${token}`);

/** Reads (and optionally locks) the single owner binding; any malformed or unexpected value fails closed. */
export async function readOwner(query: PgQuery, lock: boolean, expectedOwner?: string): Promise<PrivyLink | null> {
  const row = (await query("SELECT value FROM settings WHERE key='privy_link'" + (lock ? ' FOR UPDATE' : '')))[0];
  try {
    if (row && typeof row.value !== 'string') throw new Error('INVALID_OWNER_LINK');
    const owner: Partial<PrivyLink> | null = row ? JSON.parse(row.value as string) : null;
    if (owner === null && expectedOwner === undefined) return null;
    if (!owner || !isPrivyUserId(owner.userId) || typeof owner.linkedAt !== 'number' ||
        !Number.isSafeInteger(owner.linkedAt) || owner.linkedAt <= 0 ||
        (expectedOwner !== undefined && owner.userId !== expectedOwner)) throw new Error('INVALID_OWNER_LINK');
    return { userId: owner.userId, linkedAt: owner.linkedAt };
  } catch {
    throw new AuthError('MIA owner binding could not be verified.', 503);
  }
}
