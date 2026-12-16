import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { walletWorkspaceAccess } from '@mia/contracts/workspace-access';
import { RateLimitError } from '../core/ratelimit.js';
import { sha256 } from '../core/util.js';
import { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { AuthError, readSessionCookie, sessionCookie } from './authSession.js';
import { authHealthTick, type AuthHealth } from './authHealth.js';
import { allowsApiOrigin } from './origins.js';
import { SESSION_TOKEN } from './postgresPrivyOwner.js';
import { PostgresPrivySessions } from './postgresPrivySessions.js';
import { isPrivyUserId, privyAppId, privyClientConfig, privyEnabled, privySignInBody, PrivyVerificationUnavailable } from './privyToken.js';
import { WalletDatabaseFailure, withWalletDatabase, type WalletDatabaseReport } from './walletDatabase.js';

const MAX_AUTH_BODY_BYTES = 8192;
const AUTH_BODY_TIMEOUT_MS = 5_000;
const PUBLIC_BINDING_CACHE_MS = 3_000;
const MAX_CONCURRENT_SESSION_READS = 8;
const MAX_SESSION_READS_PER_CLIENT = 3;
const HEALTH_CACHE_MS = 30_000;
let healthCache: { at: number; requestId: string; health: Promise<AuthHealth> } | null = null;
/** Test hook. */
export function _resetAuthHealthCache() { healthCache = null; publicOwnerProbe = undefined; }
const ROUTES = new Map([
  ['/api/auth/state', 'GET'], ['/api/auth/privy/config', 'GET'],
  ['/api/auth/privy/login', 'POST'], ['/api/auth/logout', 'POST'], ['/api/auth/health', 'GET'],
  ['/api/auth/sessions/revoke-others', 'POST'], ['/api/auth/mfa/enroll', 'POST'], ['/api/auth/mfa/verify', 'POST'],
]);
const IDENTITY_READINESS = {
  authentication: 'ready',
  dashboardData: 'unavailable',
  paperExecution: 'locked',
  liveExecution: 'locked',
} as const;
const otpCode = z.string().regex(/^\d{6}$/);
const mfaEnrollBody = z.discriminatedUnion('step', [
  z.strictObject({ step: z.literal('begin'), enrollCode: z.string().min(8).max(64).optional(), otp: otpCode.optional() }),
  z.strictObject({ step: z.literal('confirm'), otp: otpCode }),
]);
const mfaVerifyBody = z.strictObject({ otp: otpCode });

/**
 * Each approved branch uses a distinct schema and login role with branch-scoped Preview bindings. Production
 * uses its own switch and database variable. The profiles only grant wallet identity, so every other /api
 * path stays behind the runtime gate.
 */
const DEPLOYMENTS = {
  preview: { schema: 'mia_rehearsal_wallet_access', role: 'mia_wallet_preview',
    databaseVar: 'MIA_WALLET_PREVIEW_DATABASE_URL', applicationName: 'mia_privy_wallet_preview' },
  privyOnePreview: { schema: 'mia_rehearsal_privy_one_preview', role: 'mia_wallet_privy_one_preview',
    databaseVar: 'MIA_WALLET_PREVIEW_DATABASE_URL', applicationName: 'mia_privy_one_preview' },
  production: { schema: 'mia_rehearsal_wallet_production', role: 'mia_wallet_production',
    databaseVar: 'MIA_WALLET_DATABASE_URL', applicationName: 'mia_privy_wallet_production' },
} as const;

export type WalletDeployment = { owner: string; connectionString: string; schema: string; applicationName: string };

/** The exact canonical HTTPS origin is the only possible production identity host. */
function productionOrigin(origin: URL) {
  if (process.env.VERCEL_ENV !== 'production') return false;
  const canonical = URL.parse(process.env.MIA_PUBLIC_ORIGIN?.trim() ?? '');
  return !!canonical && canonical.protocol === 'https:' && canonical.pathname === '/' && !canonical.search && !canonical.hash &&
    origin.protocol === 'https:' && origin.origin === canonical.origin;
}

function previewDeployment(origin: URL) {
  if (process.env.VERCEL_ENV !== 'preview' || process.env.MIA_WALLET_PREVIEW !== '1') return null;
  const hosts = [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL];
  if (origin.protocol !== 'https:' || !/^[a-z0-9-]+\.vercel\.app$/.test(origin.host) || !hosts.includes(origin.host))
    return null;
  switch (process.env.VERCEL_GIT_COMMIT_REF) {
    case 'codex/mia-privy-wallet-preview': return DEPLOYMENTS.preview;
    case 'codex/mia-privy-one-owner-wallets': return DEPLOYMENTS.privyOnePreview;
    default: return null;
  }
}

export function walletDeployment(origin: URL): WalletDeployment | null {
  const target = productionOrigin(origin) && process.env.MIA_WALLET_PRODUCTION === '1'
    ? DEPLOYMENTS.production : previewDeployment(origin);
  if (!target) return null;
  const owner = process.env.MIA_PRIVY_OWNER_ID?.trim();
  const credentials = URL.parse(process.env[target.databaseVar] ?? '');
  if (!privyEnabled() || !isPrivyUserId(owner) || !credentials || credentials.protocol !== 'postgresql:' ||
      credentials.username !== target.role || !credentials.password || !credentials.hostname.endsWith('.neon.tech')) return null;
  // Use Node's verified TLS defaults. Reject connection-string overrides of TLS files and verification.
  credentials.search = '';
  credentials.searchParams.set('sslmode', 'verify-full');
  return { owner, connectionString: credentials.href, schema: target.schema, applicationName: target.applicationName };
}

type WalletSessions = Pick<PostgresPrivySessions, 'sessionState' | 'signIn' | 'logout' | 'revokeOtherSessions' | 'mfa'>;
type WithSessions = <T>(config: WalletDeployment, work: (sessions: WalletSessions) => Promise<T>, report?: WalletDatabaseReport) => Promise<T>;

type PublicOwnerProbe = { key: string; read: WithSessions; expiresAt: number; linked: Promise<boolean> };
let publicOwnerProbe: PublicOwnerProbe | undefined;
let activeSessionReads = 0;
const clientSessionReads = new Map<string, number>();

// Connection retries and failure categories come from the shared wallet database boundary.
const withWalletSessions: WithSessions = (config, work, report) => withWalletDatabase(config,
  query => work(new PostgresPrivySessions(new PostgresRehearsalSession(query, config.schema), config.owner)), report);

/** Fixed log categories only: never a driver message, token, owner id or address. */
function failureCause(error: unknown) {
  if (error instanceof WalletDatabaseFailure) return error.category;
  if (error instanceof PrivyVerificationUnavailable) return 'privy_unavailable';
  if (error instanceof RateLimitError) return 'rate_limited';
  if (error instanceof AuthError) return error.statusCode === 401 ? 'auth_rejected'
    : error.statusCode >= 500 ? 'auth_unavailable' : 'request_rejected';
  return 'dependency_unknown';
}

/** Share anonymous binding checks within one instance. Never cache a session or an authorization decision. */
function publicOwnerLinked(config: WalletDeployment, withSessions: WithSessions, databaseReport?: WalletDatabaseReport) {
  const key = sha256(JSON.stringify([config.schema, config.connectionString, config.owner, privyAppId()]));
  if (publicOwnerProbe?.key === key && publicOwnerProbe.read === withSessions && performance.now() < publicOwnerProbe.expiresAt)
    return publicOwnerProbe.linked;

  const probe: PublicOwnerProbe = {
    key, read: withSessions, expiresAt: Infinity,
    linked: withSessions(config, async (sessions) => (await sessions.sessionState(undefined, false)).linked, databaseReport)
      .finally(() => { probe.expiresAt = performance.now() + PUBLIC_BINDING_CACHE_MS; }),
  };
  publicOwnerProbe = probe;
  return probe.linked;
}

/** A public state endpoint must not monopolize the instance's database connections. */
async function readOwnerSession(config: WalletDeployment, withSessions: WithSessions, token: string, includeMfa: boolean, client: string,
  databaseReport?: WalletDatabaseReport) {
  const clientReads = clientSessionReads.get(client) ?? 0;
  if (activeSessionReads >= MAX_CONCURRENT_SESSION_READS || clientReads >= MAX_SESSION_READS_PER_CLIENT)
    throw new RateLimitError('Too many MIA session checks. Try again shortly.', 2);
  activeSessionReads++;
  clientSessionReads.set(client, clientReads + 1);
  try { return await withSessions(config, (sessions) => sessions.sessionState(token, includeMfa), databaseReport); }
  finally {
    activeSessionReads--;
    const remaining = (clientSessionReads.get(client) ?? 1) - 1;
    if (remaining > 0) clientSessionReads.set(client, remaining);
    else clientSessionReads.delete(client);
  }
}

function json(body: object, status = 200, headers?: Record<string, string>) {
  return Response.json(body, { status, headers: {
    'cache-control': 'no-store, max-age=0', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex', ...headers,
  } });
}

/** Bound the total time and bytes spent before any database or provider call. */
async function jsonBody<T>(request: Request, schema: z.ZodType<T>, invalid: string): Promise<T> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AuthError('The request body must be JSON.', 415);
  }
  if (Number(request.headers.get('content-length')) > MAX_AUTH_BODY_BYTES) throw new AuthError('The request is too large.', 413);
  const reader = request.body?.getReader();
  if (!reader) throw new AuthError(invalid, 400);
  const timeout = new AuthError('The MIA request body did not arrive in time.', 408);
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    // Cancelling closes the reader immediately even if the source's cleanup is still pending.
    void reader.cancel().catch(() => {});
  };
  const deadline = performance.now() + AUTH_BODY_TIMEOUT_MS;
  const timer = setTimeout(interrupt, AUTH_BODY_TIMEOUT_MS);
  request.signal.addEventListener('abort', interrupt, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    if (request.signal.aborted) throw timeout;
    for (;;) {
      const { done, value } = await reader.read();
      if (interrupted || performance.now() >= deadline) throw timeout;
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_AUTH_BODY_BYTES) throw new AuthError('The request is too large.', 413);
      if (value.byteLength) chunks.push(value);
    }
    return schema.parse(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')));
  } catch (error) {
    const aborted = interrupted || request.signal.aborted || performance.now() >= deadline;
    // The underlying source may never finish cancelling. The response must still be bounded.
    if (!interrupted) void reader.cancel().catch(() => {});
    if (error instanceof AuthError) throw error;
    if (aborted) throw timeout;
    throw new AuthError(invalid, 400);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', interrupt);
    reader.releaseLock();
  }
}

