import { test, expect } from '@playwright/test';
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
  await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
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

test('direct Autopilot access can navigate to Wallet and sign out without requesting dashboard data or the stream', async ({ page }) => {
  let authenticated = true;
  const dashboard: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/shell' || path === '/api/stream') dashboard.push(path);
  });
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/auth/state', route => route.fulfill({
    json: { ...state('cmtestprivyapp00000000001'), setup: true, authenticated, scope: 'wallet-only', readiness,
      ...(authenticated ? { activeSessions: 1, sessionTtlMs: 30_000, mfaEnabled: false } : {}) },
  }));
  await page.route('**/api/auth/logout', route => {
    authenticated = false;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/autopilot');
  await expect(page.getByRole('heading', { name: 'Autopilot' })).toBeVisible();
  await expect(page.getByText('Dashboard data')).toBeVisible();
  await expect(page.getByText('Unavailable', { exact: true })).toBeVisible();
  await expect(page.getByText('LIVE execution')).toBeVisible();
  await page.getByRole('link', { name: 'Security Center', exact: true }).click();
  await expect(page).toHaveURL(/\/security$/);
  await expect(page.getByRole('heading', { name: 'Security Center' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out other sessions' })).toBeDisabled();
  await expect(page.getByText('Unavailable on this deployment')).toBeVisible();
  await expect(page.getByText('Linked accounts appear on the canonical MIA domain.')).toBeVisible();
  await page.getByRole('link', { name: 'Wallet', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/wallet$/);
  await expect(page.getByRole('heading', { name: 'Signed in to MIA' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Privy linked wallets' })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Autopilot dashboard' }).click();
  await expect(page).toHaveURL(/\/autopilot$/);
  await expect(page.getByRole('heading', { name: 'Autopilot' })).toBeVisible();
  await expect(page.getByText('Dashboard data')).toBeVisible();
  await expect(page.getByText('Unavailable', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Autopilot' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Owner workspace' })).toHaveCount(0);
  expect(dashboard).toEqual([]);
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
