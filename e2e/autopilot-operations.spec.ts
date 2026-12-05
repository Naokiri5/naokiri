import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ contentType: 'text/css', body: '' }));
});

test('wallet-only Autopilot composes unavailable trading evidence without opening trading routes', async ({ page }) => {
  const tradingRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1' && url.pathname.startsWith('/api/') &&
      !['/api/auth/state', '/api/auth/health'].includes(url.pathname)) tradingRequests.push(url.pathname);
  });
  await page.setViewportSize({ width: 375, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/api/auth/state', (route) => route.fulfill({
    json: {
      mode: 'privy', setup: true, authenticated: true, scope: 'wallet-only',
      activeSessions: 1, sessionTtlMs: 30_000,
      privy: { enabled: true, appId: 'cmtestprivyapp00000000001', linked: false, ownerConfigured: true, embeddedWallets: false, walletActions: 'LOCKED' },
      readiness: { authentication: 'ready', dashboardData: 'unavailable', paperExecution: 'locked', liveExecution: 'locked' },
    },
  }));
  await page.goto('/autopilot');
  await expect(page.getByRole('navigation', { name: 'Main', exact: true }).getByRole('link', { name: 'Autopilot' })).toHaveAttribute('aria-current', 'page');
  const session = page.getByRole('region', { name: 'Trading session' });
  const readiness = session.locator('dl[aria-label="Runtime readiness"]');
  await expect(session.getByRole('status')).toHaveText('BrainOS runtime awaiting activation');
  await expect(readiness.locator('dd')).toHaveText(['Verified', 'Unavailable', 'Unavailable', 'Unavailable']);
  await expect(readiness.locator('time')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Paper account summary' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Research & positions' })).toHaveCount(0);
  await expect(session.getByRole('button', { name: 'Run Session' })).toBeDisabled();
  await expect(session.getByRole('button', { name: 'Close Session' })).toBeDisabled();
  await expect(session.getByRole('link', { name: 'Guardian status' })).toHaveAttribute('href', '/settings#settings-guardian');
  const deep = page.getByRole('button', { name: 'DEEP', exact: true });
  await deep.focus();
  await deep.press('Enter');
  await expect(deep).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Paper', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Live locked', exact: true })).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  expect(tradingRequests).toEqual([]);
});

test('PAPER operating evidence uses completed checkpoints and clears on a failed status request', async ({ page }) => {
  const auth = await (await page.request.get('/api/auth/state')).json();
  const signIn = await page.request.post(auth.setup ? '/api/auth/login' : '/api/auth/setup', { data: { password: 'e2e owner passphrase' } });
  expect(signIn.ok()).toBe(true);

  const scanAt = Date.parse('2025-01-01T00:00:05Z');
  const protectionAt = Date.parse('2025-01-01T00:00:06Z');
  let shellUnavailable = false;
  await page.route('**/api/shell', async (route) => {
    if (shellUnavailable) return route.fulfill({ status: 503, json: { error: 'Temporary status failure' } });
    const response = await route.fetch();
    const shell = await response.json();
    await route.fulfill({ response, json: {
      ...shell,
      bot: {
        ...shell.bot,
        lastScanAt: scanAt - 1000,
        lastMonitorAt: protectionAt - 1000,
        lanes: { ...shell.bot.lanes, scan: { completedAt: scanAt }, protection: { completedAt: protectionAt } },
      },
    } });
  });
  await page.goto('/autopilot');
  const observations = page.getByRole('region', { name: 'Trading session' }).locator('dl[aria-label="Runtime observations"]');
  await expect(observations.locator('dd').first()).toHaveText(/^\d+[smhd] ago$/);
  await expect(observations.locator('time').nth(0)).toHaveAttribute('datetime', new Date(scanAt).toISOString());
  await expect(observations.locator('time').nth(1)).toHaveAttribute('datetime', new Date(protectionAt).toISOString());
  await expect(page.getByRole('region', { name: 'Paper account summary' })).toBeVisible();

  shellUnavailable = true;
  await page.getByRole('group', { name: 'Autopilot status' }).getByRole('button', { name: /^Link:/ }).click();
  await expect(observations.locator('dd')).toHaveText(['Unavailable', 'Unavailable', 'Unavailable']);
  await expect(observations.locator('time')).toHaveCount(0);
});
