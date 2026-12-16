import { test, expect } from '@playwright/test';

/** Public marketing page must never require auth or expose live trading data. */
test('public landing has editorial content and authenticated terminal entry', async ({ page }) => {
  await page.addInitScript(() => {
    const firstFrame = () => {
      if (!document.querySelector('.atelier-nav a')) return void requestAnimationFrame(firstFrame);
      performance.mark('first-landing-theme-' + document.documentElement.dataset.theme);
    };
    requestAnimationFrame(firstFrame);
  });
  await page.goto('/');
  await page.waitForFunction(() => performance.getEntriesByName('first-landing-theme-light').length === 1);
  await expect(page.getByRole('heading', { level: 1, name: /Trading reimagined for the age of intelligence/i })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Landing navigation' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Enter MIA' }).first()).toHaveAttribute('href', '/autopilot');
  for (const id of ['philosophy', 'engine', 'architecture', 'strategy', 'autopilot', 'joe', 'preview', 'guardian', 'roadmap']) {
    await expect(page.locator('#' + id)).toHaveCount(1);
  }
  await expect(page.getByText(/Live execution remains locked/i).first()).toBeVisible();
  await page.getByRole('link', { name: 'Explore Intelligence' }).click();
  await expect(page).toHaveURL(/#engine$/);
});

test('mode previews, strategy stages, and Joe examples are interactive and illustrative', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^DEEP\s*Strategy architect$/ }).click();
  await expect(page.getByRole('button', { name: /^DEEP\s*Strategy architect$/ })).toHaveAttribute('aria-pressed', 'true');
  const comparison = page.getByRole('group', { name: 'Intelligence comparison' });
  await expect(comparison.getByRole('button', { name: 'DEEP' })).toHaveAttribute('aria-pressed', 'true');
  await comparison.getByRole('button', { name: 'FAST' }).click();
  await expect(page.getByText('Illustrative discovery radar')).toBeVisible();
  await page.getByRole('group', { name: 'Strategy reconstruction stages' }).getByRole('button', { name: 'Risk analysis' }).click();
  await expect(page.getByText(/lower band identifies/)).toBeVisible();
  await page.getByRole('button', { name: 'How does Paper work?' }).click();
  await expect(page.getByText('Example conversation')).toBeVisible();
  await expect(page.getByText(/simulated allocation and records simulated fills/)).toBeVisible();
});

test('public landing has no overflow on mobile and menu opens with keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const menu = page.getByRole('button', { name: 'Open menu' });
  await menu.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('navigation', { name: 'Mobile landing navigation' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('navigation', { name: 'Mobile landing navigation' })).toHaveCount(0);
  await expect(menu).toBeFocused();
  // The soft-white Atelier theme is the default; an explicit dark choice persists across reloads.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('public page does not depend on authenticated API data', async ({ page }) => {
  const calls: string[] = [];
  await page.route('**/api/**', route => { calls.push(route.request().url()); return route.abort(); });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(calls).toEqual([]);
});

test('motion preference is honored and can be saved', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.locator('.atelier-hero-mia')).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByRole('button', { name: 'Reduce motion' }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Reduce motion' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.atelier-hero-mia')).toHaveCSS('animation-name', 'none');
  // The BrainOS core renders still frames when motion is reduced.
  await expect(page.locator('.atelier-core')).toHaveAttribute('data-motion', 'off');
});

test('V4 brand assets switch natively between Daylight black and Midnight white variants with clean HTML head metadata', async ({ page }) => {
  await page.goto('/');
  expect(await page.evaluate(() => {
    const stray = Array.from(document.body.childNodes).filter(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim());
    return {
      strayCount: stray.length,
      faviconSvg: document.head.querySelector('link[rel="icon"][type="image/svg+xml"]')?.getAttribute('href'),
      manifest: document.head.querySelector('link[rel="manifest"]')?.getAttribute('href'),
      ogImage: document.head.querySelector('meta[property="og:image"]')?.getAttribute('content'),
    };
  })).toEqual({
    strayCount: 0,
    faviconSvg: '/brand/v4/favicon.svg',
    manifest: '/brand/v4/manifest.webmanifest',
    ogImage: '/brand/v4/social.png',
  });
  const brandImages = page.locator('img.mia-brand-v4');
  const imagesLoaded = (variant: 'black' | 'white') => brandImages.evaluateAll((images, suffix) =>
    images.length >= 4 && images.every((element) => {
      const image = element as HTMLImageElement;
      return image.complete && image.naturalWidth > 0 && image.getAttribute('src')?.includes(suffix);
    }), `-${variant}.`);

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect.poll(() => imagesLoaded('black')).toBe(true);

  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => imagesLoaded('white')).toBe(true);
});
