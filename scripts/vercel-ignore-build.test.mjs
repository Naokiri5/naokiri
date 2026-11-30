import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./vercel-ignore-build.sh', import.meta.url));
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mia-ignore-build-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'fixture@example.invalid');
  function write(path, value) { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), value); }
  function commit(message) { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); }
  write('README.md', 'before'); write('server/src/index.ts', 'runtime');
  const base = commit('base');
  function check(previous, overrides = {}, dir = cwd) {
    const sha = git('rev-parse', 'HEAD');
    const env = { ...process.env, VERCEL_ENV: 'preview', VERCEL_GIT_PREVIOUS_SHA: previous,
      VERCEL_GIT_COMMIT_SHA: sha, FORCE_VERCEL_BUILD: '0', VERCEL_GIT_COMMIT_MESSAGE: '', ...overrides };
    const result = spawnSync('bash', [script], { cwd: dir, env, encoding: 'utf8' });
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
