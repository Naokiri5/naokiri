import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const scanner = fileURLToPath(new URL('./secret-scan.mjs', import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mia-artifact-scan-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'web/dist/assets'), { recursive: true });
  mkdirSync(join(cwd, 'server/dist'), { recursive: true });
  writeFileSync(join(cwd, 'web/dist/index.html'), '<!doctype html><title>MIA</title>');
  writeFileSync(join(cwd, 'server/dist/index.js'), 'export const ready = true;');
  return cwd;
}

const scan = (cwd) => spawnSync(process.execPath, [scanner, '--artifacts'], { cwd, encoding: 'utf8' });

test('accepts clean generated output from both workspaces', (t) => {
  const cwd = fixture(t);
  writeFileSync(join(cwd, 'web/dist/assets/icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
  const result = scan(cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /3 build artifacts/);
});

test('blocks injected credential fixtures in compiled bundles and source maps without echoing them', (t) => {
  const cwd = fixture(t);
  const token = 'ghp_' + 'x'.repeat(36);
  const projectKey = 'sk-' + 'proj-' + 'a_b-'.repeat(12);
  writeFileSync(join(cwd, 'web/dist/assets/review.js'), JSON.stringify(projectKey));
  const database = 'postgresql://' + 'fixture:sample-password@example.invalid/mia';
  writeFileSync(join(cwd, 'web/dist/assets/index.js'), `const fixture = ${JSON.stringify(token)};`);
  writeFileSync(join(cwd, 'server/dist/index.js.map'), JSON.stringify({ sourcesContent: [database] }));
  const result = scan(cwd);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /index\.js:1 {2}GitHub token/);
  assert.match(result.stderr, /index\.js\.map:1 {2}Database URL with password/);
  assert.ok(!result.stderr.includes(token));
  assert.ok(!result.stderr.includes(database));
  assert.match(result.stderr, /review\.js:1 {2}OpenAI-style key/);
  assert.ok(!result.stderr.includes(projectKey));
});

test('blocks copied environment files and scans extensionless output', (t) => {
  const cwd = fixture(t);
  writeFileSync(join(cwd, 'web/dist/.env'), 'UNREVIEWED_SETTING=fixture');
  const token = 'ghp_' + 'y'.repeat(36);
  writeFileSync(join(cwd, 'web/dist/config'), token);
  const result = scan(cwd);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\.env {2}Sensitive artifact filename/);
  assert.match(result.stderr, /config:1 {2}GitHub token/);
  assert.ok(!result.stderr.includes(token));
});

test('fails closed when a required output directory has no artifacts', (t) => {
  const cwd = fixture(t);
  rmSync(join(cwd, 'server/dist/index.js'));
  const result = scan(cwd);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No artifacts to scan in server\/dist/);
});
