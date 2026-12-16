import { test, expect } from '@playwright/test';
import { WORKSPACE_SESSION_MAX_MS, runtimeWorkspaceAccess, walletWorkspaceAccess } from '@mia/contracts/workspace-access';
const readiness = { authentication: 'ready', dashboardData: 'unavailable', paperExecution: 'locked', liveExecution: 'locked' };
const state = (appId: string | null) => ({
  mode: 'privy', setup: false, authenticated: false,
  privy: {
    enabled: !!appId, appId, linked: false,
    ownerConfigured: !!appId, embeddedWallets: false,
    walletActions: 'LOCKED',
  },
});

test('production wallet-only mode never renders the old passphrase form', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  await page.route('**/api/auth/state', route => route.fulfill({
    json: state('cmtestprivyapp00000000001'),
  }));
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//,
    route => route.abort());
  await page.goto('/autopilot');
  await expect(page).toHaveURL(/\/autopilot$/);
  await expect(page.getByRole('navigation', { name: 'Main', exact: true })).toHaveCount(0);
  await expect(page.getByText('MIA · Secure access')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Connect wallet with Privy|Loading Privy/ })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByText('Owner setup')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign in with a passkey' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('configured Privy methods share the existing owner sign-in screen', async ({ page }) => {
  const config = state('cmtestprivyapp00000000001');
  await page.route('**/api/auth/state', route => route.fulfill({
    json: { ...config, privy: { ...config.privy, loginMethods: ['wallet', 'email', 'google', 'passkey'] } },
  }));
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.goto('/app/autopilot');
  await expect(page.getByRole('heading', { name: 'Sign in to MIA' })).toBeVisible();
  await expect(page.getByText('Sign in with a method linked to your MIA owner account.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue with email' })).toBeVisible();
  await expect(page.getByText('For a wallet created by Privy, use the email or Google sign-in you originally used for MIA.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in with a passkey' })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
});

