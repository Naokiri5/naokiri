import { expect, test } from '@playwright/test';
import type { PaperSessionSnapshot } from '../web/src/paperSessionSnapshot';

test.beforeEach(async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ contentType: 'text/css', body: '' }));
});

test('wallet-only Autopilot composes unavailable trading evidence without opening trading routes', async ({ page }) => {
  const tradingRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.hostname === '127.0.0.1' && url.pathname.startsWith('/api/') &&
      // The scheduled research-only snapshot is the one non-auth read an identity-only owner may make; it is not a trading route.
      !['/api/auth/state', '/api/auth/health', '/api/research/latest'].includes(url.pathname)) tradingRequests.push(url.pathname);
  });
  await page.route('**/api/research/latest', (route) => route.fulfill({ status: 503, json: { error: 'research_unavailable' } }));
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
  await expect(readiness.locator('dt')).toHaveText([
    'Owner access', 'Trading account', 'Runtime and protection evidence', 'FAST research', 'DEEP research',
  ]);
  await expect(readiness.locator('dd')).toHaveText([
    'Verified', 'Unavailable', 'Unavailable', 'Evidence unavailable', 'Evidence unavailable',
  ]);
  await expect(readiness.locator('time')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Paper account summary' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Research & positions' })).toHaveCount(0);
  await expect(session.getByRole('button', { name: 'Run Session' })).toBeDisabled();
  await expect(session.getByRole('button', { name: 'Close Session' })).toBeDisabled();
  await expect(session.getByRole('link', { name: 'Guardian status' })).toHaveAttribute('href', '/settings#settings-guardian');
  await expect(page.getByRole('heading', { name: 'Session timeline' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open the studio' })).toHaveAttribute('href', '/trader-joe');
  const deep = page.getByRole('group', { name: 'Intelligence view' }).getByRole('button', { name: /^DEEP\b/ });
  await deep.focus();
  await deep.press('Enter');
  await expect(deep).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Paper', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Live locked', exact: true })).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  expect(tradingRequests).toEqual([]);
});

test('legacy PAPER observations use completed checkpoints and clear on a failed status request', async ({ page }) => {
  const auth = await (await page.request.get('/api/auth/state')).json();
  const signIn = await page.request.post(auth.setup ? '/api/auth/login' : '/api/auth/setup', { data: { password: 'e2e owner passphrase' } });
  expect(signIn.ok()).toBe(true);

  const scanAt = Date.parse('2025-01-01T00:00:05Z');
  const protectionAt = Date.parse('2025-01-01T00:00:06Z');
  let shellUnavailable = false;
  await page.route('**/api/session/paper-spot', async (route) => {
    const response = await route.fetch();
    const { snapshot: _snapshot, ...legacy } = await response.json();
    await route.fulfill({ response, json: { ...legacy, canRun: true } });
  });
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
  await expect(page.getByRole('button', { name: 'Run Session' })).toBeDisabled();
  await expect(page.getByRole('region', { name: 'Paper account summary' })).toBeVisible();

  shellUnavailable = true;
  await page.getByRole('group', { name: 'Autopilot status' }).getByRole('button', { name: /^Link / }).click();
  await expect(observations.locator('dd')).toHaveText(['Unavailable', 'Unavailable', 'Unavailable']);
  await expect(observations.locator('time')).toHaveCount(0);
});

