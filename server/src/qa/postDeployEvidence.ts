import { randomBytes } from 'node:crypto';
import { boundedJson, pollWatchdog, validWatchdogKey, watchdogRequestProof, WATCHDOG_MAX_AGE_MS,
  WATCHDOG_NONCE_HEADER, WATCHDOG_PATH } from '../ops/watchdogProtocol.js';

/** Read-only external diagnostics. No runtime/DB import, owner credential, or execution authority. */
export interface PostDeployConfig {
  origin: string;
  expectedVersion: string;
  expectedSchema: number;
  watchdogKey: string;
}

type CheckId = 'CONFIG' | 'API_HEALTH' | 'API_READINESS' | 'OWNER_AUTH_GUARD' |
  'WATCHDOG_CREDENTIAL_ISOLATION' | 'WATCHDOG_AUTH_GUARD' | 'SIGNED_WATCHDOG_SAMPLE';
export interface PostDeployCheck { id: CheckId; passed: boolean }
export interface PostDeployEvidence {
  status: 'FAILED' | 'BLOCKED';
  sampledChecksPassed: boolean;
  checks: PostDeployCheck[];
  blockers: readonly string[];
  deploymentQualified: false;
  liveLockVerified: false;
  tradingAuthority: false;
}

/** No exact-commit, independent Sentinel deployment, PostgreSQL, qualification-window
 * or remote LIVE-lock attestation has been implemented in the canonical API.
 * Passing these sampled checks only establishes a narrow diagnostic observation. */
const NOT_ATTESTED = [
  'EXACT_DEPLOYMENT_REVISION_UNVERIFIED',
  'INDEPENDENT_SENTINEL_DEPLOYMENT_UNVERIFIED',
  'HOSTED_PG_TRANSACTIONAL_RUNTIME_UNVERIFIED',
  'PROSPECTIVE_SOAK_UNVERIFIED',
  'REMOTE_LIVE_LOCK_UNVERIFIED',
] as const;

const ownerRoutes = ['/api/session/paper-spot', '/api/session/paper-soak', '/api/trading/parity', '/api/qa'] as const;
const requiredReadyChecks = ['database', 'paper recovery', 'engine', 'monitor',
  'runtime integrity', 'tickers', 'scanner'] as const;
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function report(checks: PostDeployCheck[]): PostDeployEvidence {
  const sampledChecksPassed = checks.length === 7 && checks.every(check => check.passed);
  return { status: sampledChecksPassed ? 'BLOCKED' : 'FAILED', sampledChecksPassed, checks,
    blockers: [...NOT_ATTESTED], deploymentQualified: false, liveLockVerified: false, tradingAuthority: false };
}
function httpsOrigin(origin: string): string | null {
  try {
    const target = new URL(origin);
    if (target.protocol !== 'https:' || target.username || target.password || target.pathname !== '/' ||
      target.search || target.hash) return null;
    return target.origin;
  } catch { return null; }
}

function validatedOrigin(config: PostDeployConfig): string | null {
  if (!validWatchdogKey(config.watchdogKey) || !/^\d+\.\d+\.\d+$/.test(config.expectedVersion) ||
    !Number.isSafeInteger(config.expectedSchema) || config.expectedSchema < 1) return null;
  return httpsOrigin(config.origin);
}

async function sampleJson(fetcher: typeof fetch, origin: string, path: string, expectedStatus: number,
  validate: (value: unknown, headers: Headers) => boolean, machineHeaders?: Record<string, string>): Promise<boolean> {
  let response: Response | undefined;
  try {
    response = await fetcher(new URL(path, origin), {
      method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.timeout(5_000), headers: { accept: 'application/json', ...machineHeaders },
    });
    if (response.redirected || response.status !== expectedStatus) return false;
    return validate(await boundedJson(response), response.headers);
  } catch {
    return false; // Never echo a remote body, URL, proof or network exception.
  } finally {
    await response?.body?.cancel().catch(() => {});
  }
}

function authDenied(value: unknown, error: string): boolean {
  return exactRecord(value, ['error']) && value.error === error;
}
function healthyApi(value: unknown, config: PostDeployConfig): boolean {
  return exactRecord(value, ['ok', 'version', 'schema', 'setup', 'offline']) && value.ok === true &&
    value.version === config.expectedVersion && value.schema === config.expectedSchema &&
    value.setup === true && value.offline === false;
}
function readyApi(value: unknown, config: PostDeployConfig, now: number): boolean {
  if (!exactRecord(value, ['ready', 'at', 'schema', 'role', 'checks']) || value.ready !== true ||
    value.schema !== config.expectedSchema || value.role !== 'LEADER' || typeof value.at !== 'number' ||
    !Number.isSafeInteger(value.at) || value.at <= 0 || !Number.isSafeInteger(now) ||
    value.at > now || now - value.at > WATCHDOG_MAX_AGE_MS ||
    !Array.isArray(value.checks)) return false;
  const observed = new Map<string, string>();
  for (const check of value.checks) {
    if (!exactRecord(check, ['name', 'status', 'detail']) || typeof check.name !== 'string' ||
      typeof check.status !== 'string' || !['pass', 'skip', 'info'].includes(check.status) ||
      typeof check.detail !== 'string' || observed.has(check.name)) return false;
    observed.set(check.name, check.status);
  }
  return requiredReadyChecks.every(name => observed.get(name) === 'pass');
}

