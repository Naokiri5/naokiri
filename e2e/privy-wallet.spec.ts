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
  await page.route('**/api/auth/state', route => route.fulfill({
    json: state('cmtestprivyapp00000000001'),
  }));
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//,
    route => route.abort());
  await page.goto('/autopilot');
  await expect(page.getByRole('navigation', { name: 'Owner workspace' })).toHaveCount(0);
  await expect(page.getByText('MIA · Secure access')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Connect wallet with Privy|Loading Privy/ })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByText('Owner setup')).toHaveCount(0);
});

test('configured Privy methods share the existing owner sign-in screen', async ({ page }) => {
  const config = state('cmtestprivyapp00000000001');
  await page.route('**/api/auth/state', route => route.fulfill({
    json: { ...config, privy: { ...config.privy, loginMethods: ['wallet', 'email', 'google'] } },
  }));
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.goto('/app/wallet');
  await expect(page.getByRole('heading', { name: 'Sign in to MIA' })).toBeVisible();
  await expect(page.getByText('Sign in with a method linked to your MIA owner account.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue with email' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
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

test('a verified owner can navigate Atelier, refresh, and sign out using only identity APIs', async ({ page, baseURL }) => {
  let authenticated = true;
  const identityOrigin = new URL(baseURL!).origin;
  const apiRequests: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === identityOrigin && url.pathname.startsWith('/api/')) apiRequests.push(url.pathname);
  });
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/auth/state', route => route.fulfill({
    json: { ...state('cmtestprivyapp00000000001'), setup: true, authenticated, scope: 'wallet-only', readiness,
      ...(authenticated ? { activeSessions: 1, sessionTtlMs: 300_000 } : {}) },
  }));
  await page.route('**/api/auth/logout', route => {
    authenticated = false;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/app/wallet');
  await expect(page.getByRole('heading', { name: 'Wallet', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Privy linked wallets' })).toHaveCount(0);
  const navigation = page.getByRole('navigation', { name: 'Main', exact: true });
  await expect(navigation.getByRole('link')).toHaveCount(4);
  await expect(page.locator('.brand .mia-wordmark-art')).toBeVisible();
  for (const [name, path, unavailable] of [
    ['Portfolio', '/smart-portfolio', 'Portfolio data is unavailable'],
    ['Trader Joe', '/trader-joe', 'Trader Joe is unavailable'],
    ['Settings', '/settings', 'Trading settings are unavailable'],
  ]) {
    await navigation.getByRole('link', { name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    await expect(page.getByText(unavailable, { exact: true })).toBeVisible();
  }
  await page.getByRole('link', { name: 'Autopilot dashboard' }).click();
  await expect(page).toHaveURL(/\/autopilot$/);
  await expect(page.getByRole('heading', { name: 'Autopilot' })).toBeVisible();
  await expect(page.getByText('Dashboard data')).toBeVisible();
  await expect(page.getByText('Unavailable', { exact: true })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Owner access status' })).toContainText('PAPERLocked');
  await expect(page.getByRole('group', { name: 'Owner access status' })).toContainText('LIVELocked');
  await expect(page.getByRole('button', { name: 'Open command palette' })).toHaveCount(0);
  await expect(page.getByRole('searchbox', { name: 'Search assets' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Autopilot' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Connect your wallet' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Owner workspace' })).toHaveCount(0);
  await expect(navigation).toHaveCount(0);
  expect(apiRequests).toContain('/api/auth/logout');
  expect(apiRequests.filter(path => !['/api/auth/state', '/api/auth/logout'].includes(path))).toEqual([]);
});

test('the identity Atelier frame keeps V4 collapse, mobile navigation, and security locks', async ({ page, baseURL }) => {
  const identityOrigin = new URL(baseURL!).origin;
  const apiRequests: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === identityOrigin && url.pathname.startsWith('/api/')) apiRequests.push(url.pathname);
  });
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/auth/state', route => route.fulfill({
    json: { ...state('cmtestprivyapp00000000001'), setup: true, authenticated: true, scope: 'wallet-only', readiness,
      walletOwnerId: 'did:privy:test_owner_01', activeSessions: 1, sessionTtlMs: 300_000 },
  }));
  await page.goto('/autopilot');
  const frame = page.locator('.shell.mia-operator-shell');
  const navigation = page.getByRole('navigation', { name: 'Main', exact: true });
  await navigation.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(frame).toHaveClass(/collapsed/);
  await expect(page.locator('.brand .mia-mark')).toBeVisible();
  await expect(page.locator('.brand .mia-wordmark-art')).toBeHidden();
  await page.reload();
  await expect(frame).toHaveClass(/collapsed/);
  await navigation.getByRole('button', { name: 'Expand sidebar' }).click();
  await page.setViewportSize({ width: 375, height: 760 });
  await expect(navigation).toBeInViewport();
  await expect(navigation.getByRole('link')).toHaveCount(4);
  await navigation.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('link', { name: 'Security Center', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Security Center', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Link Google or email' })).toBeDisabled();
  await expect(page.getByText('Not verified this session', { exact: true })).toBeVisible();
  await expect(page.getByRole('table')).not.toContainText('Allowed');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  expect(apiRequests.filter(path => path !== '/api/auth/state')).toEqual([]);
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
