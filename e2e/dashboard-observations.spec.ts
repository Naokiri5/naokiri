import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const auth = await (await page.request.get('/api/auth/state')).json();
  const login = await page.request.post(auth.setup ? '/api/auth/login' : '/api/auth/setup', { data: { password: 'e2e owner passphrase' } });
  expect(login.ok()).toBe(true);
});

test('Overview distinguishes missing funding and valuation from observed zero', async ({ page }) => {
  let reading: 'missing' | 'malformed' | 'missing-marks' | 'empty' | 'partial' | 'failed' = 'missing';
  await page.route('**/api/overview', async route => {
    const state = reading;
    if (state === 'failed') return route.fulfill({ status: 503, json: { error: 'Overview snapshot unavailable' } });
    const response = await route.fetch();
    const overview = await response.json();
    expect(overview.account.account).toBe('paper-bot');
    const base = { ...overview.account, deposits: 0, openCount: 0, marksMissing: [], equity: 0, unrealizedPnl: 0 };
    const account = state === 'missing' ? null : state === 'malformed' ? { ...base, deposits: '0', marksMissing: null }
      : state === 'missing-marks' ? { ...base, openCount: 2, marksMissing: ['crypto:binance:ETHUSDT'], equity: 34567.89 }
        : base;
    const risk = { ...overview.risk, policy: { version: 1, acceptedAt: Date.now() }, limits: {
      dailyLossPct: { used: 0.1, limit: 2 }, weeklyLossPct: { used: 0.2, limit: 4 },
      drawdownPct: { used: 0.2, limit: 8 }, openRiskPct: { used: 0.5, limit: 4 },
      positions: { used: account?.openCount ?? 0, limit: 4 },
    } };
    await route.fulfill({ response, json: { ...overview, account,
      risk: state === 'partial' ? {} : risk, pipeline: state === 'partial' ? {} : overview.pipeline } });
  });
  await page.goto('/overview');
  const fundingUnavailable = page.getByText('Funding status unavailable', { exact: true });
  const marksUnavailable = page.getByText('Position marks unavailable', { exact: true });
  const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
  await expect(fundingUnavailable).toBeVisible();
  await expect(marksUnavailable).toBeVisible();

  reading = 'malformed';
  const malformed = page.waitForResponse(response => response.url().endsWith('/api/overview'));
  await refresh.click();
  await malformed;
  await expect(fundingUnavailable).toBeVisible();
  await expect(marksUnavailable).toBeVisible();

  reading = 'missing-marks';
  await refresh.click();
  await expect(page.getByText('Marks missing for 1 instrument(s)', { exact: true })).toBeVisible();
  await expect(page.getByText('$34,567.89', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Mark-derived risk readings unavailable.', { exact: true })).toBeVisible();
  for (const name of ['Daily loss', 'Weekly loss', 'Drawdown (halt)', 'Open risk'])
    await expect(page.getByRole('meter', { name, exact: true })).toHaveCount(0);
  await expect(page.getByRole('meter', { name: 'Positions', exact: true })).toHaveAttribute('aria-valuenow', '2');

  reading = 'empty';
  await refresh.click();
  await expect(page.getByRole('link', { name: 'No net paper allocation' })).toBeVisible();
  await expect(page.getByText('No open positions to mark', { exact: true })).toBeVisible();
  await expect(page.getByRole('meter', { name: 'Daily loss', exact: true })).toHaveAttribute('aria-valuenow', '0.1');

  reading = 'partial';
  await refresh.click();
  await expect(page.getByText('Risk observations unavailable.', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'No net paper allocation' })).toBeVisible();

  reading = 'failed';
  await refresh.click();
  await expect(page.getByText('Overview snapshot unavailable', { exact: false })).toBeVisible();
  await expect(fundingUnavailable).toBeVisible();
  await expect(marksUnavailable).toBeVisible();
  await expect(page.getByRole('link', { name: 'No net paper allocation' })).toHaveCount(0);
});

test('Decision record only reports an actual zero age and does not imply fresh books', async ({ page }) => {
  const base = {
    id: 'dashboard-age', asset: 'AGEUSDT', decision: 'INSUFFICIENT_DATA', finalDecision: 'REJECT', direction: 'NO_POSITION',
    market: 'crypto', venue: 'binance', regime: 'UNKNOWN', strategy: { id: 'trend_pullback', version: '1.0.0' },
    consensus: { id: 'consensus-fixture', state: 'NO_QUORUM' }, expectedCosts: {}, opportunity: { score: 0, version: 'fixture', factors: [] },
    createdAt: '2026-01-01T00:00:00.000Z', disclaimer: 'PAPER fixture', reason: 'Missing input', entryCondition: 'None', invalidation: 'None',
    takeProfit: [], supportingEvidence: [], opposingEvidence: [], riskAssessment: [], missingInformation: [], steps: [], indicators: [],
  };
  await page.route('**/api/decisions/age-*', route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    if (id === 'age-partial') return route.fulfill({ json: { report: { id, ...{ asset: base.asset } }, consensus: null } });
    if (id === 'age-legacy') return route.fulfill({ json: { report: {
      id, asset: base.asset, decision: base.decision, direction: base.direction, strategy: base.strategy,
      consensus: base.consensus, regime: base.regime, createdAt: base.createdAt,
    }, consensus: null } });
    const dataFreshness = id === 'age-missing' ? undefined : id === 'age-malformed'
      ? { status: 'OK', quoteAgeMs: 0, candleAgeMs: 1000, bookAgeMs: '0' }
      : { status: 'OK', quoteAgeMs: 0, candleAgeMs: 1000, bookAgeMs: id === 'age-subsecond' ? 125 : 1200 };
    const createdAt = id === 'age-future' ? new Date(Date.now() + 60_000).toISOString() : base.createdAt;
    return route.fulfill({ json: { report: { ...base, id, createdAt, dataFreshness }, consensus: null } });
  });

  await page.goto('/decision/age-missing');
  await expect(page.getByText('quote unavailable · book unavailable', { exact: false })).toBeVisible();
  await page.goto('/decision/age-malformed');
  await expect(page.getByText('quote 0s · book unavailable', { exact: false })).toBeVisible();
  await page.goto('/decision/age-observed');
  await expect(page.getByText('quote 0s · book 1s', { exact: false })).toBeVisible();
  await expect(page.getByText('Data freshness at decision', { exact: true })).toBeVisible();
  await page.goto('/decision/age-subsecond');
  await expect(page.getByText('quote 0s · book <1s', { exact: false })).toBeVisible();
  await page.goto('/decision/age-partial');
  await expect(page.getByText('Decision evidence unavailable.', { exact: true })).toBeVisible();
  await page.goto('/decision/age-future');
  await expect(page.getByText('Decision time unavailable', { exact: false })).toBeVisible();
  await expect(page.getByText('quote unavailable · book unavailable', { exact: false })).toBeVisible();
  await page.goto('/decision/age-legacy');
  await expect(page.getByText('Trade explanation unavailable for this record.', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'QCI consensus' }).click();
  await expect(page.getByText('No linked consensus record is available for this decision.', { exact: true })).toBeVisible();
});