/** Check only actual canonical GET paths. A machine proof is HMAC scoped to the
 * watchdog request; deliberately present it to protected reads to verify that
 * possession of this secret never substitutes for an owner session. */
export async function verifyPostDeploy(config: PostDeployConfig, fetcher: typeof fetch = fetch,
  clock = Date.now): Promise<PostDeployEvidence> {
  const origin = validatedOrigin(config);
  if (!origin) return report([{ id: 'CONFIG', passed: false }]);
  const checks: PostDeployCheck[] = [{ id: 'CONFIG', passed: true }];
  const push = (id: CheckId, passed: boolean) => checks.push({ id, passed });
  push('API_HEALTH', await sampleJson(fetcher, origin, '/api/health', 200, raw => healthyApi(raw, config)));
  push('API_READINESS', await sampleJson(fetcher, origin, '/api/ready', 200, raw => readyApi(raw, config, clock())));

  const guard = (path: string, headers?: Record<string, string>) =>
    sampleJson(fetcher, origin, path, 401, raw => authDenied(raw, 'authentication required'), headers);
  push('OWNER_AUTH_GUARD', (await Promise.all(ownerRoutes.map(path => guard(path)))).every(Boolean));
  try {
    const nonce = randomBytes(32).toString('hex');
    const headers = {
      authorization: 'Bearer ' + await watchdogRequestProof(config.watchdogKey, nonce),
      [WATCHDOG_NONCE_HEADER]: nonce,
    };
    push('WATCHDOG_CREDENTIAL_ISOLATION', (await Promise.all(ownerRoutes.map(path => guard(path, headers)))).every(Boolean));
  } catch {
    push('WATCHDOG_CREDENTIAL_ISOLATION', false);
  }
  push('WATCHDOG_AUTH_GUARD', await sampleJson(fetcher, origin, WATCHDOG_PATH, 401,
    raw => authDenied(raw, 'watchdog authentication required')));
  const observation = await pollWatchdog(new URL(WATCHDOG_PATH, origin).href, config.watchdogKey, fetcher, clock);
  push('SIGNED_WATCHDOG_SAMPLE', observation.status === 'HEALTHY' && observation.qualificationBreaches.length === 0);
  return report(checks);
}

/** Credential-free staging observation of the canonical static Vercel gate.
 * Matching a declared revision is not cryptographic deployment attestation.
 * Never send watchdog credentials to a runtime that has no durable nonce store. */
export async function verifyInertPostDeploy(originInput: string, expectedCommit: string,
  fetcher: typeof fetch = fetch) {
  const origin = httpsOrigin(originInput);
  const valid = origin !== null && /^[a-f0-9]{40}$/.test(expectedCommit);
  const paths = ['/api', '/api/health', '/api/ready', '/api/stream', ...ownerRoutes, WATCHDOG_PATH];
  const samples = valid && origin ? await Promise.all(paths.map(async path => ({
    path, passed: await sampleJson(fetcher, origin, path, 503, (raw, headers) =>
      exactRecord(raw, ['ok', 'status', 'error', 'message', 'executionMode', 'live', 'gateState', 'liveLocked', 'commit']) &&
      raw.ok === false && raw.status === 'runtime_not_certified' &&
      typeof raw.error === 'string' && typeof raw.message === 'string' &&
      raw.executionMode === 'PAPER' && raw.live === 'LOCKED' && raw.gateState === 'INERT_503' &&
      raw.liveLocked === true && raw.commit === expectedCommit &&
      (headers.get('cache-control') ?? '').split(',').some(value => value.trim().toLowerCase() === 'no-store')),
  }))) : [];
  const sampledChecksPassed = valid && samples.length === paths.length && samples.every(sample => sample.passed);
  return {
    status: sampledChecksPassed ? 'BLOCKED' as const : 'FAILED' as const,
    kind: 'INERT_GATE_OBSERVATION' as const,
    sampledChecksPassed,
    declaredCommit: sampledChecksPassed ? expectedCommit : null,
    unsignedGateObserved: sampledChecksPassed,
    samples,
    signedWatchdogVerified: false as const,
    deploymentQualified: false as const,
    liveLockVerified: false as const,
    tradingAuthority: false as const,
    blockers: ['SIGNED_WATCHDOG_UNAVAILABLE_WHILE_INERT', ...NOT_ATTESTED],
  };
}
