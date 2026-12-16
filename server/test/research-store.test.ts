import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { withWalletDatabase } from '../src/security/walletDatabase.js';
import { handleResearchLatest, handleResearchTick, withResearchStore, type WithResearchStore } from '../src/research/handlers.js';
import { PostgresResearchStore, RESEARCH_SCHEMA, type ResearchDatabase } from '../src/research/store.js';
import { collectResearchSnapshot, type ResearchSnapshot } from '../src/research/snapshot.js';

/** Same isolated loopback CI fixture as the other PostgreSQL 16 suites. */
const configured = process.env.MIA_TEST_POSTGRES_URL;
if (process.env.MIA_REQUIRE_POSTGRES_TESTS === '1' && !configured)
  throw new Error('Dedicated PostgreSQL 16 verification requires MIA_TEST_POSTGRES_URL');
function testUrl() {
  const url = new URL(configured ?? '');
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
      url.username !== 'mia_ci' || url.pathname !== '/mia_rehearsal_ci' ||
      /[?#]/.test(url.href) || !Number(url.port))
    throw new Error('Research store tests require the isolated loopback CI database');
  return url;
}

/** Each case owns a new database. Never clean up a name we did not successfully create. */
async function isolated(work: (fixture: ResearchDatabase) => Promise<void>) {
  const url = testUrl();
  const name = 'mia_research_test_' + randomUUID().replace(/-/g, '');
  const admin = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
  try {
    await admin.connect();
    const version = Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num);
    expect(version).toBeGreaterThanOrEqual(160000);
    expect(version).toBeLessThan(170000);
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
    try {
      url.pathname = '/' + name;
      await work({ connectionString: url.href, applicationName: name });
    } finally {
      await admin.query(`DROP DATABASE ${name}`);
    }
  } finally {
    await admin.end();
  }
}

const at = (ms: number) => collectResearchSnapshot({ now: () => ms, fetchers: {
  fastPairs: async () => { throw new Error('x'); }, deepSnapshot: async () => { throw new Error('x'); } } });

describe.skipIf(!configured)('PostgreSQL research snapshot store', () => {
  const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
  const run = (work: (store: PostgresResearchStore, fixture: ResearchDatabase) => Promise<void>) =>
    isolated(fixture => withResearchStore(fixture, async store => {
      await store.bootstrap();
      await work(store, fixture);
    }));

  it('bootstraps idempotently and reads an empty store', async () => {
    await isolated(fixture => withWalletDatabase(fixture, async query => {
      // Mirror the deployment guide. The fixture name is generated locally from a UUID.
      const role = fixture.applicationName;
      await query('BEGIN');
      try {
        await query(`CREATE ROLE ${role} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB`);
        await query(`CREATE SCHEMA ${RESEARCH_SCHEMA} AUTHORIZATION ${role}`);
        await query(`SET LOCAL ROLE ${role}`);
        const [rights] = await query("SELECT has_database_privilege(current_database(), 'CREATE') AS allowed");
        expect(rights.allowed).toBe(false);

        const store = new PostgresResearchStore(query);
        await store.bootstrap();
        await store.bootstrap();
        expect(await store.latest()).toBeNull();
        const snapshot = await at(NOW);
        await store.append(snapshot);
        expect((await store.latest())?.snapshot).toEqual(snapshot);
        expect(await store.prune(NOW)).toBe(0);
      } finally {
        // The temporary role and its schema belong only to this transaction.
        await query('ROLLBACK');
      }
    }));
  });

  it('appends, returns the newest snapshot and round-trips the payload', async () => {
    const older = await at(NOW - 60_000), newer: ResearchSnapshot = await at(NOW);
    await run(async (store, fixture) => {
      await store.append(older);
      const id = await store.append(newer);
      const latest = await store.latest();
      expect(latest?.id).toBe(id);
      expect(latest?.capturedAt.toISOString()).toBe(newer.capturedAt);
      expect(latest?.snapshot).toEqual(newer);
      // A separate connection must see both committed rows.
      const rows = await withWalletDatabase(fixture, query => query(`SELECT schema_version, payload_sha256 FROM ${RESEARCH_SCHEMA}.snapshots`));
      expect(rows).toHaveLength(2);
      expect(rows[0].payload_sha256).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  it('prunes only rows older than the window and always keeps the newest', async () => {
    await run(async store => {
      await store.append(await at(NOW - 60_000));
      await store.append(await at(NOW));
      await store.append(await at(NOW - 10 * 86_400_000));
      expect(await store.prune(NOW)).toBe(1);
      expect(await store.prune(NOW)).toBe(0);
      // Even when everything is older than the window, the newest row survives.
      expect(await store.prune(NOW + 30 * 86_400_000)).toBe(1);
      expect((await store.latest())?.snapshot.capturedAt).toBe(new Date(NOW).toISOString());
    });
  });

  it('refuses to store a snapshot that violates the schema', async () => {
    await run(async store => {
      await expect(store.append({ ...(await at(NOW)), tradingAuthority: true } as never)).rejects.toThrow();
    });
  });

  it('stores a research tick and returns it only to the authenticated owner', async () => {
    await isolated(async fixture => {
      const env = { VERCEL_ENV: 'production', CRON_SECRET: randomUUID(),
        MIA_RESEARCH_DATABASE_URL: 'postgresql://mia_research:pw@ep-test.neon.tech/neondb' };
      let connections = 0;
      const withStore: WithResearchStore = (_, work) => { connections++; return withResearchStore(fixture, work); };
      const deps = { env, withStore, now: () => NOW };
      const snapshot = await at(NOW);
      const tick = new Request('https://example.invalid/api/research-tick', { headers: { authorization: `Bearer ${env.CRON_SECRET}` } });
      expect((await handleResearchTick(tick, { ...deps, collect: async () => snapshot })).status).toBe(200);
      const req = new Request('https://example.invalid/api/research/latest');
      const denied = await handleResearchLatest(req, { ...deps, checkOwner: async () => 'unauthenticated' });
      expect(denied.status).toBe(401);
      expect(denied.headers.get('cache-control')).toMatch(/no-store/);
      expect(connections).toBe(1);
      const latest = await handleResearchLatest(req, { ...deps, checkOwner: async () => 'authenticated' });
      expect(latest.status).toBe(200);
      expect(latest.headers.get('cache-control')).toMatch(/no-store/);
      expect(await latest.json()).toMatchObject({ stale: false, snapshot: { ...snapshot, tradingAuthority: false } });
      expect(connections).toBe(2);
    });
  });
});
