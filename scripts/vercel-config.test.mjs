// ADR-INFRA-001: the canonical Vercel project builds and serves the interface, with a preview-only wallet gateway
// and a fail-closed API gate for the rest of the runtime. Offline checks only; no network or deployment.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import handler, { RUNTIME_GATE_STATUS, runtimeGateBody } from '../web/api/runtime-gate.mjs';

const root = new URL('..', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
// The miaai project's Root Directory is `web`, so Vercel reads web/vercel.json and web/api only.
const config = JSON.parse(read('web/vercel.json'));

test('builds both workspaces from the monorepo root and serves the Vite output', () => {
  assert.equal(config.framework, null);
  assert.equal(config.installCommand, 'cd .. && npm ci');
  assert.equal(config.buildCommand, 'cd .. && npm run build');
  const rootScripts = JSON.parse(read('package.json')).scripts;
  assert.match(rootScripts.build, /-w web/);
  assert.match(rootScripts.build, /-w server/);
  assert.match(rootScripts.build, /npm run scan:secrets -- --artifacts$/);
  assert.equal(config.outputDirectory, 'dist');
});

test('no repository-root config that the web-rooted project would silently ignore', () => {
  assert.throws(() => read('vercel.json'), /ENOENT/);
  // A root-level BFF can look complete in a diff yet never deploy from the web-rooted project.
  assert.throws(() => readdirSync(new URL('api/', root)), /ENOENT/);
});

test('only the wallet gateway, the research and public market-data functions and the inert gate are deployable API functions', () => {
  const files = readdirSync(new URL('web/api/', root), { withFileTypes: true });
  assert.deepEqual(files.map(file => file.name).sort(), ['auth-gateway.ts', 'market-candles.ts', 'market-dex.ts', 'research-latest.ts', 'research-tick.ts', 'runtime-gate.mjs']);
  assert.ok(files.every(file => file.isFile()));
});

test('ignored builds use only the verified documentation-only preview helper', () => {
  assert.match(config.ignoreCommand, /git rev-parse --show-toplevel/);
  assert.match(config.ignoreCommand, /exec sh .*scripts\/vercel-ignore-build\.sh/);
  assert.match(config.ignoreCommand, /exit 1/);
});

test('only the eight exact identity routes, two research routes and two public market-data routes precede the API fallback', () => {
  const identity = config.rewrites.slice(0, 8);
  const research = config.rewrites.slice(8, 10);
  const market = config.rewrites.slice(10, 12);
  const [api, spa, ...rest] = config.rewrites.slice(12);
  assert.deepEqual(identity,
    ['/api/auth/state', '/api/auth/privy/config', '/api/auth/privy/login', '/api/auth/logout', '/api/auth/health',
      '/api/auth/sessions/revoke-others', '/api/auth/mfa/enroll', '/api/auth/mfa/verify']
      .map(source => ({ source, destination: '/api/auth-gateway' })));
  // The tick is reached directly (never through the runtime gate); the latest read keeps its dashboard URL.
  assert.deepEqual(research, [
    { source: '/api/research/latest', destination: '/api/research-latest' },
    { source: '/api/research-tick', destination: '/api/research-tick' },
  ]);
  // Read-only public market data (owner session enforced in the function); each keeps its dashboard URL.
  assert.deepEqual(market, [
    { source: '/api/market/candles', destination: '/api/market-candles' },
    { source: '/api/market/dex', destination: '/api/market-dex' },
  ]);
  assert.deepEqual(api, { source: '/api/:path*', destination: '/api/runtime-gate' });
  assert.equal(spa.destination, '/index.html');
  assert.equal(rest.length, 0);
  const spaPattern = new RegExp(`^${spa.source}$`);
  for (const path of ['/', '/autopilot', '/smart-portfolio', '/joe']) assert.ok(spaPattern.test(path), path);
  for (const path of ['/api/stream', '/api/auth/session', '/api/session/paper-spot/run', '/assets/old-hash.js']) assert.ok(!spaPattern.test(path), path);
  // `/api` alone is safe only because the API rewrite is first and `:path*` accepts zero segments (queries are ignored).
  const apiPattern = /^\/api(?:\/.*)?$/;
  for (const path of ['/api', '/api/', '/api/a/b']) assert.ok(apiPattern.test(path), path);
  assert.equal(config.rewrites.indexOf(api), 12);
  // Every other API path, including look-alikes, still lands on the runtime gate.
  const exact = new Set(config.rewrites.slice(0, 12).map(({ source }) => source));
  for (const path of ['/api/research', '/api/research/other', '/api/research-tick/x', '/api/stream']) assert.ok(!exact.has(path), path);
  const apiHeaders = config.headers.find((entry) => entry.source === '/api/(.*)').headers;
  assert.ok(apiHeaders.some(({ key, value }) => key === 'Cache-Control' && /no-store/.test(value)));
});

test('grants no runtime authority: one research schedule, no functions into server/, env or secrets', () => {
  for (const key of ['crons', 'functions', 'env', 'build', 'routes', 'redirects']) assert.ok(!(key in config), key);
  assert.deepEqual(config.schedules, {
    'brainos-research': { schedule: '*/15 * * * *', path: '/api/research-tick', requestMethod: 'GET' },
  });
  assert.doesNotMatch(read('web/vercel.json'), /server\/src|server\/dist/);
  const gate = read('web/api/runtime-gate.mjs');
  // Self-contained: importing the server would trip its serverless refusal guard; reading env beyond the commit SHA is forbidden.
  assert.doesNotMatch(gate, /^\s*import\s|\brequire\(|\bimport\(/m);
  assert.deepEqual([...gate.matchAll(/env\.([A-Z0-9_]+)/g)].map((m) => m[1]).filter((n) => n !== 'VERCEL_GIT_COMMIT_SHA'), []);
  assert.doesNotMatch(read('web/vercel.json') + gate, /MIA_PRIVY|MIA_BACKUP_KEY|MIA_EVIDENCE_KEY|[A-Z_]*(?:SECRET|TOKEN|PRIVATE_KEY)[A-Z_]*/);
});

function invoke(method, url = '/api/anything') {
  const headers = {};
  const res = {
    statusCode: 0, body: '',
    setHeader(name, value) { headers[name.toLowerCase()] = value; },
    end(chunk) { this.body = chunk; },
  };
  handler({ method, url, headers: { cookie: 'mia_session=private' } }, res);
  return { status: res.statusCode, headers, body: JSON.parse(res.body), raw: res.body };
}

test('the gate answers every method with an uncacheable 503 that echoes nothing', () => {
  for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
    const out = invoke(method);
    assert.equal(out.status, RUNTIME_GATE_STATUS);
    assert.equal(out.status, 503);
    assert.match(out.headers['cache-control'], /no-store/);
    assert.match(out.headers['content-type'], /application\/json/);
    assert.equal(out.body.ok, false);
    assert.equal(out.body.status, 'runtime_not_certified');
    assert.equal(out.body.executionMode, 'PAPER');
    assert.equal(out.body.live, 'LOCKED');
    assert.equal(out.body.gateState, 'INERT_503');
    assert.equal(out.body.liveLocked, true);
    assert.match(out.body.error, /not available/);
    assert.doesNotMatch(out.raw, /private|cookie/i);
  }
});

test('proposed TITAN BFF command and projection paths remain inert, including direct mutations', () => {
  for (const [method, path] of [
    ['POST', '/api/v1/command/dispatch'],
    ['GET', '/api/v1/command/status/synthetic-command'],
    ['GET', '/api/v1/command/overview'],
    ['GET', '/api/v1/command/execution'],
    ['GET', '/api/v1/command/reflex'],
    ['POST', '/api/session/paper-spot/run'],
    ['POST', '/api/session/paper-spot/close'],
  ]) {
    const out = invoke(method, path);
    assert.equal(out.status, 503, path);
    assert.equal(out.body.gateState, 'INERT_503', path);
    assert.equal(out.body.liveLocked, true, path);
    assert.match(out.headers['cache-control'], /no-store/, path);
    assert.doesNotMatch(out.raw, /synthetic-command|mia_session/);
  }
});

test('commit identity is reported only when it is a well-formed SHA', () => {
  assert.equal(runtimeGateBody({ VERCEL_GIT_COMMIT_SHA: 'a'.repeat(40) }).commit, 'a'.repeat(40));
  assert.equal(runtimeGateBody({ VERCEL_GIT_COMMIT_SHA: '<script>' }).commit, null);
  assert.equal(runtimeGateBody({}).commit, null);
});

test('the static app carries a CSP and an uncached shell document', () => {
  const all = config.headers.find((entry) => entry.source === '/(.*)').headers;
  const csp = all.find(({ key }) => key === 'Content-Security-Policy').value;
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  const shell = config.headers.find((entry) => entry.source === '/index.html').headers;
  assert.deepEqual(shell, [{ key: 'Cache-Control', value: 'no-cache' }]);
});

test('research functions are thin, gated wrappers with no trading imports', () => {
  for (const [file, handler] of [['research-tick.ts', 'handleResearchTick'], ['research-latest.ts', 'handleResearchLatest']]) {
    const source = read(`web/api/${file}`);
    assert.match(source, new RegExp(`import \\{ ${handler} \\} from '../../server/src/research/handlers.js'`));
    assert.doesNotMatch(source, /\/exec\/|\/risk\/|\/portfolio\/|\/decision\/|config\.js/);
  }
});

test('public market data functions are thin, gated wrappers with no trading imports', () => {
  for (const [file, handler] of [['market-candles.ts', 'handleMarketCandles'], ['market-dex.ts', 'handleMarketDex']]) {
    const source = read(`web/api/${file}`);
    assert.match(source, new RegExp(`import \\{ ${handler} \\} from '../../server/src/research/marketData.js'`));
    assert.doesNotMatch(source, /\/exec\/|\/risk\/|\/portfolio\/|\/decision\/|config\.js/);
  }
  assert.doesNotMatch(read('server/src/research/marketData.ts'), /\/exec\/|\/risk\/|\/portfolio\/|\/decision\/|config\.js|\/db\//);
});
