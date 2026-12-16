import { test, expect, type Page } from '@playwright/test';
import { runtimeWorkspaceAccess } from '@mia/contracts/workspace-access';

/** MIA 6.0 four-section navigation. Real pages and existing authority stay unchanged. */
const PW = 'e2e owner passphrase';
const DESTINATIONS = [
  ['Autopilot', '/autopilot'],
  ['Portfolio', '/smart-portfolio'],
  ['Trader Joe', '/trader-joe'],
  ['Settings', '/settings'],
] as const;

test.describe.configure({ mode: 'serial' });
let page: Page;
const errors: string[] = [];
async function login(p: Page) {
  await p.context().route('https://fonts.googleapis.com/**', r => r.fulfill({ contentType: 'text/css', body: '' }));
  p.on('pageerror', e => errors.push(e.message));
  p.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await p.goto('/app');
  const pw = p.locator('input[type=password]');
  await expect(pw.first()).toBeVisible();
  if (await p.getByText('Owner setup').count()) {
    await pw.nth(0).fill(PW);
    await pw.nth(1).fill(PW);
  } else {
    await pw.first().fill(PW);
  }
  await p.locator('form button').first().click();
  // The login form has its own h1; wait for the authenticated Main navigation so a pending or failed login cannot pass.
  await expect(p.getByRole('navigation', { name: 'Main' })).toBeVisible();
  const auth = await p.request.get('/api/auth/state');
  expect(auth.ok()).toBe(true);
  expect(await auth.json()).toMatchObject({ mode: 'passphrase', authenticated: true, workspaceAccess: runtimeWorkspaceAccess });
}
test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  await login(page);
});

