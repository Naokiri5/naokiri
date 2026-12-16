import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Page } from '@playwright/test';

/** Automated WCAG 2 A/AA checks on the public page and the four main sections. Blocks on serious and critical findings. */
const PW = 'e2e owner passphrase';
const SECTIONS = ['/autopilot', '/smart-portfolio', '/trader-joe', '/settings'] as const;
const BLOCKING = new Set(['serious', 'critical']);

async function blockingViolations(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return result.violations
    .filter(v => BLOCKING.has(v.impact ?? ''))
    .map(v => `${v.impact} ${v.id}: ${v.help} -> ${v.nodes.slice(0, 3).map(n => n.target.join(' ')).join(' | ')}`);
}

async function login(page: Page) {
  await page.context().route('https://fonts.googleapis.com/**', r => r.fulfill({ contentType: 'text/css', body: '' }));
  await page.goto('/app');
  const pw = page.locator('input[type=password]');
  await expect(pw.first()).toBeVisible();
  if (await page.getByText('Owner setup').count()) {
    await pw.nth(0).fill(PW);
    await pw.nth(1).fill(PW);
  } else {
    await pw.first().fill(PW);
  }
  await page.locator('form button').first().click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
}

test('public landing has no serious or critical WCAG violations', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);
});

test('main sections have no serious or critical WCAG violations', async ({ page }) => {
  await login(page);
  const findings: string[] = [];
  for (const path of SECTIONS) {
    await page.goto(path);
    await expect(page.locator('h1')).toBeVisible();
    for (const line of await blockingViolations(page)) findings.push(`${path} ${line}`);
  }
  expect(findings).toEqual([]);
});
