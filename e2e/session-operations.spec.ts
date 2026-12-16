import { expect, test, type Page } from '@playwright/test';
import type { PaperSessionSnapshot } from '../web/src/paperSessionSnapshot';
import type { PaperSessionOperations } from '../web/src/paperSessionOperations';

async function signIn(page: Page) {
  const auth = await (await page.request.get('/api/auth/state')).json();
  const response = await page.request.post(auth.setup ? '/api/auth/login' : '/api/auth/setup', {
    data: { password: 'e2e owner passphrase' },
  });
  expect(response.ok()).toBe(true);
}

function observation() {
  const at = Date.now();
  const startedAt = at - 1_000;
  const operations: PaperSessionOperations = {
    schemaVersion: 'mia.paper-session.operations.v1', observedAt: at,
    source: { scope: 'THIS_PROCESS_HTTP', providerId: 'binance', status: 'OBSERVED',
      lastResponseAt: at - 100, expiresAt: at + 2_000, reason: 'An HTTP response was observed in this process.' },
    scanner: { scope: 'CURRENT_ENGINE_GENERATION', status: 'COMPLETED', attempt: 2,
      startedAt: at - 100, completedAt: at - 50, expiresAt: at + 3_000, reason: 'The scan completed.' },
    latestDecision: { scope: 'RECENT_RECORDED_DECISION', status: 'UNAVAILABLE', record: null,
      reason: 'No recorded decision is available.' },
    execution: { scope: 'CURRENT_AUTHORIZATION', status: 'NO_MATCHING_RECORD', records: [],
      reason: 'No matching receipt in the recent audit window.',
      window: { afterAuditId: 0, throughAuditId: 20, maxRows: 256, inspectedRows: 20, recordLimit: 12, truncated: false } },
  };
  const snapshot: PaperSessionSnapshot = {
    environment: 'PAPER', marketScope: 'BINANCE_SPOT', observedAt: at, expiresAt: at + 60_000,
    readinessExpiresAt: at + 60_000,
    session: { id: 'paper', version: 4, openedVersion: 4, fenceEpoch: 8, startedAt, state: 'RUNNING' },
    runtimeGeneration: { epoch: 8, acquiredAt: at - 2_000, expiresAt: at + 60_000 },
    entry: { status: 'SESSION_GATE_CLEAR', reason: 'The session can evaluate candidates through the existing risk gate.' },
    protection: { status: 'CURRENT', lastCompletedAt: at - 10, expiresAt: at + 60_000,
      reason: 'A current protection pass is recorded.' },
    reconciliation: { status: 'RECONCILED', reason: 'The PAPER account reconciles.' },
    lifecycle: [{ id: 'paper:4', version: 4, at: startedAt, kind: 'OWNER_OPEN_SPOT_PAPER_SESSION',
      fromState: 'CLOSED', toState: 'RUNNING' }],
    operations,
  };
  return { state: 'RUNNING', canRun: false, canClose: true, checks: [], snapshot };
}

test('source and scanner observations expire before the next poll while Close remains available', async ({ page }) => {
  await signIn(page);
  await page.clock.install();
  await page.route('**/api/session/paper-spot', route => route.fulfill({ json: observation() }));
  await page.goto('/autopilot');
  const operations = page.getByRole('region', { name: 'What MIA is doing', exact: true });
  const source = operations.getByRole('region', { name: 'Sense: market source' });
  const scanner = operations.getByRole('region', { name: 'Think: recorded evaluation' });
  const close = page.getByRole('region', { name: 'Trading session' }).getByRole('button', { name: 'Close Session' });
  await expect(source.getByText('Response observed', { exact: true })).toBeVisible();
  await expect(scanner.getByText('Scan completed', { exact: true })).toBeVisible();
  await page.clock.fastForward(2_100);
  await expect(source.getByText('Observation expired', { exact: true })).toBeVisible();
  await expect(scanner.getByText('Scan completed', { exact: true })).toBeVisible();
  await page.clock.fastForward(1_000);
  await expect(scanner.getByText('Observation expired', { exact: true })).toBeVisible();
  await expect(close).toBeEnabled();
});

test('missing and malformed optional evidence cannot remove a valid Close observation', async ({ page }) => {
  await signIn(page);
  let malformed = false;
  await page.route('**/api/session/paper-spot', route => {
    const view = observation();
    if (malformed) view.snapshot.operations!.source.lastResponseAt = view.snapshot.observedAt + 1;
    else delete view.snapshot.operations;
    return route.fulfill({ json: view });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/autopilot');
  const operations = page.getByRole('region', { name: 'What MIA is doing', exact: true });
  const session = page.getByRole('region', { name: 'Trading session' });
  await expect(operations).toContainText('Operating evidence is unavailable.');
  await expect(session.getByRole('button', { name: 'Close Session' })).toBeEnabled();
  malformed = true;
  await page.reload();
  await expect(operations).toContainText('Operating evidence is unavailable.');
  await expect(session.getByRole('button', { name: 'Close Session' })).toBeEnabled();
  await expect(operations.getByText('Response observed', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
