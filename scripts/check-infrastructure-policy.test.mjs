import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectInfrastructureFile as inspect } from './check-infrastructure-policy.mjs';

test('blocks original manual deployment workflow and its credentials', () => {
  const found = inspect('.github/workflows/ci.yml', 'deploy_railway: true\n  run: npm install -g @railway/cli\n  run: railway up --ci\n  env: RAILWAY_TOKEN');
  assert.deepEqual(found.map(x => x.line), [1, 2, 3, 4]);
});
test('blocks retired configuration, service hosts, actions and runtime variables', () => {
  for (const [path, value] of [
    ['railway.json', '{}'], ['ops/.railway/settings', ''],
    ['server/src/api.ts', 'https://mia.up.railway.app'], ['server/src/api.ts', 'db.railway.internal'],
    ['.env.example', 'RAILWAY_PROJECT_ID='], ['package.json', '{"deploy":"railway up"}'],
    ['.github/workflows/release.yml', 'uses: railwayapp/railway-action@main'],
    ['docs/operations/deploy.md', 'Run railway up'],
  ]) assert.ok(inspect(path, value).length, path);
});
test('permits Vercel configuration, local storage, historic migration evidence and policy fixtures', () => {
  for (const [path, value] of [
    ['vercel.json', '{"framework":"vite"}'], ['server/src/db.ts', 'MIA_DATA_DIR=/data'],
    ['docs/engineering/OLD.md', 'RAILWAY_TOKEN was previously required; railway up'],
    ['docs/DEPLOYMENT_GUIDE.md', 'Railway is retired. Preserve backups.'],
    ['scripts/check-infrastructure-policy.mjs', 'RAILWAY_TOKEN'], ['scripts/check-infrastructure-policy.test.mjs', 'railway up'],
  ]) assert.deepEqual(inspect(path, value), [], path);
});
test('reports locations, not the line containing possible secrets', () => {
  assert.deepEqual(inspect('.env.example', 'RAILWAY_TOKEN=secret'), [
    { path: '.env.example', line: 1, rule: 'deployment environment variable' },
  ]);
});
