import { describe, expect, it } from 'vitest';
import { PG16_REQUIRED_TESTS, verifyPg16Evidence } from '../src/qa/pg16Evidence.js';

const sample = () => ({
  startTime: 1_800_000_000_000, success:true, numTotalTests:PG16_REQUIRED_TESTS.length,
  numPassedTests:PG16_REQUIRED_TESTS.length, numFailedTests:0, numPendingTests:0, numTodoTests:0,
  numTotalTestSuites:1, numPassedTestSuites:1, numFailedTestSuites:0, numPendingTestSuites:0,
  testResults:[{name:'server/test/postgres-distributed.test.ts',status:'passed', assertionResults:
    PG16_REQUIRED_TESTS.map(ref=>({fullName:ref.fullName,status:'passed'}))}],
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
  });
});
