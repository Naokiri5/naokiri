import { evaluateTestEvidence, type TestRef } from './gates.js';
import { reportDigest } from './p0Evidence.js';

export const PG16_SCHEMA = 'mia.pg16.rehearsal.v1';
const shaPattern = /^[a-f0-9]{40}$/;
const distributedCases = [
  'fences competing migration rehearsals before DDL and releases the transaction lock on rollback',
  'grants the wallet preview role only owner session and redacted audit access',
  'grants the wallet Privy One preview role only owner session and redacted audit access',
  'grants the wallet production role only owner session and redacted audit access',
  'serializes a Privy login against owner rebinding and revokes the old identity across connections',
  'shares Privy login lockouts and the in-flight global budget across PostgreSQL connections',
  'rejects a Privy proof that expires while a second connection holds the audit lock',
  'serializes competing PAPER allocations across two independent connections',
  'preserves an imported PAPER allocation cancellation across independent connections',
  'serializes independent lease contenders and duplicate dispatch claims, then fences takeover',
  'serializes takeover and recovery across independent connections; never restores entry authority',
  'denies unresolved orders in the same consistent rehearsal reconciliation without modifying them',
  'serializes eight competing exact cash withdrawals on eight real PostgreSQL connections',
  'reconciles lost commit acknowledgement exactly once through an independent connection',
  'rolls back a lane completion when its locked lease expires while waiting on a domain row',
  'preserves one canonical client order identity under competing writes and unresolved reconciliation',
  'does not replay a consumed lane dispatch after a lost commit acknowledgement',
  'serializes the last PAPER position slot and recovers the exact entry receipt after a lost commit acknowledgement',
  'serializes the aggregate PAPER open risk and recovers the exact entry receipt after a lost commit acknowledgement',
  'recovers the original PAPER entry receipt after a lost acknowledgement and independent exits',
  'rolls back an entry when its PostgreSQL connection dies during COMMIT and recovers on a new connection',
  'rolls back all staged PAPER entry records when authority expires at the commit boundary',
  'rolls back all staged PAPER entry records when the executable book expires at the commit boundary',
  'rolls back a killed exit writer and reconciles a committed partial exit across independent connections',
  'settles one partial exit under twelve competing real PostgreSQL writers',
];
const laneCases = [
  'runs protection before any entry lane and persists completed checkpoints',
  'completes protection while the combined tick waits for books',
  'settles a PAPER stop while the combined tick waits for books',
  'rolls back an expired PAPER stop behind a financial row lock',
  'recovers a timed-out PAPER stop in the same lease generation',
  'refuses stale protection completion after takeover',
  'quarantines an unconfirmed protection claim without execution',
  'skips entry lanes, without scheduling them, when protection fails',
  'runs each executor exactly once for a duplicate tick and for two concurrent ticks on two connections',
  'records a throwing executor as FAILED without replay, and the next tick makes a new attempt',
  'skips everything for a stale lease after takeover and never claims the old attempt',
  'never skips protection for budget but skips entry and background when the budget is exhausted',
  'does not replay a lane after a lost commit acknowledgement on its claim',
];
const researchCases = [
  'bootstraps idempotently and reads an empty store',
  'appends, returns the newest snapshot and round-trips the payload',
  'prunes only rows older than the window and always keeps the newest',
  'refuses to store a snapshot that violates the schema',
  'stores a research tick and returns it only to the authenticated owner',
];
export const PG16_REQUIRED_TESTS: readonly TestRef[] = [
  ...distributedCases.map(title => ({ file: 'server/test/postgres-distributed.test.ts',
    fullName: `distributed PostgreSQL rehearsal (two independent connections) ${title}` })),
  ...laneCases.map(title => ({ file: 'server/test/postgres-lane-tick.test.ts',
    fullName: `durable PostgreSQL lane tick (two independent connections) ${title}` })),
  ...researchCases.map(title => ({ file: 'server/test/research-store.test.ts',
    fullName: `PostgreSQL research snapshot store ${title}` })),
];
export const PG16_REQUIRED_TEST_FILES = [...new Set(PG16_REQUIRED_TESTS.map(test => test.file))];
/** Vitest counts each dedicated test file and its single describe suite. */
export const PG16_REQUIRED_SUITE_COUNT = PG16_REQUIRED_TEST_FILES.length * 2;

export function verifyPg16Evidence(report: unknown) {
  const result = evaluateTestEvidence(report, PG16_REQUIRED_TESTS);
  if (result.status !== 'PASS') return {ok:false as const, reason:result.evidence};
  const data = report as Record<string, unknown>;
  if (data.numPendingTests !== 0 || data.numTodoTests !== 0 || data.numPendingTestSuites !== 0)
    return {ok:false as const, reason:'skipped/pending PostgreSQL assertions are not allowed'};
  if (!Array.isArray(data.testResults) || data.testResults.length !== PG16_REQUIRED_TEST_FILES.length || data.numTotalTests !== PG16_REQUIRED_TESTS.length ||
      data.numTotalTestSuites !== PG16_REQUIRED_SUITE_COUNT || data.numPassedTestSuites !== PG16_REQUIRED_SUITE_COUNT)
    return {ok:false as const, reason:'unexpected or incomplete PostgreSQL test inventory'};
  // The shared evaluator allows an omitted suite status for general QA reports;
  // the dedicated rehearsal artifact must explicitly report a completed passing suite.
  if (data.testResults.some(suite => suite.status !== 'passed') || !Number.isSafeInteger(data.startTime) || Number(data.startTime) <= 0)
    return {ok:false as const, reason:'missing passing PostgreSQL suite status or run start'};
  return {ok:true as const, passed:PG16_REQUIRED_TESTS.length, scope:'isolated PostgreSQL 16 rehearsal; LIVE not certified'};
}

export function makePg16Manifest(sha: string, raw: Uint8Array) {
  if (!shaPattern.test(sha)) throw new Error('invalid PostgreSQL rehearsal revision');
  return { schema: PG16_SCHEMA, sha, sha256: reportDigest(raw) };
}

/** Revision- and byte-bound evidence of the dedicated test run. The manifest is
 * an integrity receipt only, not an authenticated production attestation. */
export function verifyPg16Manifest(expectedSha: string, manifest: unknown, raw: Uint8Array) {
  const fail = (reason: string) => ({ok:false as const, reason});
  if (!shaPattern.test(expectedSha) || !manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    return fail('invalid PostgreSQL rehearsal revision or manifest');
  const receipt = manifest as Record<string, unknown>;
  if (Object.keys(receipt).length !== 3 || receipt.schema !== PG16_SCHEMA || receipt.sha !== expectedSha ||
      receipt.sha256 !== reportDigest(raw))
    return fail('PostgreSQL rehearsal manifest schema, revision or report digest mismatch');
  let report: unknown;
  try { report = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { return fail('malformed PostgreSQL rehearsal report'); }
  const result = verifyPg16Evidence(report);
  if (!result.ok) return result;
  return { ...result, sha: expectedSha, sha256: receipt.sha256, certified: false as const, liveAllowed: false as const };
}