test('DITAS displays controls and actual metrics only from valid PAPER observations', async ({ page }) => {
  let state: 'missing' | 'malformed' | 'wrong-label' | 'observed' | 'failed' = 'missing';
  await page.route('**/api/ditas', async route => {
    const reading = state;
    if (reading === 'failed') return route.fulfill({ status: 503, json: { error: 'DITAS observation unavailable' } });
    const response = await route.fetch();
    const ditas = await response.json();
    const controls = reading === 'missing' ? null : reading === 'malformed'
      ? { mode: 'PAPER', emergency: 'false', pausedNewOrders: false }
      : { mode: 'PAPER', emergency: false, pausedNewOrders: false };
    const emptyPaper = { label: 'PAPER', orders: 0, fills: 0, closedPositions: 0, realizedPnl: 0, fees: 0 };
    const actual = reading === 'missing' ? null : reading === 'malformed' ? { ...emptyPaper, orders: -1, fills: '0' }
      : reading === 'wrong-label' ? { ...emptyPaper, label: 'TESTNET', orders: 19, realizedPnl: 34567.89 }
      : emptyPaper;
    await route.fulfill({ response, json: { ...ditas, actual, controls } });
  });

  await page.goto('/ditas');
  const unavailable = page.getByText('Controls unavailable', { exact: true });
  const ordersLabel = page.getByText('Recorded orders', { exact: true });
  const performanceUnavailable = page.getByText('Paper performance unavailable.', { exact: true });
  await expect(unavailable).toBeVisible();
  await expect(page.getByText('Mode unavailable', { exact: true })).toBeVisible();
  await expect(performanceUnavailable).toBeVisible();
  await expect(ordersLabel).toHaveCount(0);
  await expect(page.getByText('MONITORING', { exact: true })).toHaveCount(0);

  const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
  state = 'malformed';
  const malformed = page.waitForResponse(response => response.url().endsWith('/api/ditas'));
  await refresh.click();
  await malformed;
  await expect(unavailable).toBeVisible();
  await expect(performanceUnavailable).toBeVisible();
  await expect(ordersLabel).toHaveCount(0);

  state = 'wrong-label';
  await refresh.click();
  await expect(page.getByText('Pause and emergency off', { exact: true })).toBeVisible();
  await expect(performanceUnavailable).toBeVisible();
  await expect(ordersLabel).toHaveCount(0);
  await expect(page.getByText('$34,567.89', { exact: true })).toHaveCount(0);

  state = 'observed';
  await refresh.click();
  await expect(ordersLabel.locator('+ span')).toHaveText('0');
  await expect(page.getByText('Realized PnL', { exact: true }).locator('+ span')).toHaveText('$0.00');
  state = 'failed';
  await refresh.click();
  await expect(page.getByText('DITAS observation unavailable', { exact: false })).toBeVisible();
  await expect(page.getByText('UNAVAILABLE', { exact: true })).toBeVisible();
});
