import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthError } from '../src/security/authSession.js';
import { RateLimitError } from '../src/core/ratelimit.js';
import { PrivyVerificationUnavailable } from '../src/security/privyToken.js';
import { _resetAuthHealthCache, handlePrivyWalletPreview } from '../src/security/privyWalletPreview.js';

const driver = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('pg', () => ({ default: { Client: driver.create } }));

const SITE = 'https://www.miaai.trade';
const OWNER = 'did:privy:owner0000000001';
const SECRET = 'fixture-database-secret';
const production = {
  VERCEL_ENV: 'production', MIA_WALLET_PRODUCTION: '1', MIA_PUBLIC_ORIGIN: SITE,
  MIA_PRIVY_APP_ID: 'cmtestprivyapp00000000001', MIA_PRIVY_OWNER_ID: OWNER,
  MIA_WALLET_DATABASE_URL: `postgresql://mia_wallet_production:${SECRET}@ep-fixture.neon.tech/neondb`,
};
const codedError = (code: string) => Object.assign(new Error(`private database detail ${SECRET} ${OWNER}`), { code });

function client(connectError?: Error, queryFailure?: string, closeError?: Error) {
  return {
    on: vi.fn(),
    connect: vi.fn(async () => { if (connectError) throw connectError; }),
    query: vi.fn(async (sql: string) => {
      if (sql === queryFailure) throw codedError('ECONNRESET');
      return { rows: sql.startsWith('SELECT value FROM settings')
        ? [{ value: JSON.stringify({ userId: OWNER, linkedAt: 1_800_000_000_000 }) }] : [] };
    }),
    end: vi.fn(async () => { if (closeError) throw closeError; }),
  };
}
function queue(...clients: ReturnType<typeof client>[]) {
  for (const connection of clients) driver.create.mockImplementationOnce(function () { return connection; });
}
function request(path = '/api/auth/state', options?: RequestInit) {
  return handlePrivyWalletPreview(new Request(SITE + path, options));
}
function diagnostics() {
  return [...vi.mocked(console.info).mock.calls, ...vi.mocked(console.warn).mock.calls,
    ...vi.mocked(console.error).mock.calls].flatMap(call => call.filter(value => typeof value === 'string'));
}

