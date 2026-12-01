import { evaluateTestEvidence, type TestRef } from './gates.js';

export const PG16_REQUIRED_TESTS: readonly TestRef[] = [
  'fences competing migration rehearsals before DDL and releases the transaction lock on rollback',
  'serializes competing PAPER allocations across two independent connections',
  'serializes independent lease contenders and duplicate dispatch claims, then fences takeover',
  'serializes takeover and recovery across independent connections; never restores entry authority',
  'denies unresolved orders in the same consistent rehearsal reconciliation without modifying them',
  'serializes eight competing exact cash withdrawals on eight real PostgreSQL connections',
  'reconciles lost commit acknowledgement exactly once through an independent connection',
].map(title => ({ file: 'server/test/postgres-distributed.test.ts',
  fullName: `distributed PostgreSQL rehearsal (two independent connections) ${title}` }));

export function verifyPg16Evidence(report: unknown) {
  const result = evaluateTestEvidence(report, PG16_REQUIRED_TESTS);
  if (result.status !== 'PASS') return {ok:false as const, reason:result.evidence};
  const data = report as Record<string, unknown>;
  if (data.numPendingTests !== 0 || data.numTodoTests !== 0 || data.numPendingTestSuites !== 0)
    return {ok:false as const, reason:'skipped/pending PostgreSQL assertions are not allowed'};
  if (!Array.isArray(data.testResults) || data.testResults.length !== 1 || data.numTotalTests !== PG16_REQUIRED_TESTS.length)
    return {ok:false as const, reason:'unexpected or incomplete PostgreSQL test inventory'};
  return {ok:true as const, passed:data.numPassedTests, scope:'isolated PostgreSQL 16 rehearsal; LIVE not certified'};
}
