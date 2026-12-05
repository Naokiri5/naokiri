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
  await expect(page.getByRole('navigation', { name: 'Main', exact: true })).toHaveCount(0);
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

test('restores Atelier for a verified wallet-only owner without requesting trading APIs', async ({ page }) => {
  let authenticated = true;
  const unexpected: string[] = [];
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => localStorage.setItem('mia-joe-3d', 'off'));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1' && url.pathname.startsWith('/api/') &&
      !['/api/auth/state', '/api/auth/logout', '/api/auth/health'].includes(url.pathname)) unexpected.push(url.pathname);
  });
  await page.route(/https:\/\/([a-z0-9-]+\.)*(privy\.io|walletconnect\.(com|org))\//, route => route.abort());
  await page.route('**/api/auth/state', route => route.fulfill({
    json: { ...state('cmtestprivyapp00000000001'), setup: true, authenticated, scope: 'wallet-only', readiness,
      ...(authenticated ? { activeSessions: 1, sessionTtlMs: 30_000 } : {}) },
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
  await page.getByRole('button', { name: 'DEEP', exact: true }).click();
  await expect(page.getByRole('button', { name: 'DEEP', exact: true })).toHaveAttribute('aria-pressed', 'true');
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
  await expect(page.getByText('Not verified this session')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Link Google or email' })).toBeDisabled();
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
      ...(identityOnly ? { scope: 'wallet-only', readiness } : {}),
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
