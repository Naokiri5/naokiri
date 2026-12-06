import { expect, test } from '@playwright/test';

test('Academy runs and reopens a saved strategy comparison', async ({ page }) => {
  await page.context().route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const auth = await page.request.get('/api/auth/state');
  const state = await auth.json();
  const signIn = await page.request.post(state.setup ? '/api/auth/login' : '/api/auth/setup', { data: { password: 'e2e owner passphrase' } });
  expect(signIn.status()).toBe(200);

  await page.goto('/academy');
  await page.getByRole('tab', { name: 'Research lab' }).click();
  await page.getByLabel('Experiment', { exact: true }).selectOption('strategy_comparison');
  await page.getByLabel('Symbol', { exact: true }).fill('TESTUSDT');
  await page.getByLabel('Bars', { exact: true }).fill('1500');
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/academy/strategy-comparison') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Compare strategies', exact: true }).click(),
  ]);
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual({ symbol: 'TESTUSDT', interval: '1h', bars: 1500 });

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Strategy comparison · TESTUSDT 1h' })).toBeVisible();
  await expect(dialog.getByText('integrity VERIFIED', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Rerun request', exact: true })).toBeVisible();
  await expect(dialog.getByText(/1,500 closed bars.*Stored history/)).toBeVisible();
  const results = dialog.getByRole('table', { name: 'Out-of-sample strategy results' });
  await expect(results.locator('tbody tr')).toHaveCount(3);

  await page.reload();
  await page.getByRole('tab', { name: 'Research lab' }).click();
  await page.getByRole('button', { name: 'Open experiment Strategy comparison', exact: true }).click();
  await expect(results.locator('tbody tr')).toHaveCount(3);
  await results.getByRole('button', { name: 'trend pullback', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'strategy_walkforward · TESTUSDT 1h' })).toBeVisible();
  await expect(dialog.getByText('integrity VERIFIED', { exact: true })).toBeVisible();
});
