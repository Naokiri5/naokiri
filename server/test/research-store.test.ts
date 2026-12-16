import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { withWalletDatabase } from '../src/security/walletDatabase.js';
import { PostgresResearchStore, RESEARCH_SCHEMA } from '../src/research/store.js';
import { collectResearchSnapshot, type ResearchSnapshot } from '../src/research/snapshot.js';

/** Real PostgreSQL only. Accepts just an ephemeral loopback database, never a remote DSN. */
const configured = process.env.MIA_TEST_POSTGRES_URL;
function testUrl() {
  const url = new URL(configured ?? '');
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || !url.port) throw new Error('Research store tests require a loopback database');
  return url.toString();
}
const at = (ms: number) => collectResearchSnapshot({ now: () => ms, fetchers: {
  fastPairs: async () => { throw new Error('x'); }, deepSnapshot: async () => { throw new Error('x'); } } });

describe.skipIf(!configured)('PostgreSQL research snapshot store', () => {
  let admin: pg.Client;
  const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
  beforeAll(async () => { admin = new pg.Client({ connectionString: testUrl() }); await admin.connect(); await admin.query(`DROP SCHEMA IF EXISTS ${RESEARCH_SCHEMA} CASCADE`); });
  afterAll(async () => { await admin?.query(`DROP SCHEMA IF EXISTS ${RESEARCH_SCHEMA} CASCADE`); await admin?.end(); });
  const run = <T>(work: (store: PostgresResearchStore) => Promise<T>) =>
    withWalletDatabase({ connectionString: testUrl(), applicationName: 'mia_research_test_' + randomUUID().slice(0, 6) },
      query => work(new PostgresResearchStore(query)));

  it('bootstraps idempotently and reads an empty store', async () => {
    await run(async store => { await store.bootstrap(); await store.bootstrap(); expect(await store.latest()).toBeNull(); });
  });

  it('appends, returns the newest snapshot and round-trips the payload', async () => {
    const older = await at(NOW - 60_000), newer: ResearchSnapshot = await at(NOW);
    await run(async store => {
      await store.append(older);
      const id = await store.append(newer);
      const latest = await store.latest();
      expect(latest?.id).toBe(id);
      expect(latest?.capturedAt.toISOString()).toBe(newer.capturedAt);
      expect(latest?.snapshot).toEqual(newer);
    });
    const rows = await admin.query(`SELECT schema_version, payload_sha256 FROM ${RESEARCH_SCHEMA}.snapshots`);
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0].payload_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('prunes only rows older than the window and always keeps the newest', async () => {
    await run(async store => {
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
});
