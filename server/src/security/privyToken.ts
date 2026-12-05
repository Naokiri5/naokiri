import { createLocalJWKSet, createRemoteJWKSet, errors, exportJWK, importSPKI, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { AuthError } from './authSession.js';

/** Privy app ids are exactly 25 characters (the React SDK refuses anything else). */
const APP_ID_RE = /^[A-Za-z0-9]{25}$/;
const DID_RE = /^did:privy:[A-Za-z0-9_-]{8,128}$/;
const ISSUER = 'privy.io';

export interface PrivyLink { userId: string; linkedAt: number }
export const privySignInBody = z.strictObject({ accessToken: z.string().min(20).max(4096) });
const loginMethod = z.enum(['wallet', 'email', 'google', 'passkey']);

function privyLoginMethods(): (z.infer<typeof loginMethod>)[] | null {
  const configured = process.env.MIA_PRIVY_LOGIN_METHODS;
  if (configured === undefined) return ['wallet'];
  const methods = z.array(loginMethod).min(1).max(4).safeParse(configured.split(',').map(method => method.trim()));
  if (!methods.success || !methods.data.includes('wallet') || new Set(methods.data).size !== methods.data.length) return null;
  return methods.data;
}

export function isPrivyUserId(value: unknown): value is string {
  return typeof value === 'string' && DID_RE.test(value);
}

export function privyAppId(): string | null {
  const v = process.env.MIA_PRIVY_APP_ID?.trim();
  return v && APP_ID_RE.test(v) ? v : null;
}
export const privyEnabled = () => privyAppId() !== null && privyLoginMethods() !== null;

export function privyClientConfig(linked: boolean, ownerConfigured = linked, embeddedWallets = false) {
  const appId = privyAppId();
  const loginMethods = privyLoginMethods();
  return { enabled: !!appId && loginMethods !== null, appId, linked, ownerConfigured, loginMethods: loginMethods ?? [],
    embeddedWallets, walletActions: 'LOCKED' as const };
}
/** A set-but-invalid MIA_PRIVY_APP_ID leaves Privy OFF; this explains why (for the startup log). */
export function privyConfigProblem(): string | null {
  const v = process.env.MIA_PRIVY_APP_ID?.trim();
  if (v && !APP_ID_RE.test(v)) return 'MIA_PRIVY_APP_ID is set but is not a 25-character Privy app id; Privy sign-in stays OFF';
  if (!privyLoginMethods()) return 'MIA_PRIVY_LOGIN_METHODS must contain wallet and optional unique email, google and passkey entries';
  return null;
}

let keyCache: { appId: string; source: string; key: JWTVerifyGetKey } | null = null;
export class PrivyVerificationUnavailable extends AuthError {
  constructor(message: string) { super(message, 503); }
}
/** Test hook: inject a key resolver (e.g. a local JWKS) instead of the dashboard key / remote JWKS. */
export function _setPrivyKeyForTests(jwks: JSONWebKeySet | null) {
  keyCache = jwks ? { appId: privyAppId() ?? '', source: 'test', key: createLocalJWKSet(jwks) } : null;
}
async function verificationKey(appId: string): Promise<JWTVerifyGetKey> {
  if (keyCache && (keyCache.appId === appId || keyCache.source === 'test')) return keyCache.key;
  const pem = process.env.MIA_PRIVY_VERIFICATION_KEY?.trim().replace(/\\n/g, '\n');
  let key: JWTVerifyGetKey;
  if (pem) {
    try {
      const publicKey = await importSPKI(pem, 'ES256');
      const { kty, crv } = await exportJWK(publicKey);
      if (kty !== 'EC' || crv !== 'P-256') throw new Error('expected an ES256 verification key');
      key = () => publicKey;
    } catch {
      throw new PrivyVerificationUnavailable('MIA could not load its configured Privy verification key. Ask the server administrator to check the public key.');
    }
  } else {
    const remote = createRemoteJWKSet(new URL(`https://auth.privy.io/api/v1/apps/${encodeURIComponent(appId)}/jwks.json`), { timeoutDuration: 5000, cooldownDuration: 30_000 });
    key = async (header, token) => {
      try { return await remote(header, token); }
      catch (error) {
        if (error instanceof errors.JWKSNoMatchingKey || error instanceof errors.JWKSMultipleMatchingKeys) throw error;
        throw new PrivyVerificationUnavailable('The Privy verification service is unavailable. Try signing in again shortly.');
      }
    };
  }
  keyCache = { appId, source: pem ? 'pem' : 'jwks', key };
  return key;
}

/** Verify the signed subject and deadline without initializing an application database. */
export async function verifyPrivyProof(token: unknown): Promise<{ appId: string; subject: string; expiresAt: number }> {
  const appId = privyAppId();
  if (!appId || !privyLoginMethods()) throw new AuthError('Privy sign-in is not enabled on this server', 404);
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096) throw new AuthError('invalid Privy token');
  const key = await verificationKey(appId);
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: ISSUER, audience: appId, algorithms: ['ES256'], requiredClaims: ['iat', 'exp', 'sid'], clockTolerance: 5,
    });
    // Privy also signs identity tokens for this app and subject. Access tokens attest a provider session via sid.
    if (!isPrivyUserId(payload.sub) || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp * 1000) ||
        typeof payload.sid !== 'string' || !payload.sid.trim())
      throw new Error('bad claims');
    return { appId, subject: payload.sub, expiresAt: payload.exp * 1000 };
  } catch (error) {
    if (error instanceof PrivyVerificationUnavailable) throw error;
    throw new AuthError('invalid or expired Privy token'); // never echo verifier internals
  }
}

export async function verifyPrivyAccessToken(token: unknown): Promise<string> {
  return (await verifyPrivyProof(token)).subject;
}
