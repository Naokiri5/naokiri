import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handleResearchLatest, handleResearchTick, type WithResearchStore } from '../src/research/handlers.js';
import { collectResearchSnapshot } from '../src/research/snapshot.js';
import { researchDatabase } from '../src/research/store.js';

// Synthetic test-only value (no real credential); built at runtime so it is plainly not a key literal.
const SECRET = 'x'.repeat(24);
const DB = 'postgresql://mia_research:pw@ep-test-123.us-east-2.aws.neon.tech/neondb?sslmode=disable';
const env = { VERCEL_ENV: 'production', CRON_SECRET: SECRET, MIA_RESEARCH_DATABASE_URL: DB };
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
const tick = (headers: Record<string, string> = { authorization: `Bearer ${SECRET}` }, method = 'GET') =>
  new Request('https://www.miaai.trade/api/research-tick', { method, headers });

const unavailable = () => collectResearchSnapshot({ now: () => NOW, fetchers: {
  fastPairs: async () => { throw new Error('x'); }, deepSnapshot: async () => { throw new Error('x'); } } });

function fakeStore() {
  const calls: string[] = [];
  const withStore = (async (_db, work) => work({
    bootstrap: async () => { calls.push('bootstrap'); }, append: async () => { calls.push('append'); return '1'; },
    prune: async () => { calls.push('prune'); return 3; }, latest: async () => null,
  } as never)) as WithResearchStore;
  return { calls, withStore };
}

afterEach(() => vi.restoreAllMocks());

describe('research-tick gating', () => {
  async function expectNoWork(request: Request, overrides: Record<string, string | undefined>, status: number) {
    const collect = vi.fn(unavailable);
    const store = fakeStore();
    const res = await handleResearchTick(request, { env: { ...env, ...overrides }, collect, withStore: store.withStore, now: () => NOW });
    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    expect(collect).not.toHaveBeenCalled();
    expect(store.calls).toEqual([]);
    return res;
  }

  it('does nothing outside production', async () => {
    for (const VERCEL_ENV of [undefined, 'preview', 'development']) await expectNoWork(tick(), { VERCEL_ENV }, 503);
  });
  it('does nothing without a long enough secret', async () => {
    await expectNoWork(tick(), { CRON_SECRET: undefined }, 503);
    await expectNoWork(tick({ authorization: 'Bearer short' }), { CRON_SECRET: 'short' }, 503);
  });
  it('rejects a missing, wrong or malformed bearer token', async () => {
    for (const headers of <Record<string, string>[]>[{}, { authorization: 'Bearer wrong-secret-0123456789' }, { authorization: SECRET }, { authorization: `bearer ${SECRET}` }])
      expect(await (await expectNoWork(tick(headers), {}, 401)).json()).toEqual({ error: 'unauthorized' });
  });
  it('does nothing without a valid Neon database URL', async () => {
    for (const MIA_RESEARCH_DATABASE_URL of [undefined, '', 'postgresql://u:p@db.example.com/x', 'mysql://u:p@h.neon.tech/x', 'nonsense'])
      await expectNoWork(tick(), { MIA_RESEARCH_DATABASE_URL }, 503);
  });
  it('refuses other methods', async () => {
    await expectNoWork(tick({ authorization: `Bearer ${SECRET}` }, 'POST'), {}, 405);
  });

  it('collects, appends and prunes, returning only a minimal status', async () => {
    const store = fakeStore();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const res = await handleResearchTick(tick(), { env, now: () => NOW, collect: unavailable, withStore: store.withStore });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', capturedAt: new Date(NOW).toISOString(), pruned: 3, fast: 'UNAVAILABLE', deep: 'UNAVAILABLE' });
    expect(store.calls).toEqual(['bootstrap', 'append', 'prune']);
  });

  it('reports a store failure with a fixed body and no driver text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const withStore = (async () => { throw new Error('password authentication failed for user owner'); }) as WithResearchStore;
    const res = await handleResearchTick(tick(), { env, now: () => NOW, collect: unavailable, withStore });
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('{"error":"research_failed"}');
  });
});