/** Vercel's own forwarded address; the gateway refuses to rate-limit an unverifiable client. */
function forwardedClientAddress(request: Request) {
  const ip = request.headers.get('x-vercel-forwarded-for');
  return ip && isIP(ip) ? ip : undefined;
}

function clientAddress(request: Request) {
  const ip = forwardedClientAddress(request);
  if (!ip) throw new AuthError('MIA could not verify the client address.', 503);
  return ip;
}

export type OwnerSessionCheck = 'authenticated' | 'unauthenticated' | 'rate_limited' | 'unavailable';

/**
 * Narrow read-only owner check for non-auth endpoints. Every call re-reads the session from the database through the
 * same per-client and per-instance limits; no authorization decision is cached. `unavailable` covers an inactive
 * deployment, an unverifiable origin and any dependency failure, so callers fail closed.
 */
export async function checkOwnerSession(request: Request, withSessions = withWalletSessions): Promise<OwnerSessionCheck> {
  const url = new URL(request.url);
  const config = walletDeployment(url);
  if (!config || !allowsApiOrigin(Object.fromEntries(request.headers), 'https', url.origin)) return 'unavailable';
  const cookie = readSessionCookie(request.headers.get('cookie') ?? undefined);
  if (!cookie || !SESSION_TOKEN.test(cookie)) return 'unauthenticated';
  try {
    const state = await readOwnerSession(config, withSessions, cookie, false, forwardedClientAddress(request) ?? 'unknown');
    return state.expiresAt !== null ? 'authenticated' : 'unauthenticated';
  } catch (error) {
    if (error instanceof RateLimitError) return 'rate_limited';
    if (error instanceof AuthError && error.statusCode === 401) return 'unauthenticated';
    return 'unavailable';
  }
}

