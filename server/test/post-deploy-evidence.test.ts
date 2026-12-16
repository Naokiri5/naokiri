import { describe, expect, it, vi } from 'vitest';
import { verifyInertPostDeploy, verifyPostDeploy, type PostDeployConfig } from '../src/qa/postDeployEvidence.js';
import { authorizeWatchdogRequest, signWatchdogHealth, WATCHDOG_NONCE_HEADER, WATCHDOG_PATH,
  WATCHDOG_SCHEMA, type WatchdogHealth } from '../src/ops/watchdogProtocol.js';

const now = 1_800_000_000_000;
const config: PostDeployConfig = {
  origin: 'https://mia.example', expectedVersion: '4.1.0', expectedSchema: 18, watchdogKey: 'ab'.repeat(32),
};
const ready = {
  ready: true, at: now - 100, schema: config.expectedSchema, role: 'LEADER',
  checks: ['database', 'paper recovery', 'engine', 'monitor', 'runtime integrity', 'tickers', 'scanner']
    .map(name => ({ name, status: 'pass', detail: 'test observation' })),
};
const health = { ok: true, version: config.expectedVersion, schema: config.expectedSchema, setup: true, offline: false };
const ownerRoutes = ['/api/session/paper-spot', '/api/session/paper-soak', '/api/trading/parity', '/api/qa'];
type Patch = (path: string, headers: Headers, result: Response) => Response | Promise<Response>;

function mockedFetch(patch?: Patch) {
  const seen: Array<{ path: string; machine: boolean }> = [];
  const nonceSet = new Set<string>();
  const fetcher: typeof fetch = async (input, init) => {
    const target = new URL(input.toString());
    expect(target.origin).toBe(config.origin);
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('error');
    expect(init?.cache).toBe('no-store');
    expect(init?.signal).toBeDefined();
    const headers = new Headers(init?.headers);
    expect(headers.has('cookie')).toBe(false);
    const nonce = headers.get(WATCHDOG_NONCE_HEADER);
    const machine = !!nonce;
    seen.push({ path: target.pathname, machine });
    let result: Response;
    if (machine) {
      expect(await authorizeWatchdogRequest(config.watchdogKey, nonce, headers.get('authorization'))).toBe(true);
      expect(headers.get('authorization')).not.toContain(config.watchdogKey);
      nonceSet.add(nonce!);
    }
    if (target.pathname === '/api/health') result = Response.json(health);
    else if (target.pathname === '/api/ready') result = Response.json(ready);
    else if (ownerRoutes.includes(target.pathname)) result = Response.json({ error: 'authentication required' }, { status: 401 });
    else if (target.pathname === WATCHDOG_PATH) {
      if (!nonce) result = Response.json({ error: 'watchdog authentication required' }, { status: 401 });
      else {
        const h: WatchdogHealth = { schema: WATCHDOG_SCHEMA, nonce, generatedAt: now - 100, role: 'LEADER',
          ready: true, paperControl: true, protectionAt: now - 200, integrityAt: now - 300 };
        result = Response.json(await signWatchdogHealth(config.watchdogKey, h));
      }
    } else throw new Error('unexpected endpoint');
    return patch ? patch(target.pathname, headers, result) : result;
  };
  return { fetcher, seen, nonceSet };
}
const run = (fetcher: typeof fetch, cfg = config) => verifyPostDeploy(cfg, fetcher, () => now);

