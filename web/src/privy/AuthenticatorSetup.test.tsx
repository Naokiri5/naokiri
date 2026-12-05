import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import {
  AuthenticatorSetup, beginFirstEnrollment, beginReplacement, confirmEnrollment, mfaErrorMessage, verifySession,
} from './AuthenticatorSetup';

// The workspace has no DOM test environment, so request behavior is tested through the real `api` client with a
// mocked fetch and the rendered states through static markup.
const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('window', { dispatchEvent: vi.fn() }); // api() announces 401s on window
});
afterEach(() => { fetchMock.mockReset(); vi.unstubAllGlobals(); });

function reply(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers }));
}
function lastRequest() {
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  return { url, method: init.method, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)), credentials: init.credentials };
}

describe('authenticator requests', () => {
  it('first enrollment sends begin with the setup code, then confirm with the otp, both with the CSRF header', async () => {
    fetchMock.mockImplementationOnce(() => reply({ ok: true, secret: 'JBSWY3DPEHPK3PXP', otpauth: 'otpauth://totp/MIA', expiresInSec: 600 }));
    const begun = await beginFirstEnrollment(' ABCD-EFGH-JKLM-NPQR ');
    expect(begun.secret).toBe('JBSWY3DPEHPK3PXP');
    expect(lastRequest()).toMatchObject({
      url: '/api/auth/mfa/enroll', method: 'POST', credentials: 'same-origin',
      body: { step: 'begin', enrollCode: 'ABCD-EFGH-JKLM-NPQR' },
    });
    expect(lastRequest().headers).toMatchObject({ 'content-type': 'application/json', 'x-mia-csrf': '1' });

    fetchMock.mockImplementationOnce(() => reply({ ok: true, enrolled: true }));
    await confirmEnrollment('123456');
    expect(lastRequest().body).toEqual({ step: 'confirm', otp: '123456' });
    expect(lastRequest().headers['x-mia-csrf']).toBe('1');
  });

  it('replacement begins with the current otp instead of a setup code', async () => {
    fetchMock.mockImplementationOnce(() => reply({ ok: true, secret: 'S', otpauth: 'otpauth://x', expiresInSec: 600 }));
    await beginReplacement('654321');
    expect(lastRequest().body).toEqual({ step: 'begin', otp: '654321' });
  });

  it('verify posts the otp to the verify endpoint', async () => {
    fetchMock.mockImplementationOnce(() => reply({ ok: true, verified: true }));
    await verifySession('123456');
    expect(lastRequest()).toMatchObject({ url: '/api/auth/mfa/verify', method: 'POST', body: { otp: '123456' } });
    expect(lastRequest().headers['x-mia-csrf']).toBe('1');
  });

  it('surfaces the server error message and flags rate limiting', async () => {
    fetchMock.mockImplementationOnce(() => reply({ error: 'Invalid code' }, 401));
    await expect(verifySession('000000')).rejects.toThrow('Invalid code');
    fetchMock.mockImplementationOnce(() => reply({ error: 'Rate limited' }, 429, { 'retry-after': '30' }));
    const cause = await verifySession('000000').catch((e: unknown) => e);
    expect(mfaErrorMessage(cause)).toBe('Too many attempts. Rate limited Try again in 30 seconds.');
    expect(mfaErrorMessage(new ApiError(409, 'Already enrolled'))).toBe('Already enrolled');
    expect(mfaErrorMessage('boom')).toBe('Authenticator request failed.');
  });
});

describe('Authenticator card states', () => {
  const render = (enrolled: boolean, verified: boolean) => renderToStaticMarkup(<AuthenticatorSetup enrolled={enrolled} verified={verified} />);

  it('asks for the operator setup code when not enrolled, and shows no secret', () => {
    const markup = render(false, false);
    expect(markup).toContain('Operator setup code');
    expect(markup).toContain('one-time setup code from the MIA operator');
    expect(markup).not.toContain('data-testid="mfa-secret"');
  });

  it('asks for a 6-digit code when enrolled but the session is unverified, with accessible one-time-code input', () => {
    const markup = render(true, false);
    expect(markup).toMatch(/<label[^>]*for="mia-mfa-verify"[^>]*>Authenticator code/);
    expect(markup).toContain('autoComplete="one-time-code"');
    expect(markup).toContain('inputMode="numeric"');
    expect(markup).toContain('pattern="\\d{6}"');
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Verify session<\/button>/);
    expect(markup).toContain('Replace authenticator');
  });

  it('shows the verified state without a verify form', () => {
    const markup = render(true, true);
    expect(markup).toContain('Verified for this session');
    expect(markup).not.toContain('Verify session');
    expect(markup).toContain('Replace authenticator');
  });
});
