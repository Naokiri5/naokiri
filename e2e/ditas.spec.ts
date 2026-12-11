import { test, expect } from '@playwright/test';

const PW = 'e2e owner passphrase';
test.beforeEach(async ({ page }) => {
  await page.context().route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const auth = await page.request.get('/api/auth/state');
  const state = await auth.json();
  const response = await page.request.post(state.setup ? '/api/auth/login' : '/api/auth/setup', { data: { password: PW } });
  expect(response.status()).toBe(200);
});

test('DITAS shows honest empty records and no fabricated simulation results', async ({ page }) => {
  await page.goto('/ditas');
  await expect(page.getByRole('heading', { name: 'DITAS · Decision intelligence' })).toBeVisible();
  await expect(page.getByText('Actual portfolio · PAPER', { exact: true })).toBeVisible();
  await expect(page.getByText('No market data loaded. No health status is inferred.')).toBeVisible();
  await page.getByRole('tab', { name: 'Decision Twin' }).click();
  await expect(page.getByText('No Decision Twin results recorded. No simulated performance is displayed.')).toBeVisible();
  await page.getByRole('tab', { name: 'Calibration', exact: true }).click();
  await expect(page.getByText('UNCALIBRATED', { exact: true })).toBeVisible();
  await expect(page.locator('[role=alert]')).toHaveCount(0);
});