test('exactly four main links lead to existing functional views without altering trading mode', async () => {
  await page.goto('/app');
  const sidebar = page.getByRole('navigation', { name: 'Main' });
  await expect(sidebar.getByRole('link')).toHaveCount(4);
  await expect(page.locator('.mode')).not.toHaveText(/^(CHECKING|…|UNKNOWN)$/);
  const before = await page.locator('.mode').textContent();
  for (const [name, path] of DESTINATIONS) {
    const link = sidebar.getByRole('link', { name, exact: true });
    await expect(link).toHaveAttribute('href', path);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${path.replaceAll('/', '\\/')}$`));
    await expect(page.locator('h1')).toBeVisible();
  }
  expect(await page.locator('.mode').textContent()).toBe(before);
  await expect(page.getByRole('group', { name: 'Autopilot status' }).locator('[data-seg=live]')).toHaveText(/LOCKED/);
});

test('legacy deep links stay functional and highlight the owning primary section', async () => {
  const pairs = [
    ['/terminal/BTCUSDT', 'Autopilot'],
    ['/bot', 'Autopilot'],
    ['/overview', 'Autopilot'],
    ['/joe', 'Trader Joe'],
    ['/ditas', 'Trader Joe'],
    ['/portfolio', 'Portfolio'],
    ['/history', 'Portfolio'],
    ['/risk', 'Settings'],
    ['/lab', 'Settings'],
    ['/security', 'Settings'],
  ] as const;
  const sidebar = page.getByRole('navigation', { name: 'Main' });
  for (const [path, section] of pairs) {
    await page.goto(path);
    await expect(page.locator('h1')).toBeVisible();
    await expect(sidebar.getByRole('link', { name: section, exact: true })).toHaveClass(/active/);
  }
});

test('command palette still discovers old screens and the existing risk-reducing action', async () => {
  await page.goto('/app');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await expect(page.locator('h1')).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Command' });
  const options = page.getByRole('option');
  await input.fill('ai bots');
  await expect(options.filter({ hasText: 'AI Intelligence' })).toBeVisible();
  await input.fill('profit calendar');
  await expect(options.filter({ hasText: 'Profit Calendar' })).toBeVisible();
  await input.fill('pause new');
  await expect(options.first()).toContainText('Pause new orders');
  await page.keyboard.press('Escape');
});

test('mobile navigation exposes the same four destinations and command search without overflow', async ({ browser }) => {
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await login(mobile);
  const bar = mobile.getByRole('navigation', { name: 'Main' });
  await expect(bar).toBeInViewport();
  await expect(bar.getByRole('link')).toHaveCount(4);
  for (const [name, path] of DESTINATIONS) {
    const link = bar.getByRole('link', { name, exact: true });
    await expect(link).toHaveAttribute('href', path);
  }
  await bar.getByRole('link', { name: 'Portfolio' }).click();
  await expect(mobile).toHaveURL(/\/smart-portfolio$/);
  await mobile.getByRole('button', { name: 'Open command palette' }).click();
  const palette = mobile.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  await mobile.keyboard.press('Escape');
  await expect(palette).toBeHidden();
  expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await mobile.close();
});

test('asset search supports keyboard selection beyond the first result', async () => {
  await page.route('**/api/markets/search?**', (route) => route.fulfill({ json: [
    { id: 'btc', base: 'BTC', symbol: 'BTCUSDT' },
    { id: 'eth', base: 'ETH', symbol: 'ETHUSDT' },
  ] }));
  try {
    await page.goto('/app');
    const search = page.getByRole('searchbox', { name: 'Search assets' });
    await search.fill('usdt');
    const results = page.getByRole('list', { name: 'Matching assets' });
    const eth = results.getByRole('button', { name: /ETHUSDT/ });
    await expect(eth).toBeVisible();
    await search.press('Tab');
    await page.keyboard.press('Tab');
    await expect(eth).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/terminal\/ETHUSDT$/);
    await expect(results).toBeHidden();
  } finally {
    await page.unroute('**/api/markets/search?**');
  }
});

test('asset search says when the search request fails instead of showing an empty list', async () => {
  const before = errors.length;
  await page.route('**/api/markets/search?**', (route) => route.fulfill({ status: 503, json: { error: 'unavailable' } }));
  try {
    await page.goto('/app');
    const search = page.getByRole('searchbox', { name: 'Search assets' });
    await search.fill('sol');
    await expect(page.getByRole('status').filter({ hasText: 'Asset search is unavailable right now' })).toBeVisible();
    await search.fill('');
    await expect(page.getByText('Asset search is unavailable right now')).toBeHidden();
  } finally {
    await page.unroute('**/api/markets/search?**');
    // The deliberate 503 logs a resource-load error; keep any other error for the final check.
    const added = errors.splice(before).filter((message) => !/Failed to load resource/.test(message));
    errors.push(...added);
  }
});

test('trading history requests its data once per filter change, not on every render', async () => {
  let requests = 0;
  const count = (request: { url(): string }) => { if (new URL(request.url()).pathname === '/api/history') requests += 1; };
  page.on('request', count);
  try {
    await page.goto('/history');
    await expect(page.getByRole('heading', { name: 'Trading History' })).toBeVisible();
    await page.waitForTimeout(1500);
    // The first load plus a stream-driven refresh are fine; a render loop issued over a hundred a second.
    expect(requests).toBeLessThanOrEqual(4);
    const settled = requests;
    await page.getByRole('combobox', { name: 'Period' }).selectOption('7');
    await page.waitForTimeout(1500);
    expect(requests - settled).toBeLessThanOrEqual(4);
  } finally {
    page.off('request', count);
  }
});

test('desktop sidebar collapses to standalone V4 bear emblem and keeps all destinations accessible', async () => {
  await page.goto('/app');
  const shell = page.locator('.shell.mia-operator-shell');
  const sidebar = page.getByRole('navigation', { name: 'Main' });
  const collapse = sidebar.getByRole('button', { name: 'Collapse sidebar' });
  await expect(collapse).toBeVisible();
  await expect(page.locator('.brand .mia-wordmark-art')).toBeVisible();
  await collapse.click();
  await expect(shell).toHaveClass(/collapsed/);
  await expect(page.locator('.brand .mia-mark')).toBeVisible();
  await expect(page.locator('.brand .mia-wordmark-art')).toBeHidden();
  await page.reload();
  await expect(shell).toHaveClass(/collapsed/);
  await sidebar.getByRole('link', { name: 'Portfolio', exact: true }).click();
  await expect(page).toHaveURL(/\/smart-portfolio$/);
  await sidebar.getByRole('button', { name: 'Expand sidebar' }).click();
  await expect(shell).not.toHaveClass(/collapsed/);
  await expect(page.locator('.brand .mia-wordmark-art')).toBeVisible();
});

test('no uncaught frontend errors during navigation', async () => {
  expect(errors, errors.join('\n')).toEqual([]);
});
