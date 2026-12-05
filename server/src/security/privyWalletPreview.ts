import { isIP } from 'node:net';
import pg from 'pg';
import { RateLimitError } from '../core/ratelimit.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { AuthError, readSessionCookie, sessionCookie } from './authSession.js';
import { authHealthTick, type AuthHealth } from './authHealth.js';
import { allowsApiOrigin } from './origins.js';
import { PostgresPrivySessions } from './postgresPrivySessions.js';
import { isPrivyUserId, privyClientConfig, privyEnabled, privySignInBody } from './privyToken.js';

const MAX_LOGIN_BYTES = 8192;
const HEALTH_CACHE_MS = 30_000;
let healthCache: { at: number; health: Promise<AuthHealth> } | null = null;
/** Test hook. */
export function _resetAuthHealthCache() { healthCache = null; }
const ROUTES = new Map([
  ['/api/auth/state', 'GET'], ['/api/auth/privy/config', 'GET'],
  ['/api/auth/privy/login', 'POST'], ['/api/auth/logout', 'POST'], ['/api/auth/health', 'GET'],
  ['/api/auth/sessions/revoke-others', 'POST'],
]);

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

/** Production serves only the exact configured canonical HTTPS origin; anything else falls through to the gate. */
function productionOrigin(origin: URL) {
  if (process.env.VERCEL_ENV !== 'production' || process.env.MIA_WALLET_PRODUCTION !== '1') return false;
  const canonical = URL.parse(process.env.MIA_PUBLIC_ORIGIN?.trim() ?? '');
  return !!canonical && canonical.protocol === 'https:' && canonical.pathname === '/' && !canonical.search &&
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
  const target = productionOrigin(origin) ? DEPLOYMENTS.production : previewDeployment(origin);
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

type WalletSessions = Pick<PostgresPrivySessions, 'sessionState' | 'signIn' | 'logout' | 'revokeOtherSessions'>;
type WithSessions = <T>(config: WalletDeployment, work: (sessions: WalletSessions) => Promise<T>) => Promise<T>;

const withWalletSessions: WithSessions = async ({ owner, connectionString, schema, applicationName }, work) => {
  const db = new pg.Client({ connectionString, connectionTimeoutMillis: 3500, statement_timeout: 10_000,
    application_name: applicationName });
  let connectionError: Error | undefined;
  db.on('error', error => { connectionError = error; });
  try {
    await db.connect();
    const query: PgQuery = async (sql, params = []) => {
      if (connectionError) throw connectionError;
      return (await db.query(sql, params)).rows;
    };
    return await work(new PostgresPrivySessions(new PostgresRehearsalSession(query, schema), owner));
  } finally {
    await db.end();
  }
};

function json(body: object, status = 200, headers?: Record<string, string>) {
  return Response.json(body, { status, headers: {
    'cache-control': 'no-store, max-age=0', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex', ...headers,
  } });
}

async function loginProof(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AuthError('The login body must be JSON.', 415);
  }
  if (Number(request.headers.get('content-length')) > MAX_LOGIN_BYTES) throw new AuthError('The login request is too large.', 413);
  const reader = request.body?.getReader();
  if (!reader) throw new AuthError('A valid Privy access token is required.', 400);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_LOGIN_BYTES) {
        await reader.cancel().catch(() => {});
        throw new AuthError('The login request is too large.', 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return privySignInBody.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).accessToken; }
  catch { throw new AuthError('A valid Privy access token is required.', 400); }
}

/** Undefined hands the request back to the existing fail-closed Vercel gate. */
export async function handlePrivyWalletPreview(request: Request, withSessions = withWalletSessions): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (ROUTES.get(url.pathname) !== request.method) return undefined;
  const config = walletDeployment(url);
  if (url.pathname === '/api/auth/health') {
    // Status only: booleans and a reachability probe. No session, owner id, address or secret is returned.
    // Inactive origins must not read or populate an admitted deployment's health cache.
    if (!config) return json(await authHealthTick(null), 503);
    // One probe per instance per HEALTH_CACHE_MS bounds database load from anonymous callers.
    const now = Date.now();
    if (!healthCache || now - healthCache.at >= HEALTH_CACHE_MS) {
      // An anonymous session-state read proves the restricted role can reach its schema.
      healthCache = { at: now, health: authHealthTick(() => withSessions(config, async sessions => { await sessions.sessionState(undefined); })) };
    }
    const health = await healthCache.health;
    return json(health, health.status === 'ok' ? 200 : 503);
  }
  if (!config) return undefined;

  const origin = request.headers.get('origin');
  if (!allowsApiOrigin(Object.fromEntries(request.headers), 'https', url.origin) ||
      (request.method === 'POST' && (origin !== url.origin || request.headers.get('x-mia-csrf') !== '1'))) {
    return json({ error: 'The request must come from this MIA site.' }, 403);
  }

  try {
    const token = readSessionCookie(request.headers.get('cookie') ?? undefined);
    if (url.pathname === '/api/auth/privy/login') {
      const accessToken = await loginProof(request);
      const ip = request.headers.get('x-vercel-forwarded-for');
      if (!ip || !isIP(ip)) throw new AuthError('MIA could not verify the client address.', 503);
      const session = await withSessions(config, sessions => sessions.signIn(accessToken, ip));
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie(session, true) });
    }
    if (url.pathname === '/api/auth/sessions/revoke-others') {
      const revoked = await withSessions(config, sessions => sessions.revokeOtherSessions(token));
      return json({ ok: true, revoked });
    }
    if (url.pathname === '/api/auth/logout') {
      await withSessions(config, sessions => sessions.logout(token));
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie(undefined, true) });
    }

    const state = await withSessions(config, sessions => sessions.sessionState(token));
    const privy = privyClientConfig(state.linked);
    return json(url.pathname === '/api/auth/privy/config' ? privy : {
      mode: 'privy', scope: 'wallet-only', setup: state.linked, authenticated: state.expiresAt !== null, privy,
      readiness: { authentication: 'ready', dashboardData: 'unavailable', paperExecution: 'locked', liveExecution: 'locked' },
      ...(state.expiresAt !== null ? {
        sessionTtlMs: state.remainingMs, activeSessions: state.activeSessions,
        // Show linked addresses only on the canonical origin. Preview remains identity-only.
        ...(config.schema === DEPLOYMENTS.production.schema ? { walletOwnerId: state.ownerId } : {}),
      } : {}),
    });
  } catch (error) {
    if (error instanceof RateLimitError) return json({ error: error.message }, 429, { 'retry-after': String(error.retryAfterSec) });
    if (error instanceof AuthError) return json({ error: error.message }, error.statusCode);
    console.error('Privy wallet sign-in dependency failed', url.pathname);
    return json({ error: 'The MIA wallet sign-in service is temporarily unavailable.' }, 503);
  }
}
