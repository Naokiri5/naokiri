import { expect, test } from '@playwright/test';
import type { PaperSessionSnapshot } from '../web/src/paperSessionSnapshot';

test.beforeEach(async ({ page }) => {
  const auth = await (await page.request.get('/api/auth/state')).json();
  const signIn = await page.request.post(auth.setup ? '/api/auth/login' : '/api/auth/setup', { data: { password: 'e2e owner passphrase' } });
  expect(signIn.ok()).toBe(true);
  await page.addInitScript(() => localStorage.setItem('mia-joe-3d', 'off'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test('a failed Trader Joe scene chunk keeps the still, workspace links, and chat available', async ({ page }) => {
  let blockedChunks = 0;
  await page.route(/\/assets\/TraderJoeScene-[^/]+\.js$/, (route) => {
    blockedChunks++;
    return route.abort('failed');
  });
  await page.goto('/trader-joe');
  const studio = page.getByRole('region', { name: 'Trader Joe studio' });
  await studio.getByRole('button', { name: 'Show 3D studio' }).click();
  await expect(studio.getByRole('alert')).toHaveText('The 3D studio is unavailable.');
  expect(blockedChunks).toBeGreaterThan(0);
  await expect(studio.getByRole('link', { name: 'Session readiness' })).toHaveAttribute('href', '/autopilot');
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled();
  await expect(page.getByText('The sign-in interface could not start')).toHaveCount(0);
  await studio.getByRole('button', { name: 'Retry 3D' }).click();
  await expect(studio.getByRole('button', { name: 'Use still image' })).toBeFocused();
  await studio.getByRole('button', { name: 'Use still image' }).click();
  await expect(studio.getByRole('alert')).toHaveCount(0);
});

test('a malformed conversation can recover locally while Joe still answers', async ({ page }) => {
  const reply = 'Paper account evidence is available.';
  const releaseHistory = Promise.withResolvers<void>();
  let sent = false;
  let postSendReadHeld = false;
  let historyAvailable = false;
  await page.route('**/api/joe', async (route) => {
    if (route.request().method() === 'POST') {
      sent = true;
      return route.fulfill({ json: { reply, mode: 'COMMAND', toolsUsed: [] } });
    }
    if (sent && !postSendReadHeld) {
      postSendReadHeld = true;
      await releaseHistory.promise;
    }
    return route.fulfill({ json: { llm: false, model: 'fixture', history: historyAvailable ? [
      { id: 1, ts: 1_800_000_000_000, role: 'assistant', content: 'Verified recorded history.' },
      { id: 2, ts: 1_800_000_000_010, role: 'user', content: 'portfolio' },
      { id: 3, ts: 1_800_000_000_020, role: 'assistant', content: reply },
    ] : { invalid: true } } });
  });
  await page.goto('/trader-joe');
  await expect(page.getByRole('alert').filter({ hasText: 'Conversation history could not be verified.' })).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Message' });
  const send = page.getByRole('button', { name: 'Send', exact: true });
  const refresh = page.getByRole('button', { name: 'Refresh conversation' });
  await input.fill('portfolio');
  await send.click();
  const conversation = page.getByRole('log', { name: 'Trader Joe conversation' });
  try {
    await expect.poll(() => postSendReadHeld).toBe(true);
    await expect(refresh).toBeDisabled();
    await expect(conversation.getByText(reply)).toBeVisible();
    await expect(input).toBeEditable();
    await input.fill('risk');
    await expect(send).toBeEnabled();
  } finally {
    releaseHistory.resolve();
  }

  await expect(refresh).toBeEnabled();
  historyAvailable = true;
  await refresh.click();
  await expect(conversation.getByText('Verified recorded history.')).toBeVisible();
  await expect(conversation.getByText(reply)).toHaveCount(1);
  await expect(conversation.getByText('Joe · Latest reply')).toHaveCount(0);
  await expect(input).toHaveValue('risk');
  await expect(refresh).toHaveCount(0);
});

test('Joe expires canonical protection independently of the closing session', async ({ page }) => {
  const observedAt = Date.now();
  await page.clock.install({ time: observedAt });
  let blocked = false;
  await page.route('**/api/session/paper-spot', (route) => {
    const snapshot: PaperSessionSnapshot = {
      environment: 'PAPER', marketScope: 'BINANCE_SPOT', observedAt, expiresAt: observedAt + 30_000, readinessExpiresAt: null,
      session: { id: 'paper-spot', version: 12, fenceEpoch: 5, openedVersion: 11, startedAt: observedAt - 17_000, state: 'CLOSING_DRAINING_ENTRIES' },
      runtimeGeneration: { epoch: 5, acquiredAt: observedAt - 20_000, expiresAt: observedAt + 10_000 },
      entry: { status: 'BLOCKED', reason: 'The owner requested a close.' },
      protection: { status: blocked ? 'BLOCKED' : 'CURRENT', lastCompletedAt: observedAt - 1_000,
        expiresAt: blocked ? null : observedAt + 4_000, reason: blocked ? 'A position needs attention.' : 'The current runtime completed a pass.' },
      reconciliation: { status: 'RECONCILED', reason: 'The PAPER account reconciles.' }, lifecycle: [],
    };
    return route.fulfill({ json: { state: snapshot.session!.state, canRun: false, canClose: false, checks: [], snapshot } });
  });
  await page.goto('/trader-joe');
  const protection = page.getByRole('group', { name: 'Position protection' });
  await expect(protection.getByText('Current', { exact: true })).toBeVisible();
  await page.clock.fastForward(4_100);
  await expect(protection.getByText('Observation expired', { exact: true })).toBeVisible();
  await expect(protection.locator('time')).toHaveAttribute('datetime', new Date(observedAt - 1_000).toISOString());
  blocked = true;
  await page.reload();
  await expect(protection.getByText('Unprotected exposure', { exact: true })).toBeVisible();
  await expect(protection.getByText('Current', { exact: true })).toHaveCount(0);
  await expect(protection.getByText('A position needs attention.')).toBeVisible();
});

test('PAPER review requires an explicit click and stays outside the conversation', async ({ page }) => {
  await page.route('**/api/shell', async (route) => {
    const response = await route.fetch();
    const shell = await response.json();
    await route.fulfill({ response, json: { ...shell, mode: 'PAPER', display: 'PAPER', offline: false, liveAllowed: false,
      control: { ...shell.control, mode: 'PAPER', pausedNewOrders: false, emergency: false } } });
  });
  await page.route('**/api/joe', (route) => route.fulfill({ json: { llm: false, history: [], paperReview: true } }));
  const calls: unknown[] = [];
  const release = Promise.withResolvers<void>();
  await page.route('**/api/joe/paper-review', async (route) => {
    const req = route.request();
    calls.push([req.method(), req.headers()['x-mia-csrf'], req.postDataJSON()]);
    await release.promise;
    await route.fulfill({ json: { source: 'OPENAI', reply: '<b>Historical sample</b>', asOf: 1_800_000_000_000 } });
  });
  await page.goto('/trader-joe');
  const panel = page.getByRole('region', { name: 'PAPER decision review' });
  await expect(panel).toContainText('may use API credits');
  expect(calls).toEqual([]);
  const button = panel.getByRole('button');
  try {
    await button.click();
    await expect(button).toBeDisabled();
    await expect.poll(() => calls.length).toBe(1);
  } finally {
    release.resolve();
  }
  await expect(panel).toContainText('OpenAI · Advisory only');
  await expect(panel).toContainText('<b>Historical sample</b>');
  await expect(page.getByRole('log', { name: 'Trader Joe conversation' })).not.toContainText('Historical sample');
  expect(calls).toEqual([['POST', '1', { confirm: true }]]);
});
