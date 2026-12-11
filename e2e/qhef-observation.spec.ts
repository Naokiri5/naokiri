import { expect, test, type Page } from '@playwright/test';

// Synthetic telemetry exercises presentation; real local owner authentication and
// the incumbent application remain in use. No fixture is trading qualification.
function telemetry() {
  const now = Date.now();
  return {
    schemaVersion: 1, timestampEpochMs: now, slaOverallPass: true,
    stages: [{ stage: 'decision.engine', lane: 'hot', description: 'Synthetic observed decision timing',
      metric: 'p95', budgetMs: 100, count: 10, retainedSamples: 10, currentSamples: 10,
      p50Ms: 5, p95Ms: 10, p99Ms: 12, maxMs: 12, status: 'WITHIN_BUDGET',
      observationState: 'CURRENT', observedAtEpochMs: now - 100, oldestObservedAtEpochMs: now - 1000,
      ageMs: 100, observationWindowMs: 60_000, validForMs: 59_000 }],
    eventLoop: { eldP50Ms: 0, eldP95Ms: 1, eldP99Ms: 2, eldMaxMs: 3,
      eluActiveRatio: 0.2, overloaded: false, samplingMs: 10, samples: 10 },
    books: [],
    transport: { mode: 'REST_POLLING', websocketConnected: null, usedWeight1m: null,
      rateLimitCooldownUntilEpochMs: null, weightHardLimit1m: 6000, weightSoftWatermark1m: 4800 },
    limitations: ['Synthetic browser fixture; no trading certification.'],
  };
}

test.describe('QHEF observation expiry', () => {
  test.describe.configure({ mode: 'serial' });
  let page: Page;
  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage();
    await page.context().route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.goto('/app');
    const password = page.locator('input[type=password]');
    await expect(password.first()).toBeVisible();
    await password.first().fill('e2e owner passphrase');
    if (await page.getByText('Owner setup').count()) await password.nth(1).fill('e2e owner passphrase');
    await page.locator('form button').first().click();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await page.clock.install();
  });
  test.afterAll(async () => { await page?.close(); });

  test('expires a recorded healthy cohort while polling is paused', async () => {
    await page.route('**/api/telemetry/latency', route => route.fulfill({ json: telemetry() }));
    await page.goto('/qhef');
    const cockpit = page.getByRole('region', { name: 'Latency and Reliability Cockpit' });
    await expect(cockpit.getByText('OBSERVED SLA PASS', { exact: true })).toBeVisible();
    await cockpit.getByRole('combobox', { name: 'Latency polling interval' }).selectOption('0');
    await expect(cockpit.getByText('Updates paused')).toBeVisible();
    await page.clock.fastForward(61_000);
    await expect(cockpit.getByText('STALE', { exact: true })).toBeVisible();
    await expect(cockpit.locator('tbody .b-good')).toHaveCount(0);
    await expect(cockpit.getByText('OBSERVED SLA PASS', { exact: true })).toHaveCount(0);
    await page.unroute('**/api/telemetry/latency');
  });

  test('removes current healthy evidence after a failed refresh and observes recovery', async () => {
    let failed = false;
    await page.route('**/api/telemetry/latency', route => failed
      ? route.fulfill({ status: 503, json: { error: 'Synthetic telemetry unavailable' } })
      : route.fulfill({ json: telemetry() }));
    await page.goto('/qhef');
    const cockpit = page.getByRole('region', { name: 'Latency and Reliability Cockpit' });
    await expect(cockpit.getByText('OBSERVED SLA PASS', { exact: true })).toBeVisible();
    failed = true;
    await page.clock.runFor(1_500);
    await expect(cockpit.getByRole('alert')).toContainText('Synthetic telemetry unavailable');
    await expect(cockpit.locator('tbody .b-good')).toHaveCount(0);
    await expect(cockpit.getByText('OBSERVED SLA PASS', { exact: true })).toHaveCount(0);
    failed = false;
    await page.clock.runFor(1_500);
    await expect(cockpit.getByText('OBSERVED SLA PASS', { exact: true })).toBeVisible();
    await expect(cockpit.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Autopilot status' }).locator('[data-seg=live]')).toHaveText(/LOCKED/);
    await page.unroute('**/api/telemetry/latency');
  });

  test('does not promote a partial or contradictory server verdict to an aggregate pass', async () => {
    let verdict: boolean | null | undefined = null;
    await page.route('**/api/telemetry/latency', route => route.fulfill({ json: {
      ...telemetry(), slaOverallPass: verdict,
    } }));
    try {
      await page.goto('/qhef');
      const cockpit = page.getByRole('region', { name: 'Latency and Reliability Cockpit' });
      for (const nextVerdict of [null, undefined, false]) {
        verdict = nextVerdict;
        await page.clock.runFor(1_500);
        await expect(cockpit.getByText('WITHIN BUDGET', { exact: true })).toBeVisible();
        await expect(cockpit.getByText('INCOMPLETE SLA DATA', { exact: true })).toBeVisible();
        await expect(cockpit.getByText('OBSERVED SLA PASS', { exact: true })).toHaveCount(0);
      }
    } finally {
      await page.unroute('**/api/telemetry/latency');
    }
  });

  test('reset invalidates the parent summary and a delayed pre-reset response cannot restore it', async () => {
    const baseline = await (await page.request.get('/api/qhef')).json();
    const currentReport = () => { const value = telemetry(); return { ...baseline,
      timestampEpochMs: value.timestampEpochMs, budgets: value.stages,
    }; };
    let reads = 0;
    let releaseOld: (() => void) | undefined;
    let releaseCurrent: (() => void) | undefined;
    await page.route('**/api/qhef', async route => {
      const read = ++reads;
      const report = currentReport();
      if (read === 2) await new Promise<void>(resolve => { releaseOld = resolve; });
      if (read === 3) {
        await new Promise<void>(resolve => { releaseCurrent = resolve; });
        return route.fulfill({ response: await route.fetch() }); // real owner report after the real reset
      }
      return route.fulfill({ json: report });
    });
    await page.route('**/api/telemetry/latency', route => route.fulfill({ json: telemetry() }));
    try {
      await page.goto('/qhef');
      const summary = page.locator('.stat').filter({ hasText: 'Current budgets met' }).locator('.v');
      await expect(summary).toHaveText('1/1');
      await page.clock.runFor(10_100);
      await expect.poll(() => reads).toBe(2);
      const cockpit = page.getByRole('region', { name: 'Latency and Reliability Cockpit' });
      const response = page.waitForResponse(r => r.url().endsWith('/api/telemetry/latency/reset') && r.request().method() === 'POST');
      await cockpit.getByRole('button', { name: 'Reset latency telemetry' }).click();
      expect((await response).status()).toBe(200);
      await expect(summary).toHaveText('—');
      releaseOld?.();
      await expect.poll(() => reads).toBe(3);
      await expect(summary).toHaveText('—'); // the delayed prior request is still not current evidence
      const current = page.waitForResponse(r => r.url().endsWith('/api/qhef') && r.request().method() === 'GET');
      releaseCurrent?.();
      expect((await current).status()).toBe(200);
      await expect(summary).toHaveText('—');
    } finally {
      releaseOld?.(); releaseCurrent?.();
      await page.unroute('**/api/qhef');
      await page.unroute('**/api/telemetry/latency');
    }
  });
});