test('DITAS separates hypothetical results and exposes stored decision evidence', async ({ page }) => {
  const stamp = 1_700_000_000_000;
  await page.route('**/api/ditas', route => route.fulfill({ json: {
    counts: { snapshots: 1, events: 1, twins: 1, forecasts: 0, outcomes: 0 },
    dataHealth: [{ instrumentId: 'fixture:BTC', status: 'OK', issues: [] }],
    actual: { label: 'PAPER', orders: 2, fills: 2, closedPositions: 1, realizedPnl: 12, fees: 1 },
    controls: { mode: 'OBSERVE', pausedNewOrders: true, emergency: false },
    events: [{ id: 'event-fixture', kind: 'DECISION', instrumentId: 'fixture:BTC', strategyId: 'fixture-strategy', createdAt: stamp, snapshotId: 'snapshot-fixture' }],
    fingerprints: [], passports: [], coverage: [{ foundation: 'Decision Twin', status: 'PARTIAL', detail: 'Fixture research evaluation only' }],
    calibration: { status: 'UNCALIBRATED', sample: 0, brierScore: null, logLoss: null, ece: null, bins: [], uncertainty: ['No matched forecasts.'] },
    twins: [{ id: 'twin-fixture', eventId: 'event-fixture', createdAt: stamp, result: {
      kind: 'HYPOTHETICAL', shadow: { state: 'CLOSED', netPnL: -5 }, counterfactual: { state: 'NO_FILL', netPnL: null }, waitBaseline: { action: 'WAIT', netPnL: 0 },
      assumptions: { feeRate: 0.001, availableNotional: 100 }, limitations: ['Hypothetical fills are conditional estimates.']
    } }]
  } }));
  await page.route('**/api/ditas/events/event-fixture', route => route.fulfill({ json: {
    event: { id: 'event-fixture', payload: { reason: 'Rejected because the fixture spread was too wide.' } },
    snapshot: { id: 'snapshot-fixture', source: 'test-fixture' }, relatedEvents: []
  } }));
  await page.goto('/ditas');
  await expect(page.getByText('$12.00', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Decision ledger' }).click();
  await page.getByRole('button', { name: 'Inspect decision' }).click();
  await expect(page.getByRole('dialog')).toContainText('Rejected because the fixture spread was too wide.');
  await expect(page.getByRole('dialog')).toContainText('snapshot-fixture');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('tab', { name: 'Decision Twin' }).click();
  await expect(page.getByText('HYPOTHETICAL', { exact: true })).toBeVisible();
  await expect(page.getByText('-$5.00', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Inspect simulation' }).click();
  await expect(page.getByRole('dialog')).toContainText('availableNotional');
  await expect(page.getByRole('dialog')).toContainText('Hypothetical fills are conditional estimates.');
});

test('DITAS remains usable on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/ditas');
  await expect(page.getByRole('heading', { name: 'DITAS · Decision intelligence' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('tab', { name: 'Foundation coverage' }).click();
  await expect(page.getByText('Implementation coverage', { exact: true })).toBeVisible();
});

test('DITAS and consensus records open the same historical BrainOS evidence', async ({ page }) => {
  const decisionId = 'dec_cortex_fixture';
  const consensusId = 'qci_cortex_fixture';
  const cutoff = '2026-10-01T12:00:00.000Z';
  const expiresAt = '2026-10-01T12:01:00.000Z';
  const at = Date.parse(cutoff);
  const strategy = { id: 'trend_pullback', version: '1.0.0' };
  const scope = { instrumentId: 'crypto:binance:ETHUSDT', strategyId: strategy.id, strategyVersion: strategy.version,
    timeframe: '1h', regime: 'TREND_UP' };
  const status = { state: 'MIXED_CONSENSUS', weightedSupport: 0.45, weightedOpposition: 0.3 };
  const domain = { domain: 'trend', required: true, weight: 0.16, groups: 1, support: 1, oppose: 1, abstain: 0, score: 0 };
  const consensus = {
    consensus_id: consensusId, instrument_id: scope.instrumentId, strategy_id: strategy.id, created_at: cutoff,
    expires_at: expiresAt, state: status.state, weighted_support: status.weightedSupport, weighted_opposition: status.weightedOpposition,
    method: { id: 'domain-capped-weighted-v4', calibration: 'NOT_CALIBRATED' },
    workers: { responding: 2, eligible: 2, abstaining: 0, failed: 0, rejected_packets: 0 },
    analysis_ms: 2, dependency_groups: 1, reason_codes: [], domains: [domain], challenge: [], missing_inputs: [],
    perception: { status: 'ABSTAIN', reasons: ['QCI_MIXED_CONSENSUS'], tradingAuthority: false, frame: {
      version: 'mia.qci.perception.v1', ...scope, contextHash: 'a'.repeat(64), snapshotId: 'snap_' + 'b'.repeat(64),
      frameHash: 'c'.repeat(64), observedAt: cutoff, snapshotCapturedAt: cutoff, asOf: cutoff, expiresAt,
      unusualRegime: false, outOfDistribution: null, consensus: status, domains: [domain],
      groups: [{ domain: 'trend', groupId: 'trend-1h', requiredDomain: true, sourceIds: ['klines-1h'],
        evidence: [], predictiveSupport: 1, opposition: 1, veto: false, expiresAt }],
      conflictDomains: ['trend'], sharedSources: [], missingDomains: [], missingMandatoryWorkers: [], opposingMandatoryWorkers: [], staleInputs: [],
      recall: { schemaVersion: 'mia.ditas.recall.v1', asOf: at, scope, status: 'READY', reasons: [],
        tradingAuthority: false, automaticPromotion: false, similarityIsProbability: false, recallHash: 'd'.repeat(64),
        evidence: 'PRIOR_PAPER_OUTCOMES_NOT_CALIBRATION', integrity: 'CONTENT_HASHES_AND_LOCAL_EVENT_LINK_NOT_FULL_CHAIN',
        scan: { candidateLimit: 100, episodeLimit: 10, byteLimit: 1048576, scanned: 1, sourceBytes: 1024, truncated: false, excluded: [] },
        episodes: [{ positionId: 'pos_previous', decisionId: 'dec_previous', eventId: 'event_previous', snapshotId: 'snap_' + 'e'.repeat(64),
          outcomeHash: 'e'.repeat(64), eventHash: 'f'.repeat(64), contextHash: '1'.repeat(64), snapshotCapturedAt: at - 600_000,
          openedAt: at - 590_000, closedAt: at - 120_000, linkedAt: at - 60_000, availableAt: at - 60_000,
          similarity: 0.82, coverage: 0.75, sharedDimensions: ['trend', 'volatility', 'momentum'], netPnl: 3.45, netR: 0.4, outcome: 'WIN',
          attribution: { costsRemovedEdge: false, lossBeyondPlannedRisk: false } }],
      }, recallUnavailableReason: null,
    } },
  };
  const report = { id: decisionId, asset: 'ETHUSDT', direction: 'LONG', decision: 'WAIT_FOR_CONFIRMATION', strategy,
    regime: scope.regime, createdAt: cutoff, consensus: { id: consensusId, state: status.state }, market: 'crypto', venue: 'binance',
    finalDecision: 'Wait', takeProfit: [], expectedCosts: {}, dataFreshness: {}, opportunity: {}, supportingEvidence: [],
    opposingEvidence: [], riskAssessment: [], missingInformation: [] };
  await page.route('**/api/ditas', route => route.fulfill({ json: {
    counts: { events: 1 }, events: [{ id: 'event-cortex', kind: 'DECISION', decisionId, instrumentId: scope.instrumentId,
      strategyId: strategy.id, createdAt: at }],
  } }));
  await page.route('**/api/ditas/events/event-cortex', route => route.fulfill({ json: {
    event: { id: 'event-cortex', kind: 'DECISION', decisionId, payload: { report } }, snapshot: null, relatedEvents: [],
  } }));
  await page.route(`**/api/decisions/${decisionId}`, route => route.fulfill({ json: { report, consensus } }));
  await page.route('**/api/intelligence', route => route.fulfill({ json: { workers: [], indicatorSpecialists: [],
    pool: {}, policy: {}, domains: [], consensus: [consensus] } }));
  await page.route(`**/api/consensus/${consensusId}`, route => route.fulfill({ json: consensus }));

  await page.goto('/ditas');
  await page.getByRole('tab', { name: 'Decision ledger' }).click();
  await page.getByRole('button', { name: 'Inspect decision' }).click();
  await page.getByRole('link', { name: 'Open decision record' }).click();
  await expect(page).toHaveURL(new RegExp(`/decision/${decisionId}$`));
  await page.getByRole('tab', { name: 'QCI consensus' }).click();
  await expect(page.getByRole('heading', { name: 'BrainOS evidence' })).toBeVisible();
  await expect(page.getByText('$3.45', { exact: true })).toBeVisible();
  await expect(page.getByText(/expired/i).first()).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  let resolvePrior!: () => void;
  const priorPending = new Promise<void>(resolve => { resolvePrior = resolve; });
  await page.route('**/api/decisions/dec_previous', async route => {
    await priorPending;
    return route.fulfill({ json: { report: { ...report, id: 'dec_previous' }, consensus: null } });
  });
  try {
    await page.getByRole('link', { name: 'dec_previous' }).click();
    await expect(page).toHaveURL(/\/decision\/dec_previous$/);
    await expect(page.getByRole('heading', { name: 'BrainOS evidence' })).toHaveCount(0);
  } finally { resolvePrior(); }
  await page.getByRole('tab', { name: 'QCI consensus' }).click();
  await expect(page.getByText('No linked consensus record is available for this decision.')).toBeVisible();

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/intelligence');
  await page.getByRole('tab', { name: 'Consensus records' }).click();
  await page.getByRole('cell', { name: strategy.id, exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'BrainOS evidence' })).toBeVisible();
  await expect(dialog.getByText('$3.45', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Dissent', { exact: true })).toBeVisible();
  await expect(dialog.locator(`time[datetime="${cutoff}"]`).first()).toBeVisible();
});

test('DITAS evaluates only the selected exact forecast cohort', async ({ page }) => {
  const cohortKey = (strategy: string) => JSON.stringify(['crypto', strategy, '1.0.0', '1h', 'model-v1', 'prompt-v1', 'CLOSE_ABOVE_REFERENCE', 3, 12, 0]);
  const cohort = cohortKey('fixture-strategy');
  const otherCohort = cohortKey('other-strategy');
  const directionCohort = JSON.stringify(['DIRECTION_WITH_DEADBAND', 'futures:binance-usdm:BTCUSDT', 'empirical-direction-v1', '1h', 20, 3]);
  let releaseOther!: () => void;
  const otherResponse = new Promise<void>(resolve => { releaseOther = resolve; });
  await page.route(/\/api\/ditas(?:\?|$)/, async route => {
    const selected = new URL(route.request().url()).searchParams.get('cohort');
    if (selected === otherCohort) await otherResponse;
    return route.fulfill({ json: {
      counts: { snapshots: 0, events: 0, twins: 0, forecasts: 100, outcomes: 100 },
      dataHealth: [], actual: { label: 'PAPER', orders: 0, fills: 0, closedPositions: 0, realizedPnl: 0, fees: 0 },
      controls: { mode: 'OBSERVE' }, events: [], fingerprints: [], twins: [], passports: [], coverage: [],
      calibration: { cohort: selected, status: selected ? 'EVALUATED' : 'UNCALIBRATED', sample: selected ? 100 : 0,
        brierScore: selected === otherCohort ? 0.5 : selected ? 0.25 : null, logLoss: selected ? 0.6931 : null,
        ece: selected ? 0 : null, bins: [], cohorts: [cohort, otherCohort, directionCohort].map(cohort => ({ cohort, n: 100 })),
        uncertainty: [], note: 'Select an exact cohort. Evaluation does not prove a calibrated production model.',
        ...(selected === directionCohort ? { sourceVerified: { direction: {
          sample: 100, brierScore: 1.6, normalizedBrierScore: 0.8, logLoss: 2,
        } } } : {}) },
    } });
  });
  await page.goto('/ditas');
  await page.getByRole('tab', { name: 'Calibration', exact: true }).click();
  await expect(page.getByText('UNCALIBRATED', { exact: true })).toBeVisible();
  const request = page.waitForRequest(r => r.url().includes('/api/ditas?cohort='));
  await page.getByLabel('Forecast cohort', { exact: true }).selectOption(cohort);
  expect(new URL((await request).url()).searchParams.get('cohort')).toBe(cohort);
  await expect(page.getByText('EVALUATED', { exact: true })).toBeVisible();
  await expect(page.getByText('0.2500', { exact: true })).toBeVisible();
  await page.getByLabel('Forecast cohort', { exact: true }).selectOption(otherCohort);
  try {
    await expect(page.getByText('0.2500', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Inspect calibration evidence' })).toBeDisabled();
  } finally {
    releaseOther();
  }
  await expect(page.getByText('0.5000', { exact: true })).toBeVisible();
  await expect(page.getByText('Normalized three-way Brier score (0–1)', { exact: true })).toHaveCount(0);
  await page.getByLabel('Forecast cohort', { exact: true }).selectOption(directionCohort);
  await expect(page.getByText('Three-way Brier score (0–2)', { exact: true })).toBeVisible();
  await expect(page.getByText('Normalized three-way Brier score (0–1)', { exact: true })).toBeVisible();
  await expect(page.getByText('1.6000', { exact: true })).toBeVisible();
  await expect(page.getByText('0.8000', { exact: true })).toBeVisible();
});
