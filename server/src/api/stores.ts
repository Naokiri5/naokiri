/**
 * G3 step 1 (docs/brainos/API_POSTGRES_PLAN.md): the stores the HTTP API reads and writes, chosen once by the
 * composition root for the authoritative writer. Routes call through this object; no route picks a store itself.
 *
 * SQLite is the only store a server runs on (ops/financialWriter.ts). A PostgreSQL API exists only for offline
 * rehearsal and tests (buildApp refuses it otherwise). On PostgreSQL every route not yet moved
 * (api/routeGroups.ts POSTGRES_READY_ROUTES) refuses each request with 503, so an unmoved route can never read
 * stale SQLite data or change SQLite trading state in a PostgreSQL process.
 */
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { POSTGRES_READY_ROUTES } from './routeGroups.js';

export type ApiStores =
  | { readonly writer: 'sqlite'; readonly postgres: null }
  | { readonly writer: 'postgres'; readonly postgres: PostgresRehearsalSession };

export const sqliteApiStores = (): ApiStores => ({ writer: 'sqlite', postgres: null });
export const postgresApiStores = (session: PostgresRehearsalSession): ApiStores => ({ writer: 'postgres', postgres: session });

export const ROUTE_NOT_ON_POSTGRES = 'ROUTE_NOT_ON_POSTGRES';

/** The `METHOD /path` key a request or route is listed under; HEAD is keyed by its GET. */
export const routeKey = (method: string, url: string) => `${method === 'HEAD' ? 'GET' : method} ${url}`;

/**
 * Whether this request must be refused on these stores: on PostgreSQL, any route not yet moved (and any request that
 * matched no route). Runs as the API plugin's first onRequest hook, before the owner-session check, which itself
 * reads the session store.
 */
export function refusedOnStores(stores: ApiStores, method: string, url: string | undefined): boolean {
  return stores.writer === 'postgres' && !(url !== undefined && POSTGRES_READY_ROUTES.has(routeKey(method, url)));
}

export const refusalBody = { error: `This page is not available on PostgreSQL yet (${ROUTE_NOT_ON_POSTGRES}).` } as const;