test('the standalone wallet screen reports backend downtime and retries without starting Privy', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  let calls = 0;
  await page.route('**/api/auth/state', route => {
    calls += 1;
    // The exact body the Vercel runtime gate (web/api/runtime-gate.mjs) returns for every /api request.
    return calls === 1 ? route.fulfill({ status: 503, json: { error: 'MIA is not available on this deployment yet: the trading backend has not been certified here.' } }) :
      route.fulfill({ json: state(null) });
  });
  await page.goto('/app/wallet');
  await expect(page.getByText('MIA · Secure access')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('the trading backend has not been certified here');
  await expect(page.getByRole('link', { name: 'MIA home', exact: true })).toHaveAttribute('href', '/');
  await expect(page.getByRole('button', { name: 'Connect wallet with Privy' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Back to the MIA home page' })).toHaveAttribute('href', '/');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { name: 'Privy setup required' })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  expect(calls).toBe(2);
});

test('missing Privy configuration never falls back to owner passphrase', async ({ page }) => {
  await page.route('**/api/auth/state', route => route.fulfill({ json: state(null) }));
  await page.goto('/app');
  await expect(page.getByRole('heading', { name: 'Privy setup required' })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Main', exact: true })).toHaveCount(0);
});

test('Autopilot times out a stalled session check and offers a clean retry', async ({ page }) => {
  await page.clock.install();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/auth/state', async route => {
    if (++calls === 1) {
      started.resolve();
      await release.promise;
      try { await route.abort(); } catch { /* The browser may already have canceled the timed-out request. */ }
    } else {
      await route.fulfill({ json: state('cmtestprivyapp00000000001') });
    }
  });
  try {
    await page.goto('/autopilot');
    await started.promise;
    await page.clock.fastForward(14_001);
    await expect(page.getByRole('alert')).toContainText('MIA did not respond in time');
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
    await expect(page).toHaveURL(/\/autopilot$/);
  } finally { release.resolve(); }
});

test('restores Atelier for a verified wallet-only owner without requesting trading APIs', async ({ page }) => {
  let authenticated = true;
  const unexpected: string[] = [];
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => localStorage.setItem('mia-joe-3d', 'off'));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1' && url.pathname.startsWith('/api/') &&
      !['/api/auth/state', '/api/auth/logout', '/api/auth/health', '/api/research/latest'].includes(url.pathname)) unexpected.push(url.pathname);
  });
  await page.route('**/api/research/latest', route => route.fulfill({ status: 503, json: { error: 'research_unavailable' } }));
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/auth/state', route => route.fulfill({
    json: { ...state('cmtestprivyapp00000000001'), setup: true, authenticated, scope: 'wallet-only', readiness,
      ...(authenticated ? { activeSessions: 1, sessionTtlMs: 30_000, workspaceAccess: walletWorkspaceAccess, mfaEnabled: false } : {}) },
  }));
  await page.route('**/api/auth/logout', route => {
    authenticated = false;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/app/wallet');
  const mainNav = page.getByRole('navigation', { name: 'Main', exact: true });
  await expect(mainNav.getByRole('link')).toHaveText(['Autopilot', 'Portfolio', 'Trader Joe', 'Settings']);
  await expect(page.getByRole('heading', { name: 'Wallet', exact: true })).toBeVisible();
  await expect(mainNav.getByRole('link', { name: 'Portfolio' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Privy linked wallets' })).toHaveCount(0);
  const brand = page.getByRole('link', { name: 'MIA Autopilot' }).locator('.mia-wordmark-art');
  await expect(brand).toHaveAttribute('src', '/brand/v4/wordmark-black.png');
  await page.getByRole('button', { name: 'Toggle theme' }).click();
  await expect(brand).toHaveAttribute('src', '/brand/v4/wordmark-white.png');
  await mainNav.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(mainNav.getByRole('button', { name: 'Expand sidebar' })).toBeVisible();
  const skip = page.getByRole('link', { name: 'Skip to main content' });
  await skip.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();

  await mainNav.getByRole('link', { name: 'Autopilot' }).click();
  await expect(page).toHaveURL(/\/autopilot$/);
  await expect(page.getByRole('heading', { name: 'Autopilot' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Trading session' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run Session' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Close Session' })).toBeDisabled();
  const deep = page.getByRole('group', { name: 'Intelligence view' }).getByRole('button', { name: /^DEEP\b/ });
  await deep.click();
  await expect(deep).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('link', { name: 'Guardian status', exact: true }).click();
  await expect(page.locator('#settings-guardian')).toBeFocused();

  await mainNav.getByRole('link', { name: 'Trader Joe' }).click();
  const studio = page.getByRole('region', { name: 'Trader Joe studio' });
  await expect(studio).toBeVisible();
  await expect(studio.getByRole('img', { name: 'Trader Joe at his workstation' })).toBeVisible();
  await studio.getByRole('button', { name: 'Show 3D studio' }).click();
  await expect(studio.locator('.mia-joe-canvas').or(studio.getByText('3D view unavailable on this device.'))).toBeVisible();
  await expect(page.getByText('Conversation unavailable.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Decision records' }).click();
  await expect(page.getByText('BrainOS data is unavailable on this deployment.')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 800 });
  await mainNav.getByRole('link', { name: 'Portfolio' }).click();
  await expect(page.getByRole('heading', { name: 'Smart Portfolio' })).toBeVisible();
  await expect(page.getByText('Equity data unavailable')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette.getByRole('option', { name: /pause new orders|refresh news/i })).toHaveCount(0);
  await palette.getByRole('textbox', { name: 'Command' }).fill('settings');
  await palette.getByRole('textbox', { name: 'Command' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Reduce dashboard motion' })).toBeVisible();

  await page.goto('/app/security');
  await expect(page.getByRole('heading', { name: 'Security Center' })).toBeVisible();
  await expect(mainNav.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
  // Without a returned owner id (preview), the session controls and MFA status still render.
  await expect(page.getByText('Verified by MIA')).toBeVisible();
  await expect(page.getByText('Unavailable on this deployment')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out other sessions', exact: true })).toBeVisible();
  await page.goto('/dashboard');
  await expect(page.getByRole('heading', { name: 'Autopilot' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Autopilot' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
  await expect(mainNav).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

test('Guardian shows admitted identity health and clears it on an invalid or unavailable response', async ({ page }) => {
  const checkedAt = '2026-12-05T11:10:00.000Z';
  const good = { status: 'ok', checkedAt, checks: { database: 'ok', ownerDid: true }, walletSigning: 'LOCKED', liveExecution: 'LOCKED' };
  let healthCalls = 0;
  let activeSessions = 2;
  const unexpected: string[] = [];
  await page.setViewportSize({ width: 390, height: 800 });
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/state') return route.fulfill({ json: { ...state('cmtestprivyapp00000000001'), setup: true,
      authenticated: true, scope: 'wallet-only', walletOwnerId: 'did:privy:test_owner_01', activeSessions, sessionTtlMs: 60_000 } });
    if (path === '/api/auth/health') {
      const attempt = ++healthCalls;
      if (attempt === 2) return route.fulfill({ json: { ...good, liveExecution: 'READY' } });
      if (attempt === 4) return route.fulfill({ status: 503, json: { status: 'degraded' } });
      return route.fulfill({ json: good });
    }
    if (path === '/api/auth/sessions/revoke-others') {
      expect(route.request().method()).toBe('POST');
      expect(route.request().headers()['x-mia-csrf']).toBe('1');
      activeSessions = 1;
      return route.fulfill({ json: { revoked: 1 } });
    }
    unexpected.push(path);
    return route.fulfill({ status: 503, json: { status: 'runtime_not_certified' } });
  });
  await page.goto('/settings');
  const guardian = page.locator('#settings-guardian');
  const refresh = guardian.getByRole('button', { name: 'Refresh evidence' });
  await expect(guardian.getByText('Reachable', { exact: true })).toBeVisible();
  await expect(guardian.locator('time')).toHaveAttribute('datetime', checkedAt);
  await expect(guardian.getByText('Release evidence unavailable.')).toBeVisible();
  await expect(guardian.getByRole('progressbar')).toHaveCount(0);
  await refresh.click();
  await expect(guardian.getByText('Identity gateway telemetry unavailable.')).toBeVisible();
  await expect(guardian.getByText('Reachable', { exact: true })).toHaveCount(0);
  await refresh.click();
  await expect(guardian.getByText('Reachable', { exact: true })).toBeVisible();
  await refresh.click();
  await expect(guardian.getByText('Identity gateway telemetry unavailable.')).toBeVisible();
  await expect(guardian.locator('time')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await guardian.getByRole('link', { name: 'Security Center' }).click();
  await expect(page.getByText('Verified by MIA')).toBeVisible();
  await expect(page.getByText('Unavailable on this deployment')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Link Google or email' })).toHaveCount(0);
  const revoke = page.getByRole('button', { name: 'Sign out other sessions', exact: true });
  await revoke.click();
  await expect(page.getByText('Signed out 1 other session.')).toBeVisible();
  await expect(revoke).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(unexpected).toEqual([]);
});

test('a scope downgrade closes an already open runtime command palette', async ({ page }) => {
  let identityOnly = false;
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/**', route => {
    if (new URL(route.request().url()).pathname === '/api/auth/state') return route.fulfill({ json: {
      ...state('cmtestprivyapp00000000001'), setup: true, authenticated: true, sessionTtlMs: 60_000,
      ...(identityOnly ? { scope: 'wallet-only', readiness, workspaceAccess: walletWorkspaceAccess } : { workspaceAccess: runtimeWorkspaceAccess }),
    } });
    return route.fulfill({ status: 503, json: { status: 'runtime_not_certified' } });
  });
  await page.goto('/autopilot');
  await page.getByRole('button', { name: 'Open command palette' }).click();
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  const pause = palette.getByRole('option', { name: /Pause new orders/ });
  await expect(pause).toBeVisible();
  identityOnly = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('button', { name: /Owner: VERIFIED/ })).toBeVisible();
  await expect(palette).toHaveCount(0);
  await page.getByRole('button', { name: 'Open command palette' }).click();
  await expect(pause).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Run Session' })).toBeDisabled();
});

test('unproved Privy runtime access keeps one owner shell without trading reads or actions', async ({ page }) => {
  const unexpected: string[] = [];
  let workspaceFields: Record<string, unknown> = {};
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/auth/state') return route.fulfill({ json: {
      ...state('cmtestprivyapp00000000001'), setup: true, authenticated: true, sessionTtlMs: 60_000,
      ...workspaceFields,
    } });
    // The one read an identity-only owner may make: the scheduled research-only snapshot (unavailable here).
    if (pathname !== '/api/research/latest') unexpected.push(pathname);
    return route.fulfill({ status: 503, json: { status: 'runtime_not_certified' } });
  });

  for (const fields of [
    {},
    { workspaceAccess: { ...runtimeWorkspaceAccess, paperExecution: 'LOCKED' } },
    { workspaceAccess: runtimeWorkspaceAccess, scope: 'wallet-only' },
    { workspaceAccess: runtimeWorkspaceAccess, readiness },
    { workspaceAccess: runtimeWorkspaceAccess, sessionTtlMs: undefined },
    { workspaceAccess: runtimeWorkspaceAccess, sessionTtlMs: '60000' },
    { workspaceAccess: runtimeWorkspaceAccess, sessionTtlMs: 60_000.5 },
    { workspaceAccess: runtimeWorkspaceAccess, sessionTtlMs: WORKSPACE_SESSION_MAX_MS + 1 },
  ]) {
    workspaceFields = fields;
    await page.goto('/app/dashboard');
    await expect(page.getByRole('button', { name: /Owner: VERIFIED/ })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Main', exact: true }).getByRole('link')).toHaveCount(4);
    const session = page.getByRole('region', { name: 'Trading session' });
    await expect(session).toHaveCount(1);
    await expect(session.getByRole('button', { name: 'Run Session' })).toBeDisabled();
    await expect(session.getByRole('button', { name: 'Close Session' })).toBeDisabled();
  }
  await page.getByRole('button', { name: 'Open command palette' }).click();
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  await expect(palette.getByRole('option', { name: /Pause new orders|Verify position protection/ })).toHaveCount(0);
  await page.goto('/app/risk');
  await expect(page.getByText('BrainOS data is unavailable on this deployment.')).toBeVisible();
  expect(unexpected).toEqual([]);
});

test('an unconfigured Privy app cannot open a runtime stream', async ({ page }) => {
  const runtimeRequests: string[] = [];
  const reply = state('cmtestprivyapp00000000001');
  let privy = { ...reply.privy, enabled: false };
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/auth/state') return route.fulfill({ json: {
      ...reply, privy, setup: true, authenticated: true, sessionTtlMs: 60_000, workspaceAccess: runtimeWorkspaceAccess,
    } });
    runtimeRequests.push(pathname);
    return route.fulfill({ status: 503, json: { status: 'runtime_not_certified' } });
  });
  for (const config of [
    { ...reply.privy, enabled: false }, { ...reply.privy, appId: null }, { ...reply.privy, appId: ' ' },
    { ...reply.privy, appId: 'invalid-nonempty-app-id' },
  ]) {
    privy = config;
    await page.goto('/autopilot');
    await expect(page.getByRole('heading', { name: 'Privy setup required' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Main', exact: true })).toHaveCount(0);
  }
  expect(runtimeRequests).toEqual([]);
});

test('an expired runtime reply cannot open an owner workspace', async ({ page }) => {
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const runtimeRequests: string[] = [];
  await page.clock.install();
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/**', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname !== '/api/auth/state') {
      runtimeRequests.push(pathname);
      await route.fulfill({ status: 503, json: { status: 'runtime_not_certified' } });
      return;
    }
    requested.resolve();
    await release.promise;
    await route.fulfill({ json: {
      ...state('cmtestprivyapp00000000001'), setup: true, authenticated: true,
      sessionTtlMs: 1_000, workspaceAccess: runtimeWorkspaceAccess,
    } });
  });
  try {
    await page.goto('/autopilot');
    await requested.promise;
    await page.clock.fastForward(1_100);
    release.resolve();
    await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
    await expect(page.getByText('Your MIA session ended. Sign in again.')).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Main', exact: true })).toHaveCount(0);
    expect(runtimeRequests).toEqual([]);
  } finally { release.resolve(); }
});

test('confirmed sign-out hides wallet information in both tabs when storage cannot accept a notification', async ({ page, context }) => {
  const stateCheck = Promise.withResolvers<void>();
  let authenticated = true;
  await context.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await context.route('**/api/auth/state', async route => {
    const active = authenticated;
    if (!active) await stateCheck.promise;
    await route.fulfill({ json: { ...state('cmtestprivyapp00000000001'), setup: true, authenticated: active,
      scope: 'wallet-only', readiness, ...(active ? { walletOwnerId: 'did:privy:test_owner_01', sessionTtlMs: 30_000 } : {}) } });
  });
  await context.route('**/api/auth/logout', route => {
    authenticated = false;
    return route.fulfill({ json: { ok: true } });
  });
  const second = await context.newPage();
  try {
    await page.goto('/app/wallet');
    await second.goto('/app/wallet');
    for (const tab of [page, second])
      await expect(tab.getByRole('heading', { name: 'Privy linked wallets' })).toBeVisible();
    await page.evaluate(() => {
      localStorage.setItem('mia:privy-logout-revision:cmtestprivyapp00000000001', crypto.randomUUID());
      const originalSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key === 'mia:session-change') throw new DOMException('Storage is full.', 'QuotaExceededError');
        return originalSet.call(this, key, value);
      };
    });
    const exchange = await second.evaluateHandle(async () => {
      const inFlight = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      void navigator.locks.request('mia:owner-session', () => {
        started.resolve();
        return inFlight.promise;
      });
      await started.promise;
      return { finish: inFlight.resolve };
    });
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Signing out…', exact: true })).toBeVisible();
    expect(authenticated).toBe(true);
    await exchange.evaluate(({ finish }) => finish());
    await exchange.dispose();
    for (const tab of [page, second]) {
      await expect(tab.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
      await expect(tab.getByRole('heading', { name: 'Privy linked wallets' })).toHaveCount(0);
    }
  } finally {
    stateCheck.resolve();
    await second.close();
  }
});

test('ending an owner session hides wallet details and returns to sign-in', async ({ page }) => {
  await page.clock.install({ time: new Date('2000-01-01T00:00:00Z') });
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/auth/state', route => route.fulfill({
    json: { ...state('cmtestprivyapp00000000001'), setup: true, authenticated: true, scope: 'wallet-only',
      walletOwnerId: 'did:privy:test_owner_01', sessionTtlMs: 30_000 },
  }));
  await page.goto('/app/wallet');
  await expect(page.getByRole('heading', { name: 'Privy linked wallets' })).toBeVisible();
  await page.clock.fastForward(31_000);
  await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
  await expect(page.getByText('Your MIA session ended. Sign in again.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Privy linked wallets' })).toHaveCount(0);
});

test('a busy session check hides wallet details and automatically revalidates once', async ({ page }) => {
  await page.clock.install();
  let calls = 0;
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/auth/state', route => {
    if (++calls === 2) return route.fulfill({ status: 429, headers: { 'retry-after': '2' }, json: { error: 'MIA is busy' } });
    return route.fulfill({ json: { ...state('cmtestprivyapp00000000001'), setup: true, authenticated: true,
      scope: 'wallet-only', walletOwnerId: 'did:privy:test_owner_01', sessionTtlMs: 30_000 } });
  });
  const details = page.getByRole('heading', { name: 'Privy linked wallets' });
  await page.goto('/app/wallet');
  await expect(details).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(details).toHaveCount(0);
  expect(calls).toBe(2);
  await page.clock.fastForward(2_001);
  await expect(details).toBeVisible();
  expect(calls).toBe(3);
});

test('an earlier session response cannot reopen wallet details after an unauthorized event', async ({ page }) => {
  const refresh = Promise.withResolvers<void>();
  let calls = 0;
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/auth/state', async route => {
    if (++calls > 1) await refresh.promise;
    await route.fulfill({ json: { ...state('cmtestprivyapp00000000001'), setup: true, authenticated: true,
      scope: 'wallet-only', walletOwnerId: 'did:privy:test_owner_01', sessionTtlMs: 30_000 } });
  });
  try {
    await page.goto('/app/wallet');
    await expect(page.getByRole('heading', { name: 'Privy linked wallets' })).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => calls).toBe(2);
    await page.evaluate(() => window.dispatchEvent(new Event('mia:unauthorized')));
    await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
    const response = page.waitForResponse(res => new URL(res.url()).pathname === '/api/auth/state');
    refresh.resolve();
    expect(await (await response).finished()).toBeNull();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Privy linked wallets' })).toHaveCount(0);
  } finally { refresh.resolve(); }
});

