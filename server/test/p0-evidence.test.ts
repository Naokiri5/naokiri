import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../src/config.js';
import { P0_REQUIRED_TESTS } from '../src/qa/gates.js';
import { makeP0Manifest, P0_SEEDS, verifyP0Evidence } from '../src/qa/p0Evidence.js';
import { makePg16Manifest, PG16_REQUIRED_SUITE_COUNT, PG16_REQUIRED_TEST_FILES, PG16_REQUIRED_TESTS } from '../src/qa/pg16Evidence.js';
import { verifyEngineeringEvidence } from '../src/qa/engineeringEvidence.js';

const SHA = 'a'.repeat(40);
const files = [...new Set(P0_REQUIRED_TESTS.map(ref => ref.file))];
function report(startTime: number) {
  return {
    startTime, success: true, numTotalTests: P0_REQUIRED_TESTS.length, numPassedTests: P0_REQUIRED_TESTS.length,
    numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    numTotalTestSuites: files.length, numPassedTestSuites: files.length, numFailedTestSuites: 0, numPendingTestSuites: 0,
    testResults: files.map(file => ({ name: file, status: 'passed', assertionResults: P0_REQUIRED_TESTS
      .filter(ref => ref.file === file).map(ref => ({ fullName: ref.fullName, status: 'passed' })) })),
  };
}
const sample = () => P0_SEEDS.map((_, i) => report(1_800_000_000_000 + i * 1000));
const encode = (reports: ReturnType<typeof sample>) => reports.map(r => JSON.stringify(r));
function verify(reports: ReturnType<typeof sample>) {
  const raw = encode(reports);
  return verifyP0Evidence(SHA, makeP0Manifest(SHA, raw), raw);
}

