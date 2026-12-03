import { isIP } from 'node:net';
import pg from 'pg';
import { RateLimitError } from '../core/ratelimit.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { AuthError, readSessionCookie, sessionCookie } from './authSession.js';
import { allowsApiOrigin } from './origins.js';
import { PostgresPrivySessions } from './postgresPrivySessions.js';
import { isPrivyUserId, privyClientConfig, privyEnabled, privySignInBody } from './privyToken.js';

const PREVIEW_BRANCH = 'codex/mia-privy-wallet-preview';
const PREVIEW_SCHEMA = 'mia_rehearsal_wallet_access';
const PREVIEW_ROLE = 'mia_wallet_preview';
const MAX_LOGIN_BYTES = 8192;
const ROUTES = new Map([
  ['/api/auth/state', 'GET'], ['/api/auth/privy/config', 'GET'],
  ['/api/auth/privy/login', 'POST'], ['/api/auth/logout', 'POST'],
]);

function previewDatabase(origin: URL) {
  if (process.env.VERCEL_ENV !== 'preview' || process.env.VERCEL_GIT_COMMIT_REF !== PREVIEW_BRANCH ||
      process.env.MIA_WALLET_PREVIEW !== '1') return null;
  const hosts = [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL];
  if (origin.protocol !== 'https:' || !/^[a-z0-9-]+\.vercel\.app$/.test(origin.host) || !hosts.includes(origin.host)) return null;
  const owner = process.env.MIA_PRIVY_OWNER_ID?.trim();
  const credentials = URL.parse(process.env.MIA_WALLET_PREVIEW_DATABASE_URL ?? '');
  if (!privyEnabled() || !isPrivyUserId(owner) || !credentials || credentials.protocol !== 'postgresql:' ||
      credentials.username !== PREVIEW_ROLE || !credentials.password || !credentials.hostname.endsWith('.neon.tech')) return null;
  // Use Node's verified TLS defaults. Reject connection-string overrides of TLS files and verification.
  credentials.search = '';
  credentials.searchParams.set('sslmode', 'verify-full');
  return { owner, connectionString: credentials.href };
}

type WalletSessions = Pick<PostgresPrivySessions, 'sessionState' | 'signIn' | 'logout'>;
type WithSessions = <T>(config: { owner: string; connectionString: string }, work: (sessions: WalletSessions) => Promise<T>) => Promise<T>;

const withPreviewSessions: WithSessions = async ({ owner, connectionString }, work) => {
  const db = new pg.Client({ connectionString, connectionTimeoutMillis: 3500, statement_timeout: 10_000,
    application_name: 'mia_privy_wallet_preview' });
  let connectionError: Error | undefined;
  db.on('error', error => { connectionError = error; });
  try {
    await db.connect();
    const query: PgQuery = async (sql, params = []) => {
      if (connectionError) throw connectionError;
      return (await db.query(sql, params)).rows;
    };
    return await work(new PostgresPrivySessions(new PostgresRehearsalSession(query, PREVIEW_SCHEMA), owner));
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
export async function handlePrivyWalletPreview(request: Request, withSessions = withPreviewSessions): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (ROUTES.get(url.pathname) !== request.method) return undefined;
  const config = previewDatabase(url);
  if (!config) return undefined;

  const origin = request.headers.get('origin');
  if (!allowsApiOrigin(Object.fromEntries(request.headers), 'https', url.origin) ||
      (request.method === 'POST' && (origin !== url.origin || request.headers.get('x-mia-csrf') !== '1'))) {
    return json({ error: 'The request must come from this wallet preview.' }, 403);
  }

  try {
    const token = readSessionCookie(request.headers.get('cookie') ?? undefined);
    if (url.pathname === '/api/auth/privy/login') {
      const accessToken = await loginProof(request);
      const ip = request.headers.get('x-vercel-forwarded-for');
      if (!ip || !isIP(ip)) throw new AuthError('The preview could not verify the client address.', 503);
      const session = await withSessions(config, sessions => sessions.signIn(accessToken, ip));
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie(session, true) });
    }
    if (url.pathname === '/api/auth/logout') {
      await withSessions(config, sessions => sessions.logout(token));
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie(undefined, true) });
    }

    const { linked, expiresAt } = await withSessions(config, sessions => sessions.sessionState(token));
    const privy = privyClientConfig(linked);
    return json(url.pathname === '/api/auth/privy/config' ? privy : {
      mode: 'privy', scope: 'wallet-only', setup: linked, authenticated: expiresAt !== null, privy,
    });
  } catch (error) {
    if (error instanceof RateLimitError) return json({ error: error.message }, 429, { 'retry-after': String(error.retryAfterSec) });
    if (error instanceof AuthError) return json({ error: error.message }, error.statusCode);
    console.error('Privy wallet preview dependency failed', url.pathname);
    return json({ error: 'The MIA wallet sign-in service is temporarily unavailable.' }, 503);
  }
}
