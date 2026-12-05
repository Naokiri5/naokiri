import { afterEach, describe, expect, it, vi } from 'vitest';
import { workspaceAccessSchema } from '@mia/contracts/workspace-access';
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

  it('hands every route other than the four identity routes back to the runtime gate', async () => {
    stub(production);
    const open = vi.fn();
    for (const [path, method] of [['/api/shell', 'GET'], ['/api/orders', 'POST'], ['/api/auth/state', 'POST'],
      ['/api/auth/privy/login', 'GET'], ['/api/stream', 'GET']] as const) {
      expect(await handlePrivyWalletPreview(new Request(SITE + path, { method }), open as never)).toBeUndefined();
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

  it('reports an explicit wallet-only workspace for a verified hosted owner', async () => {
    stub(production);
    const sessions = {
      sessionState: vi.fn().mockResolvedValue({ linked: true, expiresAt: Date.now() + 60_000,
        remainingMs: 60_000, ownerId: owner, activeSessions: 1 }),
      signIn: vi.fn(), logout: vi.fn(), revokeOtherSessions: vi.fn(),
    };
    const response = await handlePrivyWalletPreview(new Request(SITE + '/api/auth/state', {
      headers: { cookie: 'mia_session=' + 'a'.repeat(64) },
    }), async (_deployment, work) => work(sessions));
    expect(response?.status).toBe(200);
    expect(response?.headers.get('cache-control')).toContain('no-store');
    const data = await response?.json();
    expect(data).toMatchObject({ authenticated: true, scope: 'wallet-only',
      readiness: { dashboardData: 'unavailable', paperExecution: 'locked', liveExecution: 'locked' } });
    expect(workspaceAccessSchema.parse(data.workspaceAccess)).toEqual({
      schemaVersion: 'mia.workspace-access.v1', scope: 'wallet-only', paperExecution: 'LOCKED', liveExecution: 'LOCKED',
    });
    sessions.sessionState.mockResolvedValue({ linked: true, expiresAt: null });
    const signedOut = await handlePrivyWalletPreview(new Request(SITE + '/api/auth/state'),
      async (_deployment, work) => work(sessions));
    expect(await signedOut?.json()).not.toHaveProperty('workspaceAccess');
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
