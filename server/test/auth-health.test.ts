import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHealthTick } from '../src/security/authHealth.js';
import { _resetAuthHealthCache, handlePrivyWalletPreview } from '../src/security/privyWalletPreview.js';

const SITE = 'https://www.miaai.trade';
const owner = 'did:privy:owner0000000001';
const production = {
  VERCEL_ENV: 'production', MIA_WALLET_PRODUCTION: '1', MIA_PUBLIC_ORIGIN: SITE,
  MIA_PRIVY_APP_ID: 'cmtestprivyapp00000000001', MIA_PRIVY_OWNER_ID: owner,
  MIA_WALLET_DATABASE_URL: 'postgresql://mia_wallet_production:fixture-secret@ep-fixture.neon.tech/neondb',
};
const stub = (env: Record<string, string>) => { for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v); };
const health = (open: unknown, site = SITE) => handlePrivyWalletPreview(new Request(site + '/api/auth/health'), open as never);

describe('auth health tick', () => {
  beforeEach(() => _resetAuthHealthCache());
  afterEach(() => vi.unstubAllEnvs());

  it('reports ok with a reachable database and never leaks the owner, credentials or session data', async () => {
    stub(production);
    const sessionState = vi.fn(async () => ({ linked: true, expiresAt: null }));
    const open = vi.fn(async (_config: unknown, work: (s: unknown) => Promise<unknown>) => work({ sessionState }));
    const reply = await health(open);
    expect(reply?.status).toBe(200);
    const text = await reply!.text();
    const body = JSON.parse(text);
    expect(body).toMatchObject({ status: 'ok', walletSigning: 'LOCKED', liveExecution: 'LOCKED',
      checks: { privyAppId: true, loginMethods: true, ownerDid: true, publicOrigin: true, embeddedWalletsOff: true, database: 'ok' } });
    expect(sessionState).toHaveBeenCalledWith(undefined);
    for (const secret of [owner, 'fixture-secret', 'mia_wallet_production', 'neon.tech']) expect(text).not.toContain(secret);
    expect(reply!.headers.get('cache-control')).toContain('no-store');
  });

  it('reports degraded with 503 when the database probe fails', async () => {
    stub(production);
    const open = vi.fn(async () => { throw new Error('connection refused: postgresql://secret'); });
    const reply = await health(open);
    expect(reply?.status).toBe(503);
    const text = await reply!.text();
    expect(JSON.parse(text)).toMatchObject({ status: 'degraded', checks: { database: 'failed' } });
    expect(text).not.toContain('secret');
  });

  it('does not treat a reachable schema with a missing or mismatched owner binding as healthy', async () => {
    stub(production);
    const open = vi.fn(async (_c: unknown, work: (s: unknown) => Promise<unknown>) =>
      work({ sessionState: async () => ({ linked: false }) }));
    const reply = await health(open);
    expect(reply?.status).toBe(503);
    expect(await reply!.json()).toMatchObject({ status: 'degraded', checks: { database: 'failed' } });
  });

  it('does not serve or cache a health result on an unapproved host', async () => {
    stub(production);
    const open = vi.fn(async (_c: unknown, work: (s: unknown) => Promise<unknown>) =>
      work({ sessionState: async () => ({ linked: true }) }));
    expect(await handlePrivyWalletPreview(new Request('https://miaai-fixture.vercel.app/api/auth/health'), open as never)).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
    expect((await health(open))?.status).toBe(200);
  });

  it('reports not_configured without touching the database when the production switch is off', async () => {
    stub({ ...production, MIA_WALLET_PRODUCTION: '0' });
    const open = vi.fn();
    const reply = await health(open);
    expect(reply?.status).toBe(503);
    expect((await reply!.json()).status).toBe('not_configured');
    expect(open).not.toHaveBeenCalled();
  });

  it('bounds database probes from anonymous callers with a per-instance cache', async () => {
    stub(production);
    const open = vi.fn(async (_c: unknown, work: (s: unknown) => Promise<unknown>) => work({ sessionState: async () => ({ linked: true }) }));
    await Promise.all([health(open), health(open), health(open)]);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('keeps health across canonical and inactive origins isolated (canonical first: %s)', async canonicalFirst => {
    stub(production);
    const open = vi.fn(async (_c: unknown, work: (s: unknown) => Promise<unknown>) => work({ sessionState: async () => ({ linked: true }) }));
    for (const canonical of [canonicalFirst, !canonicalFirst]) {
      const reply = await health(open, canonical ? SITE : 'https://fixture.vercel.app');
      // An unapproved host is not answered at all (see the unapproved-host test above).
      if (!canonical) { expect(reply).toBeUndefined(); continue; }
      expect(reply?.status).toBe(200);
      expect(await reply!.json()).toMatchObject({ status: 'ok', checks: { database: 'ok' } });
    }
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('flags embedded wallets being switched on as degraded', async () => {
    stub({ ...production, MIA_PRIVY_EMBEDDED_WALLETS: '1' });
    const result = await authHealthTick(async () => {});
    expect(result.status).toBe('degraded');
    expect(result.checks.embeddedWalletsOff).toBe(false);
  });

  it('only answers GET', async () => {
    stub(production);
    const open = vi.fn();
    expect(await handlePrivyWalletPreview(new Request(SITE + '/api/auth/health', { method: 'POST' }), open as never)).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });
});
