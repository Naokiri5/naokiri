import { randomBytes } from 'node:crypto';
import { WORKSPACE_SESSION_MAX_MS } from '@mia/contracts/workspace-access';

export class AuthError extends Error {
  constructor(message: string, public statusCode = 401) { super(message); }
}

export const SESSION_MS = WORKSPACE_SESSION_MAX_MS;
export const createSessionToken = () => randomBytes(32).toString('hex');

const SESSION_COOKIE = 'mia_session=';

export function readSessionCookie(cookie?: string) {
  return cookie?.split(/;\s*/).find(part => part.startsWith(SESSION_COOKIE))?.slice(SESSION_COOKIE.length);
}

export function sessionCookie(token: string | undefined, secure: boolean) {
  const age = token === undefined ? 0 : SESSION_MS / 1000;
  return `${SESSION_COOKIE}${token ?? ''}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}; Max-Age=${age}`;
}