describe('non-authorizing post-deploy diagnostic', () => {
  it('uses canonical GET paths, checks owner and machine separation, samples signed readiness but never qualifies a deployment', async () => {
    const { fetcher, seen, nonceSet } = mockedFetch();
    const result = await run(fetcher);
    expect(result).toMatchObject({ status: 'BLOCKED', sampledChecksPassed: true, deploymentQualified: false,
      liveLockVerified: false, tradingAuthority: false, blockers: expect.arrayContaining([
        'EXACT_DEPLOYMENT_REVISION_UNVERIFIED', 'INDEPENDENT_SENTINEL_DEPLOYMENT_UNVERIFIED',
        'HOSTED_PG_TRANSACTIONAL_RUNTIME_UNVERIFIED', 'PROSPECTIVE_SOAK_UNVERIFIED', 'REMOTE_LIVE_LOCK_UNVERIFIED',
      ]) });
    expect(result.checks).toHaveLength(7);
    expect(result.checks.every(c => c.passed)).toBe(true);
    for (const path of [...ownerRoutes, WATCHDOG_PATH]) {
      expect(seen).toContainEqual({ path, machine: true });
      expect(seen).toContainEqual({ path, machine: false });
    }
    expect(nonceSet.size).toBe(2);
    expect(seen).toHaveLength(12);
    expect(JSON.stringify(result)).not.toContain(config.watchdogKey);
    for (const nonce of nonceSet) expect(JSON.stringify(result)).not.toContain(nonce);
  });

  it('rejects invalid HTTPS origin, secret or expected version/schema before sending any request', async () => {
    const fetcher = vi.fn<typeof fetch>();
    for (const bad of [
      { origin: 'http://mia.example' }, { origin: 'https://admin:secret@mia.example' },
      { origin: 'https://mia.example/path' }, { origin: 'https://mia.example?secret=yes' },
      { origin: 'https://mia.example/#secret' }, { watchdogKey: 'not-a-watchdog-key' },
      { expectedVersion: 'head' }, { expectedSchema: 0 }, { expectedSchema: Number.MAX_SAFE_INTEGER + 1 },
    ]) expect(await run(fetcher, { ...config, ...bad })).toMatchObject({
      status: 'FAILED', sampledChecksPassed: false, deploymentQualified: false,
      checks: [{ id: 'CONFIG', passed: false }],
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects stale/contradictory/nonleader/incomplete readiness, HTML and mismatched version or schema', async () => {
    const readinessCases = [
      { ...ready, at: now - 30_001 }, { ...ready, at: now + 1 }, { ...ready, role: 'STANDBY' },
      { ...ready, checks: [] }, { ...ready, schema: 17 }, { ...ready, checks: [...ready.checks, ready.checks[0]] },
      { ...ready, checks: [...ready.checks, { name: 'protection', status: 'fail', detail: 'bad' }] },
    ];
    for (const invalid of readinessCases) {
      const { fetcher } = mockedFetch((path, _h, result) => path === '/api/ready' ? Response.json(invalid) : result);
      expect((await run(fetcher)).checks).toContainEqual({ id: 'API_READINESS', passed: false });
    }
    for (const invalid of [
      Response.json({ ...health, version: '2.0.0' }), Response.json({ ...health, schema: 17 }),
      Response.json({ ...health, offline: true }), Response.json({ ...health, setup: false }),
      new Response('<html>Static build success</html>', { headers: { 'content-type': 'text/html' } }),
      new Response(JSON.stringify(health), { headers: { 'content-type': 'application/json-invalid' } }),
      new Response(null, { status: 302 }),
      Response.json({ ...health, extra: 'x'.repeat(5000) }),
    ]) {
      const { fetcher } = mockedFetch((path, _h, result) => path === '/api/health' ? invalid : result);
      const output = await run(fetcher);
      expect(output.checks).toContainEqual({ id: 'API_HEALTH', passed: false });
      expect(output.status).toBe('FAILED');
    }
  });

  it('rejects an owner route that accepts the signed watchdog credential or returns an unrelated 401', async () => {
    const machine = mockedFetch((path, headers, result) => path === '/api/qa' && headers.has(WATCHDOG_NONCE_HEADER)
      ? Response.json({ ok: true }) : result);
    expect((await run(machine.fetcher)).checks).toContainEqual({ id: 'WATCHDOG_CREDENTIAL_ISOLATION', passed: false });
    const anon = mockedFetch((path, headers, result) => path === '/api/session/paper-spot' && !headers.has(WATCHDOG_NONCE_HEADER)
      ? Response.json({ error: 'proxy auth' }, { status: 401 }) : result);
    expect((await run(anon.fetcher)).checks).toContainEqual({ id: 'OWNER_AUTH_GUARD', passed: false });
  });

  it('fails when watchdog auth is absent or signed observation is fresh but protection/integrity SLA is violated', async () => {
    const { fetcher } = mockedFetch(async (path, headers, result) => {
      if (path !== WATCHDOG_PATH) return result;
      const nonce = headers.get(WATCHDOG_NONCE_HEADER);
      if (!nonce) return Response.json({ ok: true });
      return Response.json(await signWatchdogHealth(config.watchdogKey, {
        schema: WATCHDOG_SCHEMA, nonce, generatedAt: now - 100, role: 'LEADER', ready: true,
        paperControl: true, protectionAt: now - 15_001, integrityAt: now - 120_001,
      }));
    });
    expect(await run(fetcher)).toMatchObject({ status: 'FAILED', sampledChecksPassed: false,
      checks: expect.arrayContaining([{ id: 'WATCHDOG_AUTH_GUARD', passed: false }, { id: 'SIGNED_WATCHDOG_SAMPLE', passed: false }]) });
  });

  it('fails closed on forged signed data or transport failure without echoing exception text', async () => {
    const bad = mockedFetch((path, headers, result) => path === WATCHDOG_PATH && headers.has(WATCHDOG_NONCE_HEADER)
      ? Response.json({ ready: true }) : result);
    expect((await run(bad.fetcher)).checks).toContainEqual({ id: 'SIGNED_WATCHDOG_SAMPLE', passed: false });
    const transport: typeof fetch = async () => { throw new Error('sensitive remote string'); };
    const failure = await run(transport);
    expect(failure).toMatchObject({ status: 'FAILED', sampledChecksPassed: false, deploymentQualified: false });
    expect(JSON.stringify(failure)).not.toContain('sensitive remote string');
  });
});

describe('post-deploy diagnostic against canonical Fastify routes', () => {
  it('observes real protected route denials and signed unhealthy state without mutating an offline fixture', async () => {
    const { freshDb } = await import('./helpers.js');
    const { config: runtime } = await import('../src/config.js');
    const { all, closeDb } = await import('../src/db/db.js');
    const { buildApp } = await import('../src/index.js');
    const wasOffline = runtime.offline;
    runtime.offline = true;
    freshDb();
    vi.stubEnv('MIA_WATCHDOG_KEY', config.watchdogKey);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const app = await buildApp();
    try {
      const before = [all('SELECT * FROM orders'), all('SELECT * FROM ledger_entries'), all('SELECT * FROM audit_log')];
      const inject: typeof fetch = async (input, init) => {
        const url = new URL(input.toString());
        const res = await app.inject({ method: 'GET', url: url.pathname,
          headers: Object.fromEntries(new Headers(init?.headers).entries()) });
        return new Response(res.body, { status: res.statusCode,
          headers: { 'content-type': String(res.headers['content-type'] ?? '') } });
      };
      const result = await run(inject);
      expect(result).toMatchObject({ status: 'FAILED', sampledChecksPassed: false, deploymentQualified: false,
        checks: expect.arrayContaining([
          { id: 'OWNER_AUTH_GUARD', passed: true }, { id: 'WATCHDOG_CREDENTIAL_ISOLATION', passed: true },
          { id: 'WATCHDOG_AUTH_GUARD', passed: true }, { id: 'SIGNED_WATCHDOG_SAMPLE', passed: false },
        ]) });
      expect([all('SELECT * FROM orders'), all('SELECT * FROM ledger_entries'), all('SELECT * FROM audit_log')]).toEqual(before);
    } finally {
      await app.close();
      closeDb();
      runtime.offline = wasOffline;
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });
});

describe('credential-free inert preview observation', () => {
  const sha = 'e'.repeat(40);
  const inert = { ok: false, status: 'runtime_not_certified', error: 'not available',
    message: 'No action performed', executionMode: 'PAPER', live: 'LOCKED',
    gateState: 'INERT_503', liveLocked: true, commit: sha };
  const paths = ['/api', '/api/health', '/api/ready', '/api/stream', ...ownerRoutes, WATCHDOG_PATH];
  function sample(patch?: (path: string) => Response | undefined) {
    const seen: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(input.toString());
      expect(url.origin).toBe(config.origin);
      expect(init).toMatchObject({ method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error' });
      const headers = new Headers(init?.headers);
      expect([...headers.keys()]).toEqual(['accept']);
      seen.push(url.pathname);
      return patch?.(url.pathname) ?? Response.json(inert, { status: 503, headers: { 'cache-control': 'no-store, max-age=0' } });
    };
    return { fetcher, seen };
  }

  it('observes exact declared SHA and nine uncacheable 503 responses without authenticating or certifying runtime', async () => {
    const { fetcher, seen } = sample();
    const result = await verifyInertPostDeploy(config.origin, sha, fetcher);
    expect(seen.sort()).toEqual(paths.sort());
    expect(result).toMatchObject({ status: 'BLOCKED', sampledChecksPassed: true, declaredCommit: sha,
      unsignedGateObserved: true, signedWatchdogVerified: false, deploymentQualified: false,
      liveLockVerified: false, tradingAuthority: false,
      blockers: expect.arrayContaining(['SIGNED_WATCHDOG_UNAVAILABLE_WHILE_INERT', 'EXACT_DEPLOYMENT_REVISION_UNVERIFIED']) });
  });

  it('rejects a missing/mismatched SHA, stale/cached, contradictory, successful, or non-JSON response', async () => {
    const response = (body: unknown, cc = 'no-store', status = 503) => Response.json(body, {
      status, headers: { 'cache-control': cc },
    });
    for (const wrong of [
      response({ ...inert, commit: null }), response({ ...inert, commit: 'f'.repeat(40) }),
      response({ ...inert, liveLocked: false }), response({ ...inert, executionMode: 'LIVE' }),
      response(inert, 'public, max-age=3600'), response(inert, 'no-store', 200),
      new Response('<html>Sign in</html>', { status: 503, headers: { 'content-type': 'text/html' } }),
    ]) {
      const { fetcher } = sample(path => path === WATCHDOG_PATH ? wrong : undefined);
      expect(await verifyInertPostDeploy(config.origin, sha, fetcher)).toMatchObject({
        status: 'FAILED', sampledChecksPassed: false, declaredCommit: null, unsignedGateObserved: false,
        signedWatchdogVerified: false, tradingAuthority: false,
      });
    }
  });

  it('rejects malformed configuration before sending requests', async () => {
    const fetcher = vi.fn<typeof fetch>();
    for (const [origin, commit] of [['http://mia.example', sha], ['https://mia.example/private', sha],
      ['https://a:b@mia.example', sha], [config.origin, 'main']]) {
      expect(await verifyInertPostDeploy(origin, commit, fetcher)).toMatchObject({ status: 'FAILED', samples: [] });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
});