describe('wallet gateway connection recovery and diagnostics', () => {
  beforeEach(() => {
    for (const [key, value] of Object.entries(production)) vi.stubEnv(key, value);
    vi.stubEnv('MIA_PRIVY_LOGIN_METHODS', 'wallet,email,google');
    vi.useFakeTimers();
    driver.create.mockReset();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    _resetAuthHealthCache();
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('recovers a driver connect timeout with one fresh connection before any session work', async () => {
    const first = client(new Error('timeout expired'));
    const second = client();
    queue(first, second);
    const pending = request();
    await vi.advanceTimersByTimeAsync(99);
    expect(first.end).toHaveBeenCalledOnce();
    expect(driver.create).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;
    expect(response?.status).toBe(200);
    expect(await response!.json()).toMatchObject({ authenticated: false, scope: 'wallet-only',
      readiness: { paperExecution: 'locked', liveExecution: 'locked' } });
    expect(driver.create).toHaveBeenCalledTimes(2);
    expect(first.query).not.toHaveBeenCalled();
    expect(second.query.mock.calls.filter(([sql]) => sql === 'BEGIN')).toHaveLength(1);
    expect(second.end).toHaveBeenCalledOnce();
    for (const [options] of driver.create.mock.calls)
      expect(options).toMatchObject({ connectionTimeoutMillis: 3500, statement_timeout: 10_000 });
    expect(diagnostics().join('\n')).toContain('connect_retry');
  });

  it.each(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'])('retries the transient connect code %s only once', async code => {
    const first = client(codedError(code)), second = client();
    queue(first, second);
    const pending = request();
    await vi.runAllTimersAsync();
    expect((await pending)?.status).toBe(200);
    expect(driver.create).toHaveBeenCalledTimes(2);
    expect(first.query).not.toHaveBeenCalled();
  });

  it('stops after two connect timeouts with a correlation ID and no private details', async () => {
    const first = client(codedError('ETIMEDOUT')), second = client(codedError('ETIMEDOUT'));
    queue(first, second);
    const pending = request('/api/auth/state', { headers: { 'x-mia-request-id': SECRET } });
    await vi.runAllTimersAsync();
    const response = await pending;
    expect(response?.status).toBe(503);
    expect(driver.create).toHaveBeenCalledTimes(2);
    expect(first.query).not.toHaveBeenCalled();
    expect(second.query).not.toHaveBeenCalled();
    expect(first.end).toHaveBeenCalledOnce();
    expect(second.end).toHaveBeenCalledOnce();
    const requestId = response!.headers.get('x-mia-request-id');
    expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
    const output = diagnostics().join('\n') + await response!.text();
    expect(output).toContain(requestId);
    expect(output).toContain('connect_timeout');
    for (const privateValue of [SECRET, OWNER, 'postgresql://', 'private database detail', 'ep-fixture'])
      expect(output).not.toContain(privateValue);
  });

  it('bounds two timed-out connection attempts to 7100 ms before returning 503', async () => {
    const connections: ReturnType<typeof client>[] = [];
    driver.create.mockImplementation(function (options: { connectionTimeoutMillis: number }) {
      const connection = client();
      connection.connect.mockImplementation(() => new Promise((_, reject) =>
        setTimeout(() => reject(new Error('timeout expired')), options.connectionTimeoutMillis)));
      connections.push(connection);
      return connection;
    });
    let settled = false;
    const pending = request().then(response => { settled = true; return response; });
    await vi.advanceTimersByTimeAsync(7099);
    expect(settled).toBe(false);
    expect(connections).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending)?.status).toBe(503);
    expect(settled).toBe(true);
    for (const connection of connections) {
      expect(connection.query).not.toHaveBeenCalled();
      expect(connection.end).toHaveBeenCalledOnce();
    }
  });

  it.each(['28P01', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ENOTFOUND'])('does not retry the permanent connect code %s', async code => {
    const first = client(codedError(code));
    queue(first);
    const response = await request();
    expect(response?.status).toBe(503);
    expect(driver.create).toHaveBeenCalledOnce();
    expect(first.query).not.toHaveBeenCalled();
    expect(first.end).toHaveBeenCalledOnce();
  });

  it('does not use arbitrary error text as a retry instruction or diagnostic detail', async () => {
    const first = client(new Error(`timeout expired ${SECRET}`));
    queue(first);
    expect((await request())?.status).toBe(503);
    expect(driver.create).toHaveBeenCalledOnce();
    expect(diagnostics().join('\n')).not.toContain(SECRET);
  });

  it.each(['BEGIN', 'SELECT value FROM settings WHERE key=\'privy_link\'', 'COMMIT'])
    ('never reconnects or replays session work after %s fails', async sql => {
      const connection = client(undefined, sql);
      queue(connection);
      expect((await request())?.status).toBe(503);
      expect(driver.create).toHaveBeenCalledOnce();
      expect(connection.query.mock.calls.filter(([statement]) => statement === sql)).toHaveLength(1);
      expect(connection.end).toHaveBeenCalledOnce();
    });

  it('does not repeat a logout mutation after a lost commit acknowledgement', async () => {
    const connection = client(undefined, 'COMMIT');
    queue(connection);
    const response = await request('/api/auth/logout', { method: 'POST', headers: {
      origin: SITE, 'x-mia-csrf': '1', cookie: 'mia_session=' + 'a'.repeat(64),
    } });
    expect(response?.status).toBe(503);
    expect(response?.headers.get('set-cookie')).toBeNull();
    expect(driver.create).toHaveBeenCalledOnce();
    expect(connection.query.mock.calls.filter(([sql]) => sql.startsWith('DELETE FROM sessions'))).toHaveLength(1);
    expect(diagnostics().join('\n')).toContain('"stage":"commit"');
  });

  it('clears the browser cookie after an acknowledged logout even when closing the connection fails', async () => {
    const connection = client(undefined, undefined, codedError('ECONNRESET'));
    queue(connection);
    const response = await request('/api/auth/logout', { method: 'POST', headers: {
      origin: SITE, 'x-mia-csrf': '1', cookie: 'mia_session=' + 'a'.repeat(64),
    } });
    expect(response?.status).toBe(200);
    expect(response?.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(driver.create).toHaveBeenCalledOnce();
    expect(connection.query.mock.calls.filter(([sql]) => sql.startsWith('DELETE FROM sessions'))).toHaveLength(1);
    expect(connection.query.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(1);
    const output = diagnostics().join('\n');
    expect(output).toContain('close_failed');
    expect(output).not.toContain(SECRET);
  });

  it('does not open another client when cleanup of the failed connection also fails', async () => {
    const connection = client(codedError('ETIMEDOUT'), undefined, codedError('ECONNRESET'));
    queue(connection);
    const pending = request();
    await vi.runAllTimersAsync();
    expect((await pending)?.status).toBe(503);
    expect(driver.create).toHaveBeenCalledOnce();
    const output = diagnostics().join('\n');
    expect(output).toContain('connect_timeout');
    expect(output).toContain('close_failed');
    expect(output).not.toContain(SECRET);
  });

  it('logs a failed health probe once with its correlation ID without leaking the connection error', async () => {
    const connection = client(codedError('28P01'));
    queue(connection);
    const response = await request('/api/auth/health');
    expect(response?.status).toBe(503);
    expect(await response!.json()).toMatchObject({ status: 'degraded', checks: { database: 'failed' } });
    const output = diagnostics().join('\n');
    expect(output).toContain(response!.headers.get('x-mia-request-id'));
    expect(output).toContain('health_failed');
    expect(output).toContain('connect_auth');
    expect(output).not.toContain(SECRET);
    const cached = await request('/api/auth/health');
    expect(cached?.status).toBe(503);
    expect(cached?.headers.get('x-mia-request-id')).toBe(response?.headers.get('x-mia-request-id'));
    expect(diagnostics().filter(line => line.includes('health_failed'))).toHaveLength(1);
    expect(driver.create).toHaveBeenCalledOnce();
  });

  it.each([
    [new AuthError('This Privy account is not the configured MIA owner.'), 401, 'auth_rejected'],
    [new PrivyVerificationUnavailable('Verification service unavailable.'), 503, 'privy_unavailable'],
    [new RateLimitError('Too many attempts.', 17), 429, 'rate_limited'],
  ] as const)('logs handled identity failures by class with unchanged status', async (error, status, cause) => {
    const response = await handlePrivyWalletPreview(new Request(SITE + '/api/auth/state'), async () => { throw error; });
    expect(response?.status).toBe(status);
    const output = diagnostics().join('\n');
    expect(output).toContain(cause);
    expect(output).toContain(response!.headers.get('x-mia-request-id'));
    expect(output).not.toContain(error.message);
    if (status === 429) expect(response!.headers.get('retry-after')).toBe('17');
    expect(driver.create).not.toHaveBeenCalled();
  });
});
