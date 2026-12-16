import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from '../src/config.js';
import { PG16_REQUIRED_SUITE_COUNT, PG16_REQUIRED_TEST_FILES, PG16_REQUIRED_TESTS, PG16_SCHEMA, makePg16Manifest, verifyPg16Evidence, verifyPg16Manifest } from '../src/qa/pg16Evidence.js';

const REVISION = 'a'.repeat(40);

const sample = () => ({
  startTime: 1_800_000_000_000, success:true, numTotalTests:PG16_REQUIRED_TESTS.length,
  numPassedTests:PG16_REQUIRED_TESTS.length, numFailedTests:0, numPendingTests:0, numTodoTests:0,
  numTotalTestSuites:PG16_REQUIRED_SUITE_COUNT, numPassedTestSuites:PG16_REQUIRED_SUITE_COUNT, numFailedTestSuites:0, numPendingTestSuites:0,
  testResults: PG16_REQUIRED_TEST_FILES.map(file => ({ name: file, status: 'passed', assertionResults:
    PG16_REQUIRED_TESTS.filter(ref => ref.file === file).map(ref => ({ fullName: ref.fullName, status: 'passed' })) })),
});
describe('dedicated PostgreSQL 16 test evidence', () => {
  it('requires every real PostgreSQL assertion and rejects zero-test or skipped-run success', () => {
    expect(verifyPg16Evidence(sample())).toMatchObject({ok:true,passed:PG16_REQUIRED_TESTS.length});
    const skipped=sample();
    skipped.testResults[0].assertionResults[0].status='skipped';
    skipped.numPassedTests--; skipped.numPendingTests++;
    expect(verifyPg16Evidence(skipped).ok).toBe(false);
    const absent=sample(); absent.testResults=[]; absent.numTotalTests=0; absent.numPassedTests=0;
    expect(verifyPg16Evidence(absent).ok).toBe(false);
    const extra=sample();
    extra.testResults[0].assertionResults.push({fullName:'unexpected passing assertion',status:'passed'});
    extra.numTotalTests++; extra.numPassedTests++;
    expect(verifyPg16Evidence(extra).ok).toBe(false);
    // A prior rehearsal report, even with consistent totals and a new digest,
    // cannot satisfy the TITAN fault or QUANTUM 12-writer race regressions.
    for (const title of [
      'rolls back a killed exit writer and reconciles a committed partial exit across independent connections',
      'settles one partial exit under twelve competing real PostgreSQL writers',
    ]) {
      const prior = sample();
      const index = prior.testResults[0].assertionResults.findIndex(assertion => assertion.fullName.endsWith(' ' + title));
      expect(index).toBeGreaterThanOrEqual(0);
      prior.testResults[0].assertionResults.splice(index, 1);
      prior.numTotalTests--; prior.numPassedTests--;
      const raw = Buffer.from(JSON.stringify(prior));
      expect(verifyPg16Manifest(REVISION, makePg16Manifest(REVISION, raw), raw)).toMatchObject({
        ok: false, reason: expect.stringContaining(title + ': assertion missing'),
      });
    }
  });

  it('requires passing suites and exact assertion identities even when report counters match', () => {
    const missingStatus = sample();
    Object.assign(missingStatus.testResults[0], { status: undefined });
    expect(verifyPg16Evidence(missingStatus).ok).toBe(false);
    const duplicate = sample();
    duplicate.testResults[0].assertionResults[0].fullName = PG16_REQUIRED_TESTS[1].fullName;
    expect(verifyPg16Evidence(duplicate).ok).toBe(false);
    const missingStart = sample();
    missingStart.startTime = 0;
    expect(verifyPg16Evidence(missingStart).ok).toBe(false);
    for (const suiteCount of [PG16_REQUIRED_TEST_FILES.length, PG16_REQUIRED_SUITE_COUNT - 1, 100]) {
      const invalid = sample();
      // Matching totals cannot disguise an impossible suite inventory.
      invalid.numTotalTestSuites = invalid.numPassedTestSuites = suiteCount;
      expect(verifyPg16Evidence(invalid)).toMatchObject({ok:false, reason:expect.stringContaining('inventory')});
    }
  });

  it.each([
    ['server/test/postgres-lane-tick.test.ts', 'completes protection while the combined tick waits for books'],
    ['server/test/research-store.test.ts', 'stores a research tick and returns it only to the authenticated owner'],
  ])('requires %s even when settlement checks pass', (file, title) => {
    const report = sample();
    const index = report.testResults.findIndex(suite => suite.name === file);
    expect(index).toBeGreaterThanOrEqual(0);
    const [omitted] = report.testResults.splice(index, 1);
    report.numTotalTests -= omitted.assertionResults.length;
    report.numPassedTests -= omitted.assertionResults.length;
    report.numTotalTestSuites -= 2;
    report.numPassedTestSuites -= 2;
    expect(verifyPg16Evidence(report)).toMatchObject({
      ok: false, reason: expect.stringContaining(title + ': assertion missing'),
    });
    const wrongStatus = sample();
    Object.assign(wrongStatus.testResults[index], { status: undefined });
    expect(verifyPg16Evidence(wrongStatus).ok).toBe(false);
  });

  it('binds PostgreSQL rehearsal evidence to the exact revision and raw bytes without certifying LIVE', () => {
    const raw = Buffer.from(JSON.stringify(sample()));
    const manifest = makePg16Manifest(REVISION, raw);
    expect(verifyPg16Manifest(REVISION, manifest, raw)).toMatchObject({
      ok: true, passed: PG16_REQUIRED_TESTS.length, sha: REVISION, sha256: manifest.sha256,
      certified: false, liveAllowed: false,
    });
    expect(verifyPg16Manifest('b'.repeat(40), manifest, raw).ok).toBe(false);
    expect(verifyPg16Manifest(REVISION, null, raw).ok).toBe(false);
    expect(verifyPg16Manifest(REVISION, { ...manifest, schema: PG16_SCHEMA + '.old' }, raw).ok).toBe(false);
    expect(verifyPg16Manifest(REVISION, { ...manifest, liveAllowed: true }, raw).ok).toBe(false);
    expect(verifyPg16Manifest(REVISION, manifest, Buffer.concat([raw, Buffer.from(' ')])).ok).toBe(false);
    expect(() => makePg16Manifest('stale', raw)).toThrow(/revision/);
  });

  it('rejects matching digests of incomplete, malformed or invalid UTF-8 rehearsal reports', () => {
    const missingAssertion = sample();
    missingAssertion.testResults[0].assertionResults.pop();
    missingAssertion.numTotalTests--; missingAssertion.numPassedTests--;
    const invalid = [
      Buffer.from(JSON.stringify(missingAssertion)),
      Buffer.from('{'),
      Buffer.concat([Buffer.from(JSON.stringify(sample()).slice(0, -1) + ',"note":"'), Buffer.from([0xff]), Buffer.from('"}')]),
    ];
    for (const raw of invalid) expect(verifyPg16Manifest(REVISION, makePg16Manifest(REVISION, raw), raw).ok).toBe(false);
  });

  it('records and rechecks a non-authorizing local manifest, rejecting replacement and modified reports', () => {
    const directory = mkdtempSync(join(tmpdir(), 'mia-pg16-evidence-'));
    try {
      const reportPath = join(directory, 'pg16.json');
      const manifestPath = join(directory, 'pg16-manifest.json');
      const raw = Buffer.from(JSON.stringify(sample()));
      writeFileSync(reportPath, raw);
      const run = (command: 'record' | 'verify') => spawnSync(process.execPath,
        ['--import', 'tsx', 'server/src/qa/verify-pg16-evidence.ts', command, directory, REVISION],
        { cwd: REPO_ROOT, encoding: 'utf8', env: { PATH: process.env.PATH, MIA_OFFLINE: '1', MIA_AUTH_MODE: 'passphrase' }, timeout: 15_000 });
      const record = run('record');
      expect(record.error).toBeUndefined();
      expect(record.status, record.stderr).toBe(0);
      expect(JSON.parse(record.stdout)).toMatchObject({ ok: true, certified: false, liveAllowed: false, sha: REVISION });
      expect(JSON.parse(readFileSync(manifestPath, 'utf8'))).toEqual(makePg16Manifest(REVISION, raw));
      expect(run('record').status).toBe(1);
      expect(run('verify').status).toBe(0);
      writeFileSync(reportPath, Buffer.concat([raw, Buffer.from(' ')]));
      expect(run('verify').status).toBe(1);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