test('revocation closes the runtime event stream and a late owner reply cannot reopen it', async ({ page }) => {
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  let calls = 0;
  await page.addInitScript(() => {
    const OriginalEventSource = window.EventSource;
    window.EventSource = class extends OriginalEventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        if (new URL(this.url).pathname === '/api/stream') console.debug('test-runtime-stream-opened');
      }
      close() {
        if (new URL(this.url).pathname === '/api/stream') console.debug('test-runtime-stream-closed');
        super.close();
      }
    };
  });
  page.on('console', message => {
    if (message.text().startsWith('test-runtime-stream-')) events.push(message.text());
  });
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/**', async route => {
    if (new URL(route.request().url()).pathname !== '/api/auth/state') {
      await route.fulfill({ status: 503, json: { status: 'runtime_not_certified' } });
      return;
    }
    if (++calls > 1) {
      requested.resolve();
      await release.promise;
    }
    await route.fulfill({ json: {
      ...state('cmtestprivyapp00000000001'), setup: true, authenticated: true,
      sessionTtlMs: 60_000, workspaceAccess: runtimeWorkspaceAccess,
    } });
  });
  try {
    await page.goto('/autopilot');
    await expect.poll(() => events).toEqual(['test-runtime-stream-opened']);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await requested.promise;
    await page.evaluate(() => window.dispatchEvent(new Event('mia:unauthorized')));
    await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
    await expect.poll(() => events).toEqual(['test-runtime-stream-opened', 'test-runtime-stream-closed']);
    const response = page.waitForResponse(result => new URL(result.url()).pathname === '/api/auth/state');
    release.resolve();
    expect(await (await response).finished()).toBeNull();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByRole('navigation', { name: 'Main', exact: true })).toHaveCount(0);
    expect(events).toEqual(['test-runtime-stream-opened', 'test-runtime-stream-closed']);
  } finally { release.resolve(); }
});

test('an identity-only owner sees the latest research-only snapshot and execution stays locked', async ({ page }) => {
  const CAPTURED = '2026-06-01T12:00:00.000Z';
  const observed = { status: 'OBSERVED', result: {} };
  const unavailable = { status: 'UNAVAILABLE', reason: 'provider_unavailable' };
  let scenario: 'mixed' | 'outage' | 'stale' | 'empty' = 'mixed';
  const unexpected: string[] = [];
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => localStorage.setItem('mia-joe-3d', 'off'));
  await page.clock.setFixedTime(new Date('2026-06-01T12:05:00.000Z'));
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/auth/state') return route.fulfill({ json: {
      ...state('cmtestprivyapp00000000001'), setup: true, authenticated: true, scope: 'wallet-only', readiness,
      activeSessions: 1, sessionTtlMs: 30_000, workspaceAccess: walletWorkspaceAccess, mfaEnabled: false,
    } });
    if (pathname === '/api/research/latest') {
      const schemaVersion = 'mia.research-latest.v1';
      if (scenario === 'empty') return route.fulfill({ json: { schemaVersion, snapshot: null } });
      const stale = scenario === 'stale';
      const capturedAt = stale ? '2026-06-01T11:05:00.000Z' : CAPTURED;
      return route.fulfill({ json: {
        schemaVersion, id: '9', capturedAt, ageMs: stale ? 3_600_000 : 300_000, stale,
        snapshot: { schemaVersion: 'mia.research-snapshot.v1', capturedAt, rolloutMode: 'RESEARCH_ONLY', tradingAuthority: false,
          fast: scenario === 'outage' ? unavailable : observed, deep: stale ? observed : unavailable },
      } });
    }
    unexpected.push(pathname);
    return route.fulfill({ status: 503, json: { status: 'runtime_not_certified' } });
  });
  await page.goto('/autopilot');
  const shown = new Date(CAPTURED).toLocaleString();
  await expect(page.getByText('BrainOS research mode')).toBeVisible();
  await expect(page.getByText(`BrainOS research last updated ${shown}`, { exact: false })).toBeVisible();
  await expect(page.getByText('paper and live execution stay locked', { exact: false })).toBeVisible();
  const lanes = page.getByRole('group', { name: 'Intelligence view' });
  const fast = lanes.getByRole('button', { name: /^FAST\b/ });
  await expect(fast).toContainText('Research only · Observed');
  await expect(fast).toContainText('Checked');
  await expect(lanes.getByRole('button', { name: /^DEEP\b/ })).toContainText('Provider unavailable');
  const ribbon = page.getByRole('group', { name: 'Autopilot status' });
  await expect(ribbon.getByRole('button', { name: /^BrainOS:? UNAVAILABLE\b/ })).toBeVisible();
  await expect(ribbon.getByRole('button', { name: /^Paper:? PAPER LOCKED\b/ })).toBeVisible();
  await expect(ribbon.getByRole('button', { name: /^Live:? LOCKED\b/ })).toBeVisible();
  const summary = page.locator('dl[aria-label="Runtime readiness"]');
  const checkSummary = async (fastLabel: string, deepLabel: string) => {
    await expect(summary.getByText('FAST research', { exact: true }).locator('..').locator('dd')).toHaveText(fastLabel);
    await expect(summary.getByText('DEEP research', { exact: true }).locator('..').locator('dd')).toHaveText(deepLabel);
    await expect(page.getByRole('button', { name: 'Run Session' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Close Session' })).toBeDisabled();
    await expect(ribbon.getByRole('button', { name: /^Live:? LOCKED\b/ })).toBeVisible();
    expect(unexpected).toEqual([]);
  };
  await checkSummary('Research only · Observed', 'Provider unavailable');
  scenario = 'outage';
  await page.reload();
  await checkSummary('Provider unavailable', 'Provider unavailable');
  scenario = 'stale';
  await page.reload();
  await checkSummary('Research only · Stale', 'Research only · Stale');
  scenario = 'empty';
  const emptyRead = page.waitForResponse(res => new URL(res.url()).pathname === '/api/research/latest');
  await page.reload();
  expect((await emptyRead).status()).toBe(200);
  await checkSummary('Evidence unavailable', 'Evidence unavailable');
});
