import { afterEach, describe, expect, it, vi } from 'vitest';
import { handlePrivyWalletPreview, walletDeployment } from '../src/security/privyWalletPreview.js';

const owner = 'did:privy:owner0000000001';
const SITE = 'https://www.miaai.trade';
const production = {
  VERCEL_ENV: 'production', MIA_WALLET_PRODUCTION: '1', MIA_PUBLIC_ORIGIN: SITE,
  MIA_PRIVY_APP_ID: 'cmtestprivyapp00000000001', MIA_PRIVY_OWNER_ID: owner,
  MIA_WALLET_DATABASE_URL: 'postgresql://mia_wallet_production:fixture@ep-fixture.neon.tech/neondb?sslmode=disable',
};
const stub = (env: Record<string, string>) => { for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v); };
const at = (origin: string) => walletDeployment(new URL(origin + '/api/auth/state'));
const mutationHeaders = { origin: SITE, 'x-mia-csrf': '1', 'content-type': 'application/json', 'x-vercel-forwarded-for': '192.0.2.10' };
const cookie = 'mia_session=' + 'a'.repeat(64);

function streamedLogin(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers: mutationHeaders, body, signal, duplex: 'half' };
  return new Request(SITE + '/api/auth/privy/login', init);
}

describe('wallet sign-in deployment selection', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('serves production only on the exact canonical HTTPS origin with the production role and schema', () => {
    stub(production);
    const config = at(SITE);
    expect(config).toMatchObject({ owner, schema: 'mia_rehearsal_wallet_production', applicationName: 'mia_privy_wallet_production' });
    // A connection-string TLS downgrade is replaced by verified TLS.
    expect(new URL(config!.connectionString).searchParams.get('sslmode')).toBe('verify-full');
    expect([...new URL(config!.connectionString).searchParams.keys()]).toEqual(['sslmode']);
  });

  it('refuses every other origin in production', () => {
    stub(production);
    for (const origin of ['https://miaai.trade', 'http://www.miaai.trade', 'https://miaai-git-x.vercel.app',
      'https://www.miaai.trade.evil.example', 'https://www.miaai.trade:8443']) expect(at(origin)).toBeNull();
  });

  it('stays off unless every production condition holds', () => {
    const cases: Record<string, string>[] = [
      { MIA_WALLET_PRODUCTION: '' }, { MIA_WALLET_PRODUCTION: 'true' }, { VERCEL_ENV: 'preview' },
      { MIA_PUBLIC_ORIGIN: '' }, { MIA_PUBLIC_ORIGIN: 'http://www.miaai.trade' }, { MIA_PUBLIC_ORIGIN: SITE + '/app' },
      { MIA_PRIVY_OWNER_ID: 'not-a-privy-id' }, { MIA_PRIVY_APP_ID: '' },
      // The preview credential, a missing password or a non-Neon host never reach production.
      { MIA_WALLET_DATABASE_URL: 'postgresql://mia_wallet_preview:fixture@ep-fixture.neon.tech/neondb' },
      { MIA_WALLET_DATABASE_URL: 'postgresql://mia_wallet_production@ep-fixture.neon.tech/neondb' },
      { MIA_WALLET_DATABASE_URL: 'postgresql://mia_wallet_production:fixture@db.example.com/neondb' },
      { MIA_WALLET_DATABASE_URL: 'mysql://mia_wallet_production:fixture@ep-fixture.neon.tech/neondb' },
    ];
    for (const change of cases) {
      vi.unstubAllEnvs(); stub({ ...production, ...change });
      expect(at(SITE), JSON.stringify(change)).toBeNull();
    }
  });

  it('keeps the preview isolated: preview settings never enable production and vice versa', () => {
    stub({ ...production, VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'codex/mia-privy-wallet-preview',
      VERCEL_URL: 'miaai-fixture.vercel.app', MIA_WALLET_PREVIEW: '1',
      MIA_WALLET_PREVIEW_DATABASE_URL: 'postgresql://mia_wallet_preview:fixture@ep-fixture.neon.tech/neondb' });
    expect(at('https://miaai-fixture.vercel.app')).toMatchObject({ schema: 'mia_rehearsal_wallet_access' });
    expect(at(SITE)).toBeNull();
  });

  it('binds the Privy One rehearsal to its exact branch, Vercel hosts and isolated role', () => {
    const branch = 'codex/mia-privy-one-owner-wallets';
    const host = 'miaai-build-fixture.vercel.app';
    const alias = 'miaai-git-codex-mia-privy-one-owner-wallets-fixture.vercel.app';
    const db = 'postgresql://mia_wallet_privy_one_preview:fixture@ep-fixture.neon.tech/neondb';
    const env = { ...production, VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: branch, VERCEL_URL: host,
      VERCEL_BRANCH_URL: alias, MIA_WALLET_PREVIEW: '1', MIA_WALLET_PREVIEW_DATABASE_URL: db };
    stub(env);
    for (const name of [host, alias]) {
      expect(at('https://' + name)).toMatchObject({
        schema: 'mia_rehearsal_privy_one_preview', applicationName: 'mia_privy_one_preview',
      });
    }
    for (const origin of ['http://' + host, 'https://' + host + ':8443', SITE, 'https://nearby.vercel.app'])
      expect(at(origin)).toBeNull();
    for (const change of [
      { MIA_WALLET_PREVIEW: '0' },
      { VERCEL_GIT_COMMIT_REF: 'codex/mia-privy-one-owner-wallets-copy' },
      { VERCEL_GIT_COMMIT_REF: 'codex/mia-privy-wallet-preview' },
      { MIA_WALLET_PREVIEW_DATABASE_URL: db.replace('mia_wallet_privy_one_preview', 'mia_wallet_preview') },
      { MIA_WALLET_PREVIEW_DATABASE_URL: production.MIA_WALLET_DATABASE_URL },
    ]) {
      stub({ ...env, ...change });
      expect(at('https://' + alias)).toBeNull();
    }
    stub({ ...production, MIA_WALLET_DATABASE_URL: db });
    expect(at(SITE)).toBeNull();
  });

  it('hands routes outside the identity allowlist back to the runtime gate', async () => {
    stub(production);
    const open = vi.fn();
    for (const [path, method] of [['/api/shell', 'GET'], ['/api/orders', 'POST'], ['/api/auth/state', 'POST'],
      ['/api/auth/privy/login', 'GET'], ['/api/stream', 'GET']] as const) {
      expect(await handlePrivyWalletPreview(new Request(SITE + path, { method }), open as never)).toBeUndefined();
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('leaves production MFA gated when only the preview setting is enabled', async () => {
    stub({ ...production, MIA_WALLET_PREVIEW_MFA: '1', MIA_WALLET_PRODUCTION_MFA: '0' });
    const open = vi.fn();
    for (const path of ['/api/auth/mfa/enroll', '/api/auth/mfa/verify']) {
      const request = new Request(SITE + path, { method: 'POST', headers: { origin: SITE, 'x-mia-csrf': '1' } });
      expect(await handlePrivyWalletPreview(request, open as never)).toBeUndefined();
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('rejects a cross-site or CSRF-less production login before touching the database', async () => {
    stub(production);
    const open = vi.fn();
    const login = (headers: Record<string, string>) => handlePrivyWalletPreview(new Request(SITE + '/api/auth/privy/login', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ accessToken: 'x'.repeat(40) }),
    }), open as never);
    expect((await login({ origin: 'https://evil.example', 'x-mia-csrf': '1' }))?.status).toBe(403);
    expect((await login({ origin: SITE }))?.status).toBe(403);
    expect(open).not.toHaveBeenCalled();
  });

  it('requires same-origin CSRF before signing out other sessions', async () => {
    stub(production);
    const open = vi.fn();
    const revoke = (headers: Record<string, string>) => handlePrivyWalletPreview(new Request(SITE + '/api/auth/sessions/revoke-others', {
      method: 'POST', headers: { cookie: 'mia_session=' + 'a'.repeat(64), ...headers },
    }), open as never);
    expect((await revoke({ origin: 'https://evil.example', 'x-mia-csrf': '1' }))?.status).toBe(403);
    expect((await revoke({ origin: SITE }))?.status).toBe(403);
    expect(await handlePrivyWalletPreview(new Request(SITE + '/api/auth/sessions/revoke-others'), open as never)).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });
});

describe('wallet gateway resource limits', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('processes a complete, bounded JSON body and issues the normal session cookie', async () => {
    stub(production);
    const accessToken = 'f'.repeat(40);
    const signIn = vi.fn(async () => 'a'.repeat(64));
    const open = vi.fn(async (_config: unknown, work: (s: unknown) => Promise<unknown>) => work({ signIn }));
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"accessToken":'));
      controller.enqueue(new TextEncoder().encode(JSON.stringify(accessToken) + '}'));
      controller.close();
    } });
    const response = await handlePrivyWalletPreview(streamedLogin(stream), open as never);
    expect(response?.status).toBe(200);
    expect(response?.headers.get('set-cookie')).toContain(cookie);
    expect(signIn).toHaveBeenCalledExactlyOnceWith(accessToken, '192.0.2.10');
  });

  it('rejects an oversized body before opening a session even when source cleanup is pending', async () => {
    stub(production);
    const open = vi.fn();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(4_096));
      controller.enqueue(new Uint8Array(4_097));
    }, cancel });
    expect((await handlePrivyWalletPreview(streamedLogin(stream), open as never))?.status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it('stops waiting for an incomplete body at the total deadline', async () => {
    stub(production);
    vi.useFakeTimers();
    const open = vi.fn();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const pending = handlePrivyWalletPreview(streamedLogin(new ReadableStream<Uint8Array>({ cancel })), open as never);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await pending)?.status).toBe(408);
    expect(cancel).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it('stops reading when the request is aborted', async () => {
    stub(production);
    const open = vi.fn();
    const cancel = vi.fn();
    const abort = new AbortController();
    const pending = handlePrivyWalletPreview(streamedLogin(new ReadableStream<Uint8Array>({ cancel }), abort.signal), open as never);
    abort.abort();
    expect((await pending)?.status).toBe(408);
    expect(cancel).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it('skips the database on malformed session mutations and clears unusable logout cookies', async () => {
    stub({ ...production, MIA_WALLET_PRODUCTION_MFA: '1' });
    const open = vi.fn();
    const post = (path: string) => handlePrivyWalletPreview(new Request(SITE + path, {
      method: 'POST', headers: { ...mutationHeaders, cookie: 'mia_session=invalid' },
    }), open as never);
    for (const path of ['/api/auth/sessions/revoke-others', '/api/auth/mfa/enroll', '/api/auth/mfa/verify'])
      expect((await post(path))?.status).toBe(401);
    const logout = await post('/api/auth/logout');
    expect(logout?.status).toBe(200);
    expect(logout?.headers.get('set-cookie')).toMatch(/^mia_session=;.*Max-Age=0$/);
    expect(open).not.toHaveBeenCalled();
  });

  it('coalesces anonymous reads without sharing a verified owner session or another app binding', async () => {
    stub(production);
    let signedIn = true;
    const sessionState = vi.fn(async (token?: string) => token && signedIn
      ? { linked: true, ownerId: owner, expiresAt: 50, remainingMs: 40, activeSessions: 1, mfa: { enrolled: false, verified: false } }
      : { linked: true, expiresAt: null });
    const open = vi.fn(async (_config: unknown, work: (s: unknown) => Promise<unknown>) => work({ sessionState }));
    const state = (headers?: HeadersInit) => handlePrivyWalletPreview(new Request(SITE + '/api/auth/state', { headers }), open as never);
    const config = () => handlePrivyWalletPreview(new Request(SITE + '/api/auth/privy/config', { headers: { cookie } }), open as never);

    const [anonymous, , publicConfig] = await Promise.all([state(), state(), config()]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(sessionState).toHaveBeenCalledExactlyOnceWith(undefined, false);
    expect(anonymous?.headers.get('cache-control')).toContain('no-store');
    expect(await anonymous?.json()).toMatchObject({ setup: true, authenticated: false });
    expect(await publicConfig?.json()).not.toHaveProperty('walletOwnerId');
    expect(await (await state({ cookie }))?.json()).toMatchObject({ authenticated: true, walletOwnerId: owner });
    signedIn = false;
    expect(await (await state({ cookie }))?.json()).toMatchObject({ authenticated: false });
    expect(open).toHaveBeenCalledTimes(3);

    stub({ ...production, MIA_PRIVY_APP_ID: 'cmtestprivyapp00000000002' });
    await state();
    expect(open).toHaveBeenCalledTimes(4);
  });

  it('bounds each client and the instance, then admits new reads after the current ones finish', async () => {
    stub(production);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const sessionState = vi.fn(async () => { await held; return { linked: true, expiresAt: null }; });
    const open = vi.fn(async (_config: unknown, work: (s: unknown) => Promise<unknown>) => work({ sessionState }));
    const state = (client: string) => handlePrivyWalletPreview(new Request(SITE + '/api/auth/state', {
      headers: { cookie, 'x-vercel-forwarded-for': client },
    }), open as never);
    const pending = Array.from({ length: 3 }, () => state('192.0.2.10'));
    try {
      const clientLimited = state('192.0.2.10');
      expect(open).toHaveBeenCalledTimes(3);
      expect((await clientLimited)?.status).toBe(429);
      for (let n = 11; n <= 15; n++) pending.push(state(`192.0.2.${n}`));
      const instanceLimited = state('192.0.2.16');
      expect(open).toHaveBeenCalledTimes(8);
      const response = await instanceLimited;
      expect(response?.status).toBe(429);
      expect(response?.headers.get('retry-after')).toBe('2');
    } finally {
      release();
      await Promise.all(pending);
    }
    expect((await state('192.0.2.10'))?.status).toBe(200);
  });
});