/** Undefined hands the request back to the existing fail-closed Vercel gate. */
export async function handlePrivyWalletPreview(request: Request, withSessions = withWalletSessions): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (ROUTES.get(url.pathname) !== request.method) return undefined;
  const requestId = randomUUID(); // Never trust a caller-supplied correlation ID.
  const startedAt = Date.now();
  const report = (stage: string, outcome: string, cause: string, status?: number, attempt?: number) => {
    // Only fixed categories, the allowlisted route, and server-generated metadata enter the log.
    const event = JSON.stringify({ event: 'mia.auth', requestId, route: url.pathname, stage, outcome, cause,
      ...(status === undefined ? {} : { status }), ...(attempt === undefined ? {} : { attempt }),
      durationMs: Math.max(0, Date.now() - startedAt) });
    if (status && status >= 500) console.error(event);
    else if (outcome === 'authenticated') console.info(event);
    else console.warn(event);
  };
  const databaseReport: WalletDatabaseReport = event => report(event.stage, event.outcome, event.cause, undefined, event.attempt);
  const respond = (body: object, status = 200, headers?: Record<string, string>) =>
    json(body, status, { 'x-mia-request-id': requestId, ...headers });
  const config = walletDeployment(url);
  if (url.pathname === '/api/auth/health') {
    // Status only: booleans and a reachability probe. No session, owner id, address or secret is returned.
    // Inactive origins must not read or populate an admitted deployment's health cache.
    if (!config) return productionOrigin(url) || previewDeployment(url) ? respond(await authHealthTick(null), 503) : undefined;
    // One probe per instance per HEALTH_CACHE_MS bounds database load from anonymous callers.
    const now = Date.now();
    if (!healthCache || now - healthCache.at >= HEALTH_CACHE_MS) {
      const health = authHealthTick(async () => {
        try {
          await withSessions(config, async sessions => {
            // A reachable schema without the expected owner binding is not healthy.
            if (!(await sessions.sessionState(undefined)).linked) throw new Error('Owner binding unavailable.');
          }, databaseReport);
        }
        catch (error) {
          report(error instanceof WalletDatabaseFailure ? error.stage : 'health', 'health_failed', failureCause(error), 503);
          throw error;
        }
      });
      healthCache = { at: now, requestId, health };
    }
    const probe = healthCache;
    const health = await probe.health;
    // A cached sample shares the original probe's diagnostics without reporting another failure.
    return json(health, health.status === 'ok' ? 200 : 503, { 'x-mia-request-id': probe.requestId });
  }
  if (!config) return undefined;
  const mfaEnabled = (config.schema === DEPLOYMENTS.privyOnePreview.schema && process.env.MIA_WALLET_PREVIEW_MFA === '1') ||
    (config.schema === DEPLOYMENTS.production.schema && process.env.MIA_WALLET_PRODUCTION_MFA === '1');
  if (url.pathname.startsWith('/api/auth/mfa/') && !mfaEnabled) return undefined;

  const origin = request.headers.get('origin');
  if (!allowsApiOrigin(Object.fromEntries(request.headers), 'https', url.origin) ||
      (request.method === 'POST' && (origin !== url.origin || request.headers.get('x-mia-csrf') !== '1'))) {
    report('request', 'request_rejected', 'origin_or_csrf', 403);
    return respond({ error: 'The request must come from this MIA site.' }, 403);
  }

  try {
    if (url.pathname === '/api/auth/privy/login') {
      const ip = clientAddress(request);
      const { accessToken } = await jsonBody(request, privySignInBody, 'A valid Privy access token is required.');
      const session = await withSessions(config, sessions => sessions.signIn(accessToken, ip), databaseReport);
      report('session', 'authenticated', 'none', 200);
      return respond({ ok: true }, 200, { 'set-cookie': sessionCookie(session, true) });
    }

    const cookie = readSessionCookie(request.headers.get('cookie') ?? undefined);
    const token = cookie && SESSION_TOKEN.test(cookie) ? cookie : undefined;
    const hasWellFormedToken = token !== undefined;
    if (!token && (url.pathname.startsWith('/api/auth/mfa/') || url.pathname === '/api/auth/sessions/revoke-others'))
      throw new AuthError('An active MIA owner session is required.');

    if (url.pathname === '/api/auth/mfa/enroll') {
      const ip = clientAddress(request);
      const body = await jsonBody(request, mfaEnrollBody, 'A setup step and a 6-digit code are required.');
      // The secret is returned once, to the session that started the setup, and never again.
      const result: object = await withSessions(config, async sessions => body.step === 'begin'
        ? sessions.mfa.beginEnrollment(token, body, ip) : sessions.mfa.confirmEnrollment(token, body.otp, ip), databaseReport);
      return respond({ ok: true, ...result });
    }
    if (url.pathname === '/api/auth/mfa/verify') {
      const ip = clientAddress(request);
      const { otp } = await jsonBody(request, mfaVerifyBody, 'A 6-digit authenticator code is required.');
      await withSessions(config, sessions => sessions.mfa.verify(token, otp, ip), databaseReport);
      return respond({ ok: true, verified: true });
    }
    if (url.pathname === '/api/auth/sessions/revoke-others') {
      if (!hasWellFormedToken) throw new AuthError('An active MIA owner session is required.');
      const revoked = await withSessions(config, sessions => sessions.revokeOtherSessions(token), databaseReport);
      return respond({ ok: true, revoked });
    }
    if (url.pathname === '/api/auth/logout') {
      if (hasWellFormedToken) await withSessions(config, sessions => sessions.logout(token), databaseReport);
      return respond({ ok: true }, 200, { 'set-cookie': sessionCookie(undefined, true) });
    }

    if (url.pathname === '/api/auth/privy/config') return respond(privyClientConfig(await publicOwnerLinked(config, withSessions, databaseReport)));
    const state = token ? await readOwnerSession(config, withSessions, token, mfaEnabled, forwardedClientAddress(request) ?? 'unknown', databaseReport) : null;
    const linked = state ? state.linked : await publicOwnerLinked(config, withSessions, databaseReport);
    const session = state && state.expiresAt !== null ? state : null;
    return respond({
      mode: 'privy', scope: 'wallet-only', setup: linked, authenticated: session !== null, privy: privyClientConfig(linked),
      readiness: IDENTITY_READINESS,
      ...(session ? {
        workspaceAccess: walletWorkspaceAccess, sessionTtlMs: session.remainingMs, activeSessions: session.activeSessions,
        // Server-derived only: true after this session passed a fresh authenticator code.
        mfaEnabled, mfaEnrolled: mfaEnabled && session.mfa.enrolled, mfaVerified: mfaEnabled && session.mfa.verified,
        // Show linked addresses only on the canonical origin. Preview remains identity-only.
        ...(config.schema === DEPLOYMENTS.production.schema ? { walletOwnerId: session.ownerId } : {}),
      } : {}),
    });
  } catch (error) {
    const status = error instanceof RateLimitError ? 429 : error instanceof AuthError ? error.statusCode : 503;
    report(error instanceof WalletDatabaseFailure ? error.stage : 'request', 'request_failed', failureCause(error), status);
    if (error instanceof RateLimitError) return respond({ error: error.message }, 429, { 'retry-after': String(error.retryAfterSec) });
    if (error instanceof AuthError)
      return respond({ error: error.message }, error.statusCode, error.statusCode === 503 ? { 'retry-after': '5' } : undefined);
    return respond({ error: 'The MIA sign-in service is temporarily unavailable.' }, 503, { 'retry-after': '5' });
  }
}
