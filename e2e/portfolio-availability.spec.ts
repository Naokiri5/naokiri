import { expect, test } from '@playwright/test';

test('Portfolio distinguishes loading, failed refresh, and confirmed empty positions', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const auth = await (await page.request.get('/api/auth/state')).json();
  const signIn = await page.request.post(auth.setup ? '/api/auth/login' : '/api/auth/setup', {
    data: { password: 'e2e owner passphrase' },
  });
  expect(signIn.ok()).toBe(true);

  const observedAt = Date.now();
  await page.clock.install({ time: observedAt });
  let state: 'populated' | 'unavailable' | 'malformed' | 'malformed-position' | 'empty' = 'populated';
  let releaseInitial!: () => void;
  const held = new Promise<void>(resolve => { releaseInitial = resolve; });
  await page.route('**/api/portfolio', async route => {
    const requestedState = state;
    if (requestedState === 'unavailable') {
      await route.fulfill({ status: 503, json: { error: 'Temporary portfolio failure' } });
      return;
    }
    const response = await route.fetch();
    const portfolio = await response.json();
    if (requestedState === 'empty') {
      await route.fulfill({ response, json: { ...portfolio, open: [], closed: [], equityCurve: [] } });
      return;
    }
    await held;
    await route.fulfill({ response, json: {
      ...portfolio,
      reconciliation: requestedState === 'malformed' ? { ...portfolio.reconciliation, ok: 'false' } : portfolio.reconciliation,
      account: { ...portfolio.account, equity: 9876.54, cash: 9636.54, deposits: 9800, positionsValue: 240, marksMissing: [] },
      open: requestedState === 'malformed-position' ? [null] : [{
        id: 'portfolio-availability-fixture', instrument: 'crypto:binance:PORTFOLIOUSDT', strategy: 'trend_pullback',
        qty: 2, mark: 120, entry_price: 100, stop_price: 95, initial_stop: 95, targets: { targets: [] },
        opened_at: observedAt - 60_000,
      }],
      closed: [{
        id: 'portfolio-closed-fixture', instrument: 'crypto:binance:CLOSEDUSDT', strategy: 'trend_pullback',
        closed_at: observedAt - 120_000, entry_price: 100, exit_price: 110,
        exit_reason: 'TARGET', fees: 0.20, realized_pnl: 9.80, planned_risk: 5,
      }],
    } });
  });

  const positionAction = page.getByRole('button', { name: 'Close', exact: true });
  const availabilityAlert = page.getByRole('alert').filter({ hasText: 'Portfolio data unavailable.' });
  const exposure = page.locator('section.card').filter({ has: page.getByRole('heading', { name: 'Asset exposure', exact: true }) });
  const confirmedEmpty = page.getByRole('heading', { name: 'Open positions (0)', exact: true });
  await page.goto('/smart-portfolio');
  try {
    await expect(page.getByRole('status').filter({ hasText: 'Loading portfolio' })).toBeVisible();
    await expect(confirmedEmpty).toHaveCount(0);
    await expect(page.getByText('No closed positions.', { exact: true })).toHaveCount(0);
    await expect(positionAction).toHaveCount(0);
  } finally { releaseInitial(); }

  await expect(page.getByText('$9,876.54', { exact: true })).toBeVisible();
  await expect(page.getByText('$9,636.54', { exact: true })).toBeVisible();
  await expect(exposure.getByText('PORTFOLIOUSDT', { exact: true })).toBeVisible();
  await expect(page.getByText('CLOSEDUSDT', { exact: true })).toBeVisible();
  await expect(positionAction).toBeEnabled();

  state = 'unavailable';
  await page.clock.fastForward(20_001);
  await expect(availabilityAlert).toContainText('Temporary portfolio failure');
  await expect(page.getByText('$9,876.54', { exact: true })).toHaveCount(0);
  await expect(page.getByText('$9,636.54', { exact: true })).toHaveCount(0);
  await expect(page.getByText('PORTFOLIOUSDT', { exact: true })).toHaveCount(0);
  await expect(page.getByText('CLOSEDUSDT', { exact: true })).toHaveCount(0);
  await expect(exposure.getByText('Exposure data unavailable.')).toBeVisible();
  await expect(confirmedEmpty).toHaveCount(0);
  await expect(page.getByText('No closed positions.', { exact: true })).toHaveCount(0);
  await expect(positionAction).toHaveCount(0);

  state = 'malformed';
  await page.clock.fastForward(20_001);
  await expect(availabilityAlert).toContainText('The server returned an invalid portfolio response.');
  await expect(page.getByText('$9,876.54', { exact: true })).toHaveCount(0);
  await expect(positionAction).toHaveCount(0);

  state = 'populated';
  await page.clock.fastForward(20_001);
  await expect(positionAction).toBeEnabled();

  state = 'malformed-position';
  await page.clock.fastForward(20_001);
  await expect(availabilityAlert).toContainText('The server returned an invalid portfolio response.');
  await expect(positionAction).toHaveCount(0);

  state = 'empty';
  await page.clock.fastForward(20_001);
  await expect(confirmedEmpty).toBeVisible();
  await expect(exposure.getByText('No open positions.', { exact: true })).toBeVisible();
  await expect(page.getByText('No closed positions.', { exact: true })).toBeVisible();
  await expect(availabilityAlert).toHaveCount(0);
  await expect(positionAction).toHaveCount(0);
});
