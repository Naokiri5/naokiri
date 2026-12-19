// G3 step 1 (docs/brainos/API_POSTGRES_PLAN.md): the API's store seam. Every registered route is listed in
// api/routeGroups.ts; on PostgreSQL every route not yet moved refuses before any store is read, including the
// owner-session check; SQLite behaviour is unchanged.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { freshDb } from './helpers.js';
import { closeDb } from '../src/db/db.js';
import { config } from '../src/config.js';
import { getControl } from '../src/core/mode.js';
import { buildApp } from '../src/index.js';
import { routes } from '../src/api/routes.js';
import { API_ROUTE_GROUPS, POSTGRES_READY_ROUTES } from '../src/api/routeGroups.js';
import { postgresApiStores, ROUTE_NOT_ON_POSTGRES, routeKey } from '../src/api/stores.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { normalizeApiAnswer } from './apiParity.js';

/** A PostgreSQL session that fails any query: an unmoved route must never reach it. */
const unreachable = () => new PostgresRehearsalSession(async () => { throw new Error('PostgreSQL was queried'); }, 'mia_rehearsal_api_seam');

async function registeredRoutes(): Promise<string[]> {
  const keys = new Set<string>();
  const app = Fastify();
  app.addHook('onRoute', r => { for (const m of [r.method].flat()) if (m !== 'HEAD') keys.add(routeKey(m, r.url)); });
  await app.register(routes);
  await app.ready();
  await app.close();
  return [...keys].sort();
}

describe('API store seam', () => {
  const offline = config.offline;
  beforeEach(() => { freshDb(); });
  afterEach(() => { config.offline = offline; closeDb(); });

  it('lists every registered route in exactly one plan group, and nothing else', async () => {
    expect(await registeredRoutes()).toEqual(Object.keys(API_ROUTE_GROUPS).sort());
    for (const key of POSTGRES_READY_ROUTES) expect(API_ROUTE_GROUPS[key]).toBeDefined();
  });

  it('on SQLite, routes answer as before', async () => {
    const app = await buildApp();
    try {
      expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/api/overview' })).statusCode).toBe(401);
    } finally { await app.close(); }
  });

  it('on PostgreSQL, every unmoved route refuses before the owner-session check, and changes nothing', async () => {
    config.offline = true;
    const app = await buildApp({ stores: postgresApiStores(unreachable()) });
    const control = JSON.stringify(getControl());
    try {
      for (const key of Object.keys(API_ROUTE_GROUPS)) {
        if (POSTGRES_READY_ROUTES.has(key)) continue;
        const [method, path] = key.split(' ');
        const url = path.replace(/:[A-Za-z]+/g, 'x');
        const res = await app.inject({ method: method as 'GET', url, headers: { 'x-mia-csrf': '1', 'content-type': 'application/json' },
          ...(method === 'GET' ? {} : { payload: '{}' }) });
        // 503 refusal, not 401: the guard ran before the session lookup.
        expect({ key, status: res.statusCode }).toEqual({ key, status: 503 });
        expect(res.json().error).toContain(ROUTE_NOT_ON_POSTGRES);
      }
      expect(JSON.stringify(getControl())).toBe(control);
    } finally { await app.close(); }
  });

  it('refuses a PostgreSQL API outside offline rehearsal', async () => {
    config.offline = false;
    await expect(buildApp({ stores: postgresApiStores(unreachable()) })).rejects.toThrow(/POSTGRES_API_REHEARSAL_ONLY/);
  });

  it('the parity helper masks only wall-clock values', () => {
    expect(normalizeApiAnswer({ createdAt: 123, id: 'a', qty: 2, at: '2026-12-19T10:00:00.000Z', note: '3.2s old', rows: [{ ts: 9, px: 1.5 }] }))
      .toEqual({ createdAt: '<time>', id: 'a', qty: 2, at: '<time>', note: '<age> old', rows: [{ ts: '<time>', px: 1.5 }] });
  });
});
