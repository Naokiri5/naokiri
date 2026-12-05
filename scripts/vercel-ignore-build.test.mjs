import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, renameSync, copyFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const command = JSON.parse(readFileSync(new URL('../web/vercel.json', import.meta.url), 'utf8')).ignoreCommand;
const script = fileURLToPath(new URL('./vercel-ignore-build.sh', import.meta.url));
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mia-ignore-build-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'fixture@example.invalid');
  function write(path, value) { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), value); }
  function commit(message) { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); }
  write('README.md', 'before'); write('server/src/index.ts', 'runtime'); write('web/src/index.ts', 'runtime');
  mkdirSync(join(cwd, 'scripts')); copyFileSync(script, join(cwd, 'scripts/vercel-ignore-build.sh'));
  const base = commit('base');
  function check(previous, overrides = {}, dir = cwd, useCommand = false) {
    const sha = git('rev-parse', 'HEAD');
    const env = { ...process.env, VERCEL_ENV: 'preview', VERCEL_GIT_PREVIOUS_SHA: previous,
      VERCEL_GIT_COMMIT_SHA: sha, FORCE_VERCEL_BUILD: '0', VERCEL_GIT_COMMIT_MESSAGE: '', ...overrides };
    const result = spawnSync('sh', useCommand ? ['-c', command] : [script], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(result.error, undefined);
    assert.ok([0, 1].includes(result.status), result.stderr);
    return result.status;
  }
  return { cwd, git, write, commit, check, base };
}
test('only a verified documentation-only preview diff can skip', t => {
  const f = fixture(t);
  f.write('docs/guide.md', 'new'); f.commit('docs');
  assert.equal(f.check(f.base), 0);
  for (const env of ['production', 'development', '', 'unknown']) assert.equal(f.check(f.base, { VERCEL_ENV: env }), 1);
  assert.equal(f.check(f.base, { FORCE_VERCEL_BUILD: '1' }), 1);
  assert.equal(f.check(f.base, { VERCEL_GIT_COMMIT_MESSAGE: 'note [force-build]' }), 1);
  assert.equal(f.check(''), 1);
  assert.equal(f.check('0'.repeat(40)), 1);
  assert.equal(f.check(f.base, { VERCEL_GIT_COMMIT_SHA: f.base }), 1);
  assert.equal(f.check(f.git('rev-parse', 'HEAD')), 1);
});
test('multi-commit, runtime, arbitrary config and newline filenames trigger builds', t => {
  const f = fixture(t);
  f.write('server/src/index.ts', 'changed'); const app = f.commit('runtime');
  f.write('README.md', 'after'); const doc = f.commit('docs');
  assert.equal(f.check(f.base), 1);
  assert.equal(f.check(app), 0);
  f.write('unlisted.config', 'value'); const config = f.commit('config');
  assert.equal(f.check(doc), 1);
  f.write('unusual\nREADME.md', 'value'); f.commit('newline path');
  assert.equal(f.check(config), 1);
});
test('shallow, divergent and runtime-to-doc rename histories never skip', t => {
  const f = fixture(t);
  f.write('docs/a.md', 'a'); const branch = f.commit('branch a');
  f.git('checkout', '-q', '--detach', f.base);
  f.write('README.md', 'other'); f.commit('branch b');
  assert.equal(f.check(branch), 1);
  const before = f.git('rev-parse', 'HEAD');
  renameSync(join(f.cwd, 'server/src/index.ts'), join(f.cwd, 'moved.md'));
  f.commit('rename'); assert.equal(f.check(before), 1);
  const shallow = mkdtempSync(join(tmpdir(), 'mia-ignore-shallow-'));
  t.after(() => rmSync(shallow, { recursive: true, force: true }));
  execFileSync('git', ['clone', '-q', '--depth=1', 'file://' + f.cwd, shallow]);
  assert.equal(f.check(before, {}, shallow), 1);
});

test('the exact Vercel ignoreCommand resolves the checkout independently of package cwd', t => {
  const f = fixture(t);
  f.write('docs/nested/guide.md', 'docs'); const docs = f.commit('docs');
  for (const dir of [f.cwd, join(f.cwd, 'web'), join(f.cwd, 'server')]) {
    assert.equal(f.check(f.base, {}, dir, true), 0);
    assert.equal(f.check('', {}, dir, true), 1);
    assert.equal(f.check(docs, {}, dir, true), 1); // force a manual redeploy
  }
  f.write('server/src/index.ts', 'new runtime'); const changed = f.commit('runtime');
  assert.equal(f.check(docs, {}, join(f.cwd, 'web'), true), 1);
  f.write('docs/guide.md', 'docs'); f.commit('docs again');
  rmSync(join(f.cwd, 'scripts/vercel-ignore-build.sh'));
  assert.equal(f.check(changed, {}, join(f.cwd, 'web'), true), 1);
  const notRepo = mkdtempSync(join(tmpdir(), 'mia-ignore-no-git-'));
  t.after(() => rmSync(notRepo, { recursive: true, force: true }));
  assert.equal(f.check(changed, {}, notRepo, true), 1);
});

test('only the canonical miaai project builds; duplicate projects skip every build', t => {
  const f = fixture(t);
  f.write('server/src/index.ts', 'changed'); f.commit('runtime');
  for (const env of ['production', 'preview']) {
    assert.equal(f.check(f.base, { VERCEL_ENV: env, VERCEL_PROJECT_ID: 'prj_qwfRLmX6kaPUKT3A8oo7LpSqVdo5' }), 0);
    assert.equal(f.check(f.base, { VERCEL_ENV: env, VERCEL_PROJECT_ID: 'prj_eVe9FgJAm0pkZXagkoNJGxo06gGA' }), 0);
    assert.equal(f.check(f.base, { VERCEL_ENV: env, VERCEL_PROJECT_ID: 'prj_YnPVepdFnnHUolsD53vIxx0NjoKa' }), 1);
    assert.equal(f.check(f.base, { VERCEL_ENV: env, VERCEL_PROJECT_ID: '' }), 1);
  }
  // Also through the exact command Vercel runs from web/vercel.json.
  assert.equal(f.check(f.base, { VERCEL_PROJECT_ID: 'prj_qwfRLmX6kaPUKT3A8oo7LpSqVdo5' }, f.cwd, true), 0);
  assert.equal(f.check(f.base, { VERCEL_PROJECT_ID: 'prj_YnPVepdFnnHUolsD53vIxx0NjoKa' }, f.cwd, true), 1);
});
