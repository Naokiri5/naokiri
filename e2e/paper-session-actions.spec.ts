import { expect, test, type Locator, type Page } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PaperSessionSnapshot } from '../web/src/paperSessionSnapshot';

const sessionPath = '**/api/session/paper-spot';
const ownerPassphrase = 'e2e owner passphrase';

async function signIn(page: Page) {
  const auth = await (await page.request.get('/api/auth/state')).json();
  const response = await page.request.post(auth.setup ? '/api/auth/login' : '/api/auth/setup', { data: { password: ownerPassphrase } });
  expect(response.ok()).toBe(true);
}

function sessionFixture(session: PaperSessionSnapshot['session'], lifecycle: PaperSessionSnapshot['lifecycle'] = []) {
  const observedAt = Date.now();
  const expiry = observedAt + 45_000;
  const state = session?.state ?? 'CLOSED';
  const snapshot: PaperSessionSnapshot = {
    environment: 'PAPER', marketScope: 'BINANCE_SPOT', observedAt, expiresAt: expiry, readinessExpiresAt: expiry,
    session, lifecycle, runtimeGeneration: { epoch: 8, acquiredAt: observedAt - 15_000, expiresAt: expiry },
    entry: { status: 'BLOCKED', reason: 'Review the recorded PAPER session.' },
    protection: { status: 'CURRENT', lastCompletedAt: observedAt - 10, expiresAt: expiry, reason: 'A current protection pass is recorded.' },
    reconciliation: { status: 'RECONCILED', reason: 'The PAPER account ledger reconciles.' },
  };
  return { state, snapshot, canRun: state === 'CLOSED', canClose: state !== 'CLOSED', checks: [],
    authorization: { maxCapital: 1_000, minDurationHours: 1, maxDurationHours: 720 } };
}