test('Autopilot retains the exact PAPER authorization while entry and protection evidence expire separately', async ({ page }) => {
  const auth = await (await page.request.get('/api/auth/state')).json();
  const signIn = await page.request.post(auth.setup ? '/api/auth/login' : '/api/auth/setup', { data: { password: 'e2e owner passphrase' } });
  expect(signIn.ok()).toBe(true);

  const observedAt = Date.now();
  await page.clock.install({ time: observedAt });
  await page.setViewportSize({ width: 375, height: 800 });
  const activityRequests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/activity') activityRequests.push(request.url());
  });
  let unavailable = false;
  const snapshot: PaperSessionSnapshot = {
    environment: 'PAPER', marketScope: 'BINANCE_SPOT', observedAt, expiresAt: observedAt + 45_000,
    readinessExpiresAt: observedAt + 4_000,
    session: { id: 'paper-spot', version: 44, fenceEpoch: 12, openedVersion: 44, startedAt: observedAt - 18_000, state: 'RUNNING' },
    runtimeGeneration: { epoch: 12, acquiredAt: observedAt - 20_000, expiresAt: observedAt + 11_000 },
    entry: { status: 'SESSION_GATE_CLEAR', reason: 'The session can evaluate candidates.' },
    protection: { status: 'CURRENT', lastCompletedAt: observedAt - 2_000, expiresAt: observedAt + 9_000, reason: 'The current generation completed a pass.' },
    reconciliation: { status: 'RECONCILED', reason: 'The PAPER account ledger reconciles.' },
    lifecycle: [{ id: 'paper-spot:44', version: 44, at: observedAt - 18_000, kind: 'OWNER_OPEN_SPOT_PAPER_SESSION', fromState: 'CLOSED', toState: 'RUNNING' }],
  };
  await page.route('**/api/session/paper-spot', (route) => unavailable
    ? route.fulfill({ status: 503, json: { error: 'Temporary session evidence failure' } })
    : route.fulfill({ json: {
      state: 'RUNNING', canRun: false, canClose: true, snapshot,
      checks: [
        { id: 'position-protection', label: 'Paper position protection', status: 'PASS', detail: 'Open stops verified.' },
        { id: 'execution-lane', label: 'Spot paper execution', status: 'PASS', detail: 'The current runtime holds the execution lease.' },
      ],
    } }));

  await page.goto('/autopilot');
  const session = page.getByRole('region', { name: 'Trading session' });
  const evidence = session.locator('dl[aria-label="Current PAPER session evidence"]');
  const timeline = page.getByRole('list', { name: 'Recorded PAPER session transitions' });
  const protectionTimestamp = evidence.getByText('Last completed pass (historical)').locator('time');
  await expect(session.getByRole('status')).toHaveText('Paper session running');
  await expect(session.locator('.mia-session-protection')).toContainText('Current');
  await session.getByText('View evidence', { exact: true }).click();
  await expect(evidence.getByText('Session checks clear')).toBeVisible();
  await expect(evidence.getByText('Current', { exact: true })).toBeVisible();
  await expect(evidence.getByText('PAPER account reconciliation')).toBeVisible();
  await expect(protectionTimestamp).toHaveAttribute('datetime', new Date(snapshot.protection.lastCompletedAt!).toISOString());
  await expect(evidence.getByText('Evidence expiry').locator('time')).toHaveAttribute('datetime', new Date(snapshot.protection.expiresAt!).toISOString());
  await expect(timeline.getByRole('listitem')).toHaveCount(1);
  await expect(timeline.getByText('Session authorized', { exact: true })).toBeVisible();
  await expect(session.getByRole('button', { name: 'Run Session' })).toBeDisabled();
  await expect(session.getByRole('button', { name: 'Close Session' })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await session.getByText('Session readiness checklist').click();
  const paperChecks = session.getByRole('list', { name: 'Binance spot paper checks' });
  const canExecute = paperChecks.getByRole('listitem').filter({ hasText: 'Spot paper execution' });
  const protectionCheck = paperChecks.getByRole('listitem').filter({ hasText: 'Paper position protection' });
  await expect(session.getByRole('list', { name: 'FAST research checks' }).getByText('Paper position protection')).toHaveCount(0);
  await expect(canExecute).toContainText('PASS');
  await expect(protectionCheck).toContainText('PASS');

  await page.clock.fastForward(4_050);
  await expect(evidence.getByText('Session checks clear')).toHaveCount(0);
  await expect(evidence.getByText('Current', { exact: true })).toBeVisible();
  await expect(canExecute).toContainText('UNVERIFIED');
  await expect(protectionCheck).toContainText('PASS');

  await page.clock.fastForward(5_000);
  await expect(evidence.getByText('Observation expired')).toBeVisible();
  await expect(session.locator('.mia-session-protection')).toContainText('Observation expired');
  await expect(protectionCheck).toContainText('UNVERIFIED');
  await expect(protectionTimestamp).toHaveCount(1);
  await expect(timeline.getByRole('listitem')).toHaveCount(1);
  await expect(session.getByRole('button', { name: 'Close Session' })).toBeEnabled();

  unavailable = true;
  await session.getByRole('button', { name: 'Refresh checks' }).click();
  await expect(session.getByRole('status')).toHaveText('Readiness unavailable');
  await expect(evidence).toHaveCount(0);
  await expect(timeline).toHaveCount(0);
  await expect(page.getByText('PAPER session timeline unavailable.')).toBeVisible();
  const accountActivity = page.getByRole('link', { name: 'Account-wide activity in Overview' });
  await expect(accountActivity).toHaveAttribute('href', '/overview#account-activity');
  expect(activityRequests).toEqual([]);
  await accountActivity.click();
  await expect(page.locator('#account-activity')).toBeFocused();
});
