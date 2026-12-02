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
function validatedOrigin(config: PostDeployConfig): string | null {
  try {
    const target = new URL(config.origin);
    if (target.protocol !== 'https:' || target.username || target.password || target.pathname !== '/' ||
      target.search || target.hash || !validWatchdogKey(config.watchdogKey) ||
      !/^\d+\.\d+\.\d+$/.test(config.expectedVersion) || !Number.isSafeInteger(config.expectedSchema) ||
      config.expectedSchema < 1) return null;
    return target.origin;
  } catch { return null; }
}

async function sampleJson(fetcher: typeof fetch, origin: string, path: string, expectedStatus: number,
  validate: (value: unknown) => boolean, machineHeaders?: Record<string, string>): Promise<boolean> {
  let response: Response | undefined;
  try {
    response = await fetcher(new URL(path, origin), {
      method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.timeout(5_000), headers: { accept: 'application/json', ...machineHeaders },
    });
    if (response.redirected || response.status !== expectedStatus) return false;
    return validate(await boundedJson(response));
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