async function openAuthorization(page: Page, session: Locator, password = ownerPassphrase, capital = '100') {
  await session.getByRole('button', { name: 'Run Session' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Authorized capital (USD)').fill(capital);
  await dialog.getByLabel('Owner passphrase for step-up authentication').fill(password);
  return dialog.getByRole('button', { name: /Swipe to authorize: swipe right, or press Enter/ });
}

test('the owner runs, protects and closes PAPER using the real browser and backend', async ({ page, request }, testInfo) => {
  const directory = mkdtempSync(join(tmpdir(), 'mia-owner-paper-browser-'));
  const password = 'isolated paper browser owner';
  const runtime = fork(join(__dirname, 'owner-paper-runtime.mts'), [], {
    execArgv: ['--import', 'tsx'],
    env: { PATH: process.env.PATH, TZ: 'UTC', MIA_DATA_DIR: directory, MIA_OFFLINE: '1', MIA_AUTH_MODE: 'passphrase', MIA_LOG: 'warn' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const stopped = once(runtime, 'exit');
  const reply = async (command?: 'enter' | 'protect') => {
    const next = once(runtime, 'message', { signal: AbortSignal.timeout(15_000) });
    if (command) runtime.send(command);
    const [message] = await next;
    expect(message.error).toBeUndefined();
    return message;
  };
  try {
    const { port } = await reply();
    const origin = `http://127.0.0.1:${port}`;
    expect((await request.get(`${origin}/api/session/paper-spot`)).status()).toBe(401);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${origin}/autopilot`);
    await page.getByLabel('Passphrase', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    const session = page.getByRole('region', { name: 'Trading session' });
    const swipe = await openAuthorization(page, session, password, '5000');
    const run = page.waitForResponse(`${origin}/api/session/paper-spot/run`);
    await swipe.press('Enter');
    expect(await (await run).json()).toEqual({ state: 'RUNNING' });
    await expect(session.getByText('Paper session running', { exact: true })).toBeVisible();
    const { snapshot: { session: opening } } = await (await page.request.get(`${origin}/api/session/paper-spot`)).json();
    expect(opening).toMatchObject({ id: expect.any(String), openedVersion: expect.any(Number), fenceEpoch: expect.any(Number) });
    const { positionId } = await reply('enter');
    expect(typeof positionId).toBe('string');
    await page.reload();
    const operations = page.getByRole('region', { name: 'What MIA is doing', exact: true });
    await expect(operations.getByText('Entry · ETHUSDT', { exact: true })).toBeVisible();
    await expect(operations.getByRole('link', { name: 'Opening decision evidence' })).toHaveAttribute('href', /^\/decision\//);
    const entered = await (await page.request.get(`${origin}/api/session/paper-spot`)).json();
    expect(entered.snapshot.operations.execution).toMatchObject({ status: 'RECORDED', records: [
      { positionId, side: 'BUY', closed: false },
    ] });

    const close = page.waitForResponse(`${origin}/api/session/paper-spot/close`);
    await session.getByRole('button', { name: 'Close Session' }).click();
    expect(await (await close).json()).toEqual({ state: 'CLOSING_DRAINING_ENTRIES' });
    await expect(session.getByText('Paper session closing', { exact: true })).toBeVisible();
    expect(await reply('protect')).toEqual({ protected: true });
    await page.reload();
    await expect(session.getByText('Paper session closed', { exact: true })).toBeVisible();
    await expect(page.getByText('Session closed after reconciliation', { exact: true })).toBeVisible();
    await expect(operations.getByText('Exit · ETHUSDT', { exact: true })).toBeVisible();
    await expect(operations.getByText('Entry · ETHUSDT', { exact: true })).toBeVisible();
    await expect(operations).toContainText('Position closed at this fill');
    await operations.getByRole('heading', { name: 'What MIA is doing', exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('session-operations-mobile.png') });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await operations.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('session-operations-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });

    const chain = await page.request.get(`${origin}/api/ditas/trade-outcomes/${positionId}/chain`);
    expect(chain.ok()).toBe(true);
    const evidence = await chain.json();
    expect(evidence).toMatchObject({
      complete: true, position: { status: 'CLOSED', exitReason: 'STOP' },
      session: { sessionId: opening.id, sessionVersion: opening.openedVersion, fencingEpoch: opening.fenceEpoch },
      settledOutcome: { settlement: 'VERIFIED', hashVerified: true },
    });
    expect(evidence.orders).toEqual(expect.arrayContaining([
      expect.objectContaining({ side: 'BUY', purpose: 'ENTRY', status: 'FILLED' }),
      expect.objectContaining({ side: 'SELL', purpose: 'EXIT_STOP', status: 'FILLED' }),
    ]));
    expect(evidence.fills).toHaveLength(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.goto(`${origin}/ditas`);
    await page.getByRole('tab', { name: 'Execution quality', exact: true }).click();
    await expect(page.getByRole('row').filter({ hasText: /ETHUSDT.*EXIT_STOP.*FILLED/ })).toBeVisible();
  } finally {
    runtime.kill('SIGTERM');
    await stopped;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a lost Run response and uncertain Close use only a fresh PAPER read to reconcile or enable deliberate re-review', async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 375, height: 800 });
  const heldRead = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const runBodies: unknown[] = [];
  const closeBodies: unknown[] = [];
  let held = false;
  let openingAt: number | null = null;
  let closedRequestedAt: number | null = null;
  await page.route(sessionPath, async route => {
    if (runBodies.length && openingAt === null && !held) {
      held = true;
      heldRead.resolve();
      await release.promise;
    }
    if (openingAt === null) return route.fulfill({ json: sessionFixture(null) });
    const lifecycle: PaperSessionSnapshot['lifecycle'] = [{ id: 'paper:1', version: 1, at: openingAt,
      kind: 'OWNER_OPEN_SPOT_PAPER_SESSION', fromState: 'CLOSED', toState: 'RUNNING' }];
    if (closedRequestedAt !== null) lifecycle.unshift({ id: 'paper:2', version: 2, at: closedRequestedAt,
      kind: 'OWNER_CLOSE_REQUESTED', fromState: 'RUNNING', toState: 'CLOSING_DRAINING_ENTRIES' });
    return route.fulfill({ json: sessionFixture({ id: 'paper', version: lifecycle[0].version, fenceEpoch: 1,
      openedVersion: 1, startedAt: openingAt, state: lifecycle[0].toState }, lifecycle) });
  });
  await page.route(`${sessionPath}/run`, route => {
    runBodies.push(route.request().postDataJSON());
    return route.abort('failed');
  });
  await page.route(`${sessionPath}/close`, route => {
    closeBodies.push(route.request().postDataJSON());
    if (closeBodies.length === 1) return route.fulfill({ status: 408, json: { error: 'Request timed out' } });
    closedRequestedAt ??= Date.now();
    return route.fulfill({ json: { state: 'CLOSING_DRAINING_ENTRIES' } });
  });

  try {
    await page.goto('/autopilot');
    const session = page.getByRole('region', { name: 'Trading session' });
    const feedback = session.getByRole('status', { name: 'PAPER session action' });
    const run = session.getByRole('button', { name: 'Run Session' });
    const close = session.getByRole('button', { name: 'Close Session' });
    const check = session.getByRole('button', { name: 'Check outcome' });
    const swipe = await openAuthorization(page, session);
    await swipe.press('Enter');
    await heldRead.promise;
    await expect(feedback).toHaveText('Checking outcome…');
    await expect(run).toBeDisabled();
    await page.getByRole('button', { name: 'Live locked', exact: true }).click();
    await page.getByRole('button', { name: 'Paper', exact: true }).click();
    await expect(feedback).toHaveText('Checking outcome…');
    await expect(run).toBeDisabled();
    release.resolve();
    await expect(feedback).toHaveText('The recorded session outcome is unconfirmed.');
    await expect(run).toBeDisabled();
    await expect(check).toBeEnabled();
    expect(runBodies).toEqual([{ password: ownerPassphrase, capitalCeiling: 100, durationHours: 24, expectedSessionVersion: null }]);

    openingAt = Date.now();
    await check.click();
    await expect(session.getByText('Paper session running', { exact: true })).toBeVisible();
    await expect(feedback).toContainText('The Run Session response remains unconfirmed.');
    await expect(feedback).not.toContainText('accepted');
    await expect(close).toBeEnabled();

    await close.dblclick();
    await expect(feedback).toHaveText('The recorded session outcome is unconfirmed.');
    await expect(close).toBeDisabled();
    await expect(session.getByRole('link', { name: 'Emergency controls' })).toBeVisible();
    expect(closeBodies).toEqual([{ expectedSessionVersion: 1 }]);
    await check.click();
    await expect(feedback).toContainText('The earlier Close Session response remains unconfirmed.');
    await expect(close).toBeEnabled();
    expect(closeBodies).toHaveLength(1);

    await close.click();
    await expect(session.getByText('Paper session closing', { exact: true })).toBeVisible();
    await expect(feedback).toContainText('Close Session accepted.');
    await expect(close).toBeEnabled();
    await close.click();
    await expect(feedback).toHaveText('The recorded PAPER session state was checked. Close Session accepted.');
    await expect(check).toHaveCount(0);
    expect(closeBodies).toEqual([{ expectedSessionVersion: 1 }, { expectedSessionVersion: 1 }, { expectedSessionVersion: 2 }]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  } finally { release.resolve(); }
});

test('a changed version requires a new Run authorization review and a definite server denial remains visible', async ({ page }) => {
  await signIn(page);
  await page.clock.install();
  let hasCheckpoint = false;
  const runBodies: unknown[] = [];
  await page.route(sessionPath, route => route.fulfill({ json: sessionFixture(hasCheckpoint ? {
    id: 'paper', version: 1, fenceEpoch: 0, openedVersion: null, startedAt: null, state: 'CLOSED',
  } : null) }));
  await page.route(`${sessionPath}/run`, route => {
    runBodies.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: {
      error: 'The PAPER session changed. Refresh its status before requesting another action.', code: 'PAPER_SESSION_VERSION_CHANGED',
    } });
  });
  await page.goto('/autopilot');
  const session = page.getByRole('region', { name: 'Trading session' });
  const swipe = await openAuthorization(page, session);
  hasCheckpoint = true;
  await page.clock.fastForward(15_100);
  await expect(page.getByText('The PAPER session changed during authorization. Reopen Run Session to review it.')).toBeVisible();
  await expect(swipe).toBeDisabled();
  expect(runBodies).toEqual([]);
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await (await openAuthorization(page, session)).press('Enter');
  await expect(session.getByRole('alert')).toHaveText('Run Session denied. The PAPER session changed. Refresh its status before requesting another action.');
  expect(runBodies).toEqual([{ password: ownerPassphrase, capitalCeiling: 100, durationHours: 24, expectedSessionVersion: 1 }]);
});

test('a stalled Close becomes uncertain without resubmitting the command', async ({ page }) => {
  await signIn(page);
  await page.clock.install();
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  const startedAt = Date.now() - 1_000;
  await page.route(sessionPath, route => route.fulfill({ json: sessionFixture({ id: 'paper', version: 1,
    fenceEpoch: 1, openedVersion: 1, startedAt, state: 'RUNNING' }, [{ id: 'paper:1', version: 1, at: startedAt,
    kind: 'OWNER_OPEN_SPOT_PAPER_SESSION', fromState: 'CLOSED', toState: 'RUNNING' }]) }));
  await page.route(`${sessionPath}/close`, async route => {
    attempts++;
    requested.resolve();
    await release.promise;
    // The browser may already have aborted by the time the handler can respond.
    await route.fulfill({ json: { state: 'CLOSING_DRAINING_ENTRIES' } }).catch(() => {});
  });
  try {
    await page.goto('/autopilot');
    const session = page.getByRole('region', { name: 'Trading session' });
    const close = session.getByRole('button', { name: 'Close Session' });
    const feedback = session.getByRole('status', { name: 'PAPER session action' });
    await close.click();
    await requested.promise;
    await expect(feedback).toHaveText('Submitting Close Session…');
    await page.clock.fastForward(12_050);
    await expect(feedback).toHaveText('The recorded session outcome is unconfirmed.');
    await expect(close).toBeDisabled();
    await expect(session.getByRole('button', { name: 'Check outcome' })).toBeEnabled();
    expect(attempts).toBe(1);
  } finally { release.resolve(); }
});
