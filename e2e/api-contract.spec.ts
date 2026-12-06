import { test, expect } from '@playwright/test';

test('a successful HTTP status on a non-JSON API fallback is still a visible connection failure', async ({ page }) => {
  await page.route('**/api/auth/state', route => route.fulfill({
    status: 200, contentType: 'text/html', body: '<html><body>MIA is in maintenance</body></html>',
  }));
  await page.goto('/app/wallet');
  await expect(page.getByRole('heading', { name: 'Unable to connect to MIA' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('invalid JSON response');
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect wallet with Privy' })).toHaveCount(0);
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
});