describe('three-pass P0 evidence contract', () => {
  it('accepts three distinct complete reports of the exact revision without authorizing LIVE', () => {
    expect(verify(sample())).toEqual({ ok: true, sha: SHA, seeds: [...P0_SEEDS], passedPerRun: P0_SEEDS.map(() => P0_REQUIRED_TESTS.length) });
  });

  it.each([
    ['failed test', (r: ReturnType<typeof report>) => { r.success = false; r.numFailedTests = 1; }],
    ['skipped assertion', (r: ReturnType<typeof report>) => { r.testResults[0].assertionResults[0].status = 'skipped'; r.numPassedTests--; r.numPendingTests++; }],
    ['missing file', (r: ReturnType<typeof report>) => { r.testResults.pop(); }],
    ['duplicate file', (r: ReturnType<typeof report>) => { r.testResults.push(structuredClone(r.testResults[0])); }],
    ['empty suite', (r: ReturnType<typeof report>) => { r.testResults[0].assertionResults = []; }],
    ['malformed counter', (r: ReturnType<typeof report>) => { r.numPassedTests = NaN; }],
    ['missing critical assertion', (r: ReturnType<typeof report>) => { r.testResults[0].assertionResults[0].fullName = 'unrelated passing assertion'; }],
  ] as const)('fails closed for %s in any run', (_label, corrupt) => {
    for (let index = 0; index < P0_SEEDS.length; index++) {
      const reports = sample(); corrupt(reports[index]);
      expect(verify(reports).ok).toBe(false);
    }
  });

  it('rejects missing passes, altered hashes, duplicated runs, wrong seeds and stale revision', () => {
    const reports = sample(), raw = encode(reports), manifest = makeP0Manifest(SHA, raw);
    expect(verifyP0Evidence(SHA, manifest, raw.slice(1)).ok).toBe(false);
    expect(verifyP0Evidence(SHA, manifest, [raw[0] + ' ', raw[1], raw[2]]).ok).toBe(false);
    expect(verifyP0Evidence('b'.repeat(40), manifest, raw).ok).toBe(false);
    expect(verifyP0Evidence(SHA, { ...manifest, passes: [...manifest.passes].reverse() }, raw).ok).toBe(false);
    expect(verify([reports[0], reports[0], reports[2]]).ok).toBe(false);
    expect(verify([reports[1], reports[0], reports[2]]).ok).toBe(false);
    expect(verifyP0Evidence(SHA, manifest, ['not-json!', raw[1], raw[2]]).ok).toBe(false);
  });

  it('binds both offline and PostgreSQL evidence to one revision without certifying operation', () => {
    const reports = encode(sample());
    const pgReport = {
      startTime: 1_800_000_000_000, success: true,
      numTotalTests: PG16_REQUIRED_TESTS.length, numPassedTests: PG16_REQUIRED_TESTS.length,
      numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
      numTotalTestSuites: PG16_REQUIRED_SUITE_COUNT, numPassedTestSuites: PG16_REQUIRED_SUITE_COUNT, numFailedTestSuites: 0, numPendingTestSuites: 0,
      testResults: PG16_REQUIRED_TEST_FILES.map(file => ({ name: file, status: 'passed',
        assertionResults: PG16_REQUIRED_TESTS.filter(ref => ref.file === file)
          .map(ref => ({ fullName: ref.fullName, status: 'passed' })) })),
    };
    const report = Buffer.from(JSON.stringify(pgReport));
    const p0 = { manifest: makeP0Manifest(SHA, reports), reports };
    const pg16 = { manifest: makePg16Manifest(SHA, report), report };
    expect(verifyEngineeringEvidence(SHA, p0, pg16)).toMatchObject({
      ok: true, sha: SHA, certified: false, liveAllowed: false,
      notVerified: expect.arrayContaining([
        'authoritative PostgreSQL writer cutover and full financial replay parity (F2)',
        'physical PostgreSQL point-in-time recovery (T10)',
        'restart-safe hosted runtime and durable tick dispatch (R1/R2)',
        'complete TITAN Gate 2 fault-injection and independent REFLEX qualification (T40/T66)',
      ]),
    });
    expect(verifyEngineeringEvidence(SHA, p0, { ...pg16, manifest: makePg16Manifest('b'.repeat(40), report) }))
      .toMatchObject({ ok: false, offline: { ok: true }, database: { ok: false }, certified: false, liveAllowed: false });
    expect(verifyEngineeringEvidence(SHA, p0, { ...pg16, report: Buffer.concat([report, Buffer.from(' ')]) }).ok).toBe(false);
    expect(verifyEngineeringEvidence(SHA, { ...p0, reports: reports.slice(1) }, pg16).ok).toBe(false);
    expect(verifyEngineeringEvidence(SHA, p0, { ...pg16, manifest: undefined }).ok).toBe(false);
  });

  it('rejects omission of each canonical offline fault regression independently', () => {
    // Actual repository regression names, not caller-provided FI-01..FI-07 success booleans.
    const titles = [
      'uses separate routed read-only sockets and closes both on lease loss, ignoring late hydration',
      'rejects an unbridgeable or empty depth snapshot and a buffer overflow',
      'withholds sparse or expired samples and never extrapolates incomplete bars',
      'two strategies share one aggregate paper risk budget across processes',
      'counts a pending approval with a fill row as unresolved even when filled_qty is still 0',
      'denies new exposure immediately when a stop is missing, before an incident is written',
      'keeps checking positions while the scanner waits on deep market data',
      'observes exact declared SHA and nine uncacheable 503 responses without authenticating or certifying runtime',
      'rejects a missing/mismatched SHA, stale/cached, contradictory, successful, or non-JSON response',
      'rejects malformed configuration before sending requests',
      'extracts exactly one credential pair from the exact signed GET path, with no alias normalization',
      'releases untrusted response bodies for errors without parsing them',
    ];
    for (const title of titles) {
      const required = P0_REQUIRED_TESTS.find(ref => ref.fullName.endsWith(' ' + title));
      expect(required, title).toBeDefined();
      const reports = sample();
      for (const pass of reports) {
        const suite = pass.testResults.find(s => s.name === required!.file)!;
        suite.assertionResults = suite.assertionResults.filter(a => a.fullName !== required!.fullName);
        pass.numTotalTests--;
        pass.numPassedTests--;
      }
      // Omit the same assertion from every seed and rebuild the hashes and counters.
      expect(verify(reports), title).toMatchObject({ ok: false,
        reason: expect.stringContaining(`${required!.fullName}: assertion missing`) });
    }
  });
  it('rejects unrelated skipped tests even when every critical assertion passed', () => {
    const reports = sample(), r = reports[0];
    r.testResults[0].assertionResults.push({ fullName: 'unrelated skipped test', status: 'skipped' });
    r.numTotalTests++; r.numPendingTests++;
    expect(verify(reports)).toMatchObject({ ok: false, reason: expect.stringContaining('skipped') });
  });

  it.skipIf(process.platform === 'win32')('the promotion script refuses even valid P0 evidence and cannot run arm or rollback hooks', () => {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    const dir = mkdtempSync(join(tmpdir(), 'mia-p0-promotion-'));
    try {
      const raw = encode(sample());
      const sentinel = join(dir, 'must-not-exist');
      for (const [index, seed] of P0_SEEDS.entries()) writeFileSync(join(dir, `p0-${seed}.json`), raw[index]);
      writeFileSync(join(dir, 'p0-manifest.json'), JSON.stringify(makeP0Manifest(sha, raw)));
      const options = { cwd: REPO_ROOT, encoding: 'utf8' as const, env: { ...process.env,
        MIA_OWNER_LIVE_ACK: '1', ARM_LIVE_CMD: `touch "${sentinel}"`, ROLLBACK_CMD: `touch "${sentinel}"` }, timeout: 15_000 };
      const run = () => spawnSync('bash', ['scripts/promote-live-bounded.sh', dir, sha], options);
      const result = run();
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('offline P0 only');
      expect(result.stderr).toContain('BOUNDED_LIVE is hard-locked');
      expect(existsSync(sentinel)).toBe(false);
      const invalidStage = spawnSync('bash', ['scripts/promote-live-bounded.sh', dir, sha, dir, '1'], options);
      expect(invalidStage.status).toBe(1);
      expect(invalidStage.stderr).toContain('PAPER soak evidence rejected');
      expect(existsSync(sentinel)).toBe(false);
      writeFileSync(join(dir, 'p0-13702.json'), '{}');
      const invalid = run();
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain('P0 evidence rejected');
      expect(existsSync(sentinel)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