describe('research database URL', () => {
  it('forces verified TLS and the application name', () => {
    const database = researchDatabase(DB)!;
    expect(new URL(database.connectionString).searchParams.get('sslmode')).toBe('verify-full');
    expect(database.connectionString).not.toMatch(/disable/);
    expect(database.applicationName).toBe('mia_research_snapshots');
  });
  it('accepts only the dedicated research role, never the owner or another store role', () => {
    for (const user of ['neondb_owner', 'owner', 'mia_wallet', 'MIA_RESEARCH', ''])
      expect(researchDatabase(DB.replace('mia_research:', `${user}:`))).toBeNull();
  });
});

describe('research-latest', () => {
  const req = () => new Request('https://www.miaai.trade/api/research/latest');
  it('returns 401 without an owner session and never touches the store', async () => {
    const withStore = vi.fn();
    const res = await handleResearchLatest(req(), { env, checkOwner: async () => 'unauthenticated', withStore: withStore as never });
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    expect(withStore).not.toHaveBeenCalled();
  });
  it('refuses outside production before any owner check or store access', async () => {
    const checkOwner = vi.fn(async () => 'authenticated' as const); const withStore = vi.fn();
    for (const VERCEL_ENV of [undefined, 'preview', 'development']) {
      const res = await handleResearchLatest(req(), { env: { ...env, VERCEL_ENV }, checkOwner, withStore: withStore as never });
      expect(res.status).toBe(503);
    }
    expect(checkOwner).not.toHaveBeenCalled(); expect(withStore).not.toHaveBeenCalled();
  });
  it('fails closed when the owner check is unavailable or limited', async () => {
    expect((await handleResearchLatest(req(), { env, checkOwner: async () => 'unavailable' })).status).toBe(503);
    expect((await handleResearchLatest(req(), { env, checkOwner: async () => 'rate_limited' })).status).toBe(429);
  });
  it('without any owner configuration the real check is unavailable (503)', async () => {
    expect((await handleResearchLatest(req(), { env })).status).toBe(503);
  });
  it('returns the latest snapshot with age and stale flag to the owner', async () => {
    const snapshot = await unavailable();
    const mk = (capturedAt: Date) => (async (_db, work) => work({ latest: async () => ({ id: '7', capturedAt, snapshot }) } as never)) as WithResearchStore;
    const fresh = await handleResearchLatest(req(), { env, now: () => NOW + 60_000, checkOwner: async () => 'authenticated', withStore: mk(new Date(NOW)) });
    expect(await fresh.json()).toMatchObject({ id: '7', ageMs: 60_000, stale: false, snapshot: { tradingAuthority: false } });
    const stale = await handleResearchLatest(req(), { env, now: () => NOW + 46 * 60_000, checkOwner: async () => 'authenticated', withStore: mk(new Date(NOW)) });
    expect(await stale.json()).toMatchObject({ stale: true });
  });
  it('reports an empty store and a store failure distinctly', async () => {
    const empty = (async (_db, work) => work({ latest: async () => null } as never)) as WithResearchStore;
    expect(await (await handleResearchLatest(req(), { env, checkOwner: async () => 'authenticated', withStore: empty })).json())
      .toEqual({ schemaVersion: 'mia.research-latest.v1', snapshot: null });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = (async () => { throw new Error('boom'); }) as WithResearchStore;
    expect((await handleResearchLatest(req(), { env, checkOwner: async () => 'authenticated', withStore: broken })).status).toBe(503);
  });
});

describe('serverless import safety', () => {
  it('loads both Vercel functions without the persistent engine config that refuses serverless runtimes', () => {
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const script = "Promise.all([import('./web/api/research-tick.ts'), import('./web/api/research-latest.ts')]).then(m => console.log(m.map(x => typeof x.default.fetch).join()))";
    const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: root, encoding: 'utf8', env: { ...process.env, VERCEL: '1', VERCEL_REGION: 'iad1', MIA_DATA_DIR: '' } });
    expect(out.trim()).toBe('function,function');
  });
});
