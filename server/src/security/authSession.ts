import { randomBytes } from 'node:crypto';

export class AuthError extends Error {
  constructor(message: string, public statusCode = 401) { super(message); }
}

export const SESSION_MS = 12 * 3600_000;
export const createSessionToken = () => randomBytes(32).toString('hex');
