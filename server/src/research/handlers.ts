import { createHash, timingSafeEqual } from 'node:crypto';
import { WalletDatabaseFailure, withWalletDatabase } from '../security/walletDatabase.js';
import { checkOwnerSession, type OwnerSessionCheck } from '../security/privyWalletPreview.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { collectResearchSnapshot, RESEARCH_STALE_AFTER_MS, type ResearchSnapshot } from './snapshot.js';
import { PostgresResearchStore, researchDatabase, RESEARCH_RETENTION_MS, type ResearchDatabase } from './store.js';

/**
 * HTTP boundary for the free research mode. A Vercel Schedule calls the tick; the signed-in owner reads the latest
 * snapshot. Evidence only: nothing here can place, size or authorize an order, and it never calls loadConfig() or SQLite.
 */
export const MIN_CRON_SECRET_LENGTH = 16;
/** Whole pass budget: both provider lanes run in parallel with their own bound, then one short write. */
export const RESEARCH_TICK_BUDGET_MS = 25_000;
const HEADERS = {
  'cache-control': 'no-store, max-age=0', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex',
} as const;

type Env = Record<string, string | undefined>;
export type WithResearchStore = <T>(database: ResearchDatabase, work: (store: PostgresResearchStore) => Promise<T>) => Promise<T>;
export const withResearchStore: WithResearchStore = (database, work) =>
  withWalletDatabase(database, (query: PgQuery) => work(new PostgresResearchStore(query)));

const reply = (body: object, status: number, headers?: Record<string, string>) =>
  Response.json(body, { status, headers: { ...HEADERS, ...headers } });
const log = (route: string, outcome: string, cause: string) =>
  (outcome === 'ok' ? console.info : console.error)(JSON.stringify({ event: 'mia.research', route, outcome, cause }));

/** Compare fixed-length digests so neither length nor content leaks through timing. */
function bearerMatches(header: string | null, secret: string) {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(header ?? ''), digest(`Bearer ${secret}`));
}

export interface TickDependencies {
  env?: Env;
  now?: () => number;
  collect?: (signal: AbortSignal) => Promise<ResearchSnapshot>;
  withStore?: WithResearchStore;
}

export async function handleResearchTick(request: Request, deps: TickDependencies = {}): Promise<Response> {
  const { env = process.env, now = Date.now, withStore = withResearchStore } = deps;
  const collect = deps.collect ?? ((signal: AbortSignal) => collectResearchSnapshot({ signal, now }));
  if (request.method !== 'GET') return reply({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
  if (env.VERCEL_ENV !== 'production') return reply({ error: 'research_disabled' }, 503);
  const secret = env.CRON_SECRET;
  if (!secret || secret.length < MIN_CRON_SECRET_LENGTH) { log('tick', 'rejected', 'secret_unconfigured'); return reply({ error: 'research_unconfigured' }, 503); }
  if (!bearerMatches(request.headers.get('authorization'), secret)) { log('tick', 'rejected', 'unauthorized'); return reply({ error: 'unauthorized' }, 401); }
  const database = researchDatabase(env.MIA_RESEARCH_DATABASE_URL);
  if (!database) { log('tick', 'rejected', 'database_unconfigured'); return reply({ error: 'research_unconfigured' }, 503); }

  const budget = AbortSignal.timeout(RESEARCH_TICK_BUDGET_MS);
  try {
    const snapshot = await collect(budget);
    const { pruned } = await withStore(database, async store => {
      await store.bootstrap();
      await store.append(snapshot);
      return { pruned: await store.prune(now(), RESEARCH_RETENTION_MS) };
    });
    log('tick', 'ok', 'none');
    return reply({
      status: 'ok', capturedAt: snapshot.capturedAt, pruned,
      fast: snapshot.fast.status, deep: snapshot.deep.status,
    }, 200);
  } catch (error) {
    // Fixed categories only: never a driver or provider message, connection detail or snapshot content.
    log('tick', 'failed', error instanceof WalletDatabaseFailure ? error.category : 'tick_failed');
    return reply({ error: 'research_failed' }, 503, { 'retry-after': '60' });
  }
}

export interface LatestDependencies {
  env?: Env;
  now?: () => number;
  checkOwner?: (request: Request) => Promise<OwnerSessionCheck>;
  withStore?: WithResearchStore;
}

export async function handleResearchLatest(request: Request, deps: LatestDependencies = {}): Promise<Response> {
  const { env = process.env, now = Date.now, checkOwner = checkOwnerSession, withStore = withResearchStore } = deps;
  if (request.method !== 'GET') return reply({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
  // Preview builds of unreviewed branches must never receive the production research credential.
  if (env.VERCEL_ENV !== 'production') return reply({ error: 'research_unavailable' }, 503);
  // Authorization is decided per request and is never cached.
  const owner = await checkOwner(request);
  if (owner === 'rate_limited') return reply({ error: 'rate_limited' }, 429, { 'retry-after': '2' });
  if (owner === 'unavailable') return reply({ error: 'research_unavailable' }, 503, { 'retry-after': '5' });
  if (owner !== 'authenticated') return reply({ error: 'owner_session_required' }, 401);
  const database = researchDatabase(env.MIA_RESEARCH_DATABASE_URL);
  if (!database) return reply({ error: 'research_unavailable' }, 503);
  try {
    const latest = await withStore(database, store => store.latest());
    if (!latest) return reply({ schemaVersion: 'mia.research-latest.v1', snapshot: null }, 200);
    const ageMs = Math.max(0, now() - latest.capturedAt.getTime());
    return reply({
      schemaVersion: 'mia.research-latest.v1', id: latest.id, capturedAt: latest.snapshot.capturedAt, ageMs,
      stale: ageMs > RESEARCH_STALE_AFTER_MS, snapshot: latest.snapshot,
    }, 200);
  } catch (error) {
    log('latest', 'failed', error instanceof WalletDatabaseFailure ? error.category : 'read_failed');
    return reply({ error: 'research_unavailable' }, 503, { 'retry-after': '5' });
  }
}
