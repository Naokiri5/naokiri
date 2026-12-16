import { test, expect, type Page, type Locator } from '@playwright/test';

/**
 * QA-02 Frontend Testing · end-to-end, in order: owner setup → risk policy → funding → PAPER mode →
 * every workspace renders with zero console errors → command palette → mobile layout.
 * Runs against an OFFLINE server (no live data), so pages must show honest empty/stale states, not crash.
 */
const PW = 'e2e owner passphrase';
const ROUTES = ['/app', '/terminal/BTCUSDT', '/scanner', '/discover', '/intelligence', '/qhef', '/joe', '/bubbles', '/whales', '/copy', '/holders', '/news',
  '/bot', '/risk', '/portfolio', '/history', '/journal', '/calendar', '/lab', '/wallet', '/security', '/connections', '/notifications', '/qa', '/settings', '/academy'];
const errors: string[] = [];
function watch(page: Page) {
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${page.url()} :: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${page.url()} :: ${e.message}`));
}
async function refuseStepUp(button: Locator, passphrase: Locator, path: string) {
  const before = errors.length;
  await passphrase.fill('incorrect e2e passphrase');
  const [response] = await Promise.all([page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === 'POST'), button.click()]);
  expect(response.status()).toBe(403);
  await expect(page.locator('.err').filter({ hasText: /step-up authentication failed/ })).toBeVisible();
  await expect(passphrase).toHaveValue('');
  const expectedErrors = errors.splice(before); expect(expectedErrors.every((e) => /status of 403/.test(e)), expectedErrors.join('\n')).toBe(true);
}
test.describe.configure({ mode: 'serial' });
let page: Page;
test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext();
  page = await context.newPage();
  // Offline suite must not depend on Google Fonts availability or external TLS certificates.
  await page.context().route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  watch(page);
});
test.afterAll(async () => { await page?.context().close(); });

test('owner setup and sign-in', async () => {
  const other = await page.context().newPage();
  try {
    await page.goto('/app');
    await other.goto('/autopilot');
    await expect(other.getByRole('heading', { name: 'Owner setup' })).toBeVisible();

    const pws = page.locator('input[type=password]'); await pws.nth(0).fill(PW); await pws.nth(1).fill(PW);
    await page.getByRole('button', { name: 'Create owner' }).click();
    for (const tab of [page, other])
      await expect(tab.getByRole('heading', { level: 1, name: 'Autopilot', exact: true })).toBeVisible();
    await expect(other).toHaveURL(/\/autopilot$/);
    await expect(page.locator('.mode')).toHaveText('READ-ONLY');
    await expect(page.getByText('Market data is stale or disconnected')).toBeVisible(); // offline ⇒ honest stale banner
  } finally { await other.close(); }
});

test('strategy rows share the owner snapshot and refuse a missing list', async () => {
  const tab = await page.context().newPage();
  try {
    let reads = 0;
    tab.on('request', req => { if (new URL(req.url()).pathname === '/api/shell') reads++; });
    await tab.goto('/bot');
    const row = tab.getByRole('row').filter({ hasText: 'Trend Pullback' });
    await expect(row.getByRole('button', { name: 'Revoke', exact: true })).toBeVisible();
    expect(reads).toBe(1);

    await tab.route('**/api/shell', async route => {
      const response = await route.fetch();
      const json = await response.json();
      delete json.control.disabledStrategies;
      await route.fulfill({ response, json });
    });
    await tab.reload();
    await expect(tab.locator('.mode')).toHaveText('READ-ONLY');
    await expect(row.getByRole('button', { name: 'Unavailable' })).toBeDisabled();
  } finally { await tab.close(); }
});

test('status ribbon tells the truth about an offline server', async () => {
  const ribbon = page.getByRole('group', { name: 'Autopilot status' });
  await expect(ribbon.locator('[data-seg=live]')).toHaveText(/LOCKED/);
  await expect(ribbon.locator('[data-seg=data]')).toHaveText(/OFFLINE/);
  await expect(ribbon.locator('[data-seg=data]')).toHaveAttribute('data-tone', 'bad');
  await expect(ribbon.locator('[data-seg=engine]')).toHaveText(/OFF \(OFFLINE\)/);
  await expect(ribbon.locator('[data-seg=risk]')).toHaveText(/NO POLICY/);
  for (const id of ['mode', 'live', 'data', 'engine', 'risk']) await expect(ribbon.locator(`[data-seg=${id}]`)).not.toHaveAttribute('data-tone', 'ok');
  await ribbon.locator('[data-seg=live]').click(); await expect(page).toHaveURL(/\/qa$/);
  await ribbon.locator('[data-seg=risk]').click(); await expect(page).toHaveURL(/\/risk$/);
  await ribbon.locator('[data-seg=engine]').click(); await expect(page).toHaveURL(/\/bot$/);
});

test('Central Command renders offline, paper reconciliation and research states from the backend', async () => {
  await page.goto('/bot');
  const command = page.getByRole('region', { name: 'MIA Central Command' });
  await expect(command.getByText('Engine authority', { exact: true })).toBeVisible();
  await expect(command.getByText('OFFLINE', { exact: true }).first()).toBeVisible();
  await expect(command.getByText('Reconciled', { exact: true })).toBeVisible();
  await expect(command.getByText('No open positions', { exact: true })).toBeVisible();
  await expect(command.getByText('Awaiting first comparison', { exact: true })).toBeVisible();
  await expect(command.getByText('Awaiting samples', { exact: true })).toHaveCount(2);
  await expect(command.getByRole('link', { name: 'Release gates' })).toHaveAttribute('href', '/qa');
  await expect(page.getByText('REFLEX · Protection observation', { exact: true })).toBeVisible();
  await expect(page.getByText('No recorded protection observation.', { exact: true })).toBeVisible();
  await expect(page.getByText('REFLECT · Learning evidence', { exact: true })).toBeVisible();
  await expect(page.getByText('Read-only observation. Neither process grants order authority or certifies trading readiness.', { exact: true })).toBeVisible();
});

test('FAST and DEEP inspect existing research without changing execution mode', async () => {
  await page.goto('/autopilot');
  const lanes = page.getByRole('group', { name: 'Intelligence view' });
  await expect(page.getByText('Awaiting a DEX research snapshot.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'FAST market view' })).toBeVisible();
  const mode = page.locator('.mode');
  await expect(mode).toHaveText('READ-ONLY');
  const deep = lanes.getByRole('button', { name: 'DEEP' });
  await deep.focus();
  await deep.press('Enter');
  await expect(deep).toBeFocused();
  await expect(deep).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('heading', { name: 'DEEP spot chart' })).toBeVisible();
  const strategy = page.getByRole('region', { name: 'Strategy architect' });
  await strategy.getByText('Perpetual futures research').click();
  await expect(strategy).toContainText('Awaiting a futures research snapshot.');
  await expect(mode).toHaveText('READ-ONLY');
  const timeframe = page.getByRole('group', { name: 'Chart timeframe' });
  const candles = page.waitForResponse((response) => response.url().includes('/api/instrument/BTCUSDT?interval=4h'));
  const fourHours = timeframe.getByRole('button', { name: '4h' });
  await fourHours.focus();
  await fourHours.press('Enter');
  expect((await candles).ok()).toBe(true);
  await expect(fourHours).toBeFocused();
  await expect(page.getByText('Market candles unavailable')).toBeVisible();
});

test('FAST labels finalized samples and indicative quotes without changing execution mode', async () => {
  await page.route('**/api/choice/dual/status', async (route) => {
    const now = Date.now();
    await route.fulfill({ json: {
      tradingAuthority: false,
      fast: { stale: false, result: { sourceAsOf: now - 500, candidates: [{
        symbol: 'FIXTURE', chainId: 'solana', pairAddress: 'fixture-pool', ageMs: 30_000,
        liquidityUsd: 150_000, safetyStatus: 'HIGH_RISK', reasons: ['UNVERIFIED_SELL_EXECUTION'],
        routeObservation: { status: 'OBSERVED', observedAt: now - 100, expiresAt: now + 30_000,
          quote: { buy: { inputAmount: '1000000' }, sell: { minimumOutputAmount: '985000' } } },
        swapObservation: { status: 'INCOMPLETE', sample: { sampledAt: now - 100, swaps: [{ side: 'buy' }] } },
      }] } },
      deep: { symbol: null, stale: true, error: null, result: null },
    } });
  });
  try {
    await page.goto('/autopilot');
    await expect(page.getByText('Raydium mint route')).toBeVisible();
    await expect(page.getByText('985000 lamports minimum quoted return on 1000000 in', { exact: false })).toBeVisible();
    await expect(page.getByText('Quote only · sell simulation pending')).toBeVisible();
    await expect(page.getByText('Finalized Pump.fun swaps')).toBeVisible();
    await expect(page.getByText('1 verified · bounded sample', { exact: false })).toContainText('incomplete');
    await expect(page.locator('.mode')).toHaveText('READ-ONLY');
  } finally { await page.unroute('**/api/choice/dual/status'); }
});

test('DEEP switches between instrument evidence without granting execution authority', async () => {
  const statusPath = '**/api/choice/dual/status';
  let marketReadAt: number | undefined;
  const snapshot = (symbol: string, funding: number, openInterest: number, bullish: number, stale = false) => {
    marketReadAt ??= Date.now();
    const asOf = marketReadAt - (stale ? 25 * 60_000 : 10_000);
    const premiumSource = { source: 'binance-usdm-premium-index', symbol, at: asOf,
      localAt: asOf, receivedAt: asOf, expiresAt: asOf + 60_000 };
    return {
      instrumentId: 'futures:binance-usdm:' + symbol, symbol, stale, error: null,
      attemptAt: asOf, successAt: asOf, consecutiveFailures: 0,
      result: {
        symbol, asOf, market: 'CRYPTO_PERPETUAL_FUTURES', tradingAuthority: false,
        source: 'binance-usdm-public-klines', state: 'NO_TRADE', reason: 'MULTI_TIMEFRAME_TREND_CONFLICT', plan: null,
        chartEvidence: { '15m': { trend: 'BULLISH' }, '1h': { trend: 'RANGING' }, '4h': { trend: 'BEARISH' } },
        marketContext: { funding: { rate: funding, localAt: asOf }, openInterest: { quantity: openInterest, localAt: asOf },
          markIndex: { ...premiumSource, symbol: 'BTCUSDT', formulaId: 'F31', formulaVersion: '1',
            markPrice: 100.12, indexPrice: 100, premiumBps: 12 },
          fundingSchedule: { ...premiumSource, nextFundingTime: asOf + 2_500,
            expiresAt: symbol === 'BTCUSDT' ? marketReadAt + 7_000 : asOf },
        },
        scenarioAnalysis: { calibration: 'UNCALIBRATED', tradingAuthority: false,
          relativeWeights: { bullish, sideways: 0.2, bearish: 0.8 - bullish } },
        smcEvidence: {
          version: 'smc-structure-v1', instrument: 'futures:binance-usdm:' + symbol, asOf,
          expiresAt: asOf + 15 * 60_000, tradingAuthority: false, stance: 'ABSTAIN', status: 'INCOMPLETE',
          reasons: ['HTF_BIAS_UNALIGNED'], bias: 'UNALIGNED',
          range: { low: openInterest, high: openInterest + 10, equilibrium: openInterest + 5,
            zone: 'DISCOUNT', anchoredAt: asOf, evaluatedAt: asOf, evaluatedPrice: openInterest + 3 },
          sweep: null, displacement: null,
        },
        directionForecasts: { '15m': {
          targetAt: asOf + 15 * 60_000, deadbandBps: 10, probabilities: { BULLISH: bullish - 0.1, SIDEWAYS: 0.2, BEARISH: 0.9 - bullish },
          empiricalPriceRange: { lower: 100, upper: 120 }, calibrationStatus: 'MEASURED_NOT_CERTIFIED', tradingAuthority: false,
          historicalEvaluation: { sampleCount: 31, model: { brierScore: 0.5, logLoss: 0.9 }, uniform: { brierScore: 0.667, logLoss: 1.099 } },
        } },
      },
    };
  };
  const mutations: string[] = [];
  const trackRequest = (request: { method(): string; url(): string }) => {
    if (request.url().includes('/api/') && request.method() !== 'GET') mutations.push(request.url());
  };
  await page.route(statusPath, (route) => {
    const btc = snapshot('BTCUSDT', 0, 100, 0.7);
    const eth = snapshot('ETHUSDT', -0.0002, 40, 0.3);
    return route.fulfill({ json: {
      asOf: Date.now(), tradingAuthority: false, fast: { stale: true, result: null }, deep: eth,
      deepInstruments: [btc, eth, snapshot('SOLUSDT', 0.001, 999, 0.2, true)],
    } });
  });
  page.on('request', trackRequest);
  try {
    await page.goto('/autopilot');
    await page.getByRole('button', { name: 'DEEP' }).click();
    const strategy = page.getByRole('region', { name: 'Strategy architect' });
    await strategy.getByText('Perpetual futures research').click();
    const futures = strategy.getByRole('combobox', { name: 'Futures instrument' });
    await expect(futures.getByRole('option')).toHaveCount(3);
    await expect(strategy).toContainText('BTCUSDT perpetual');
    await expect(strategy).toContainText('0.0000%');
    await expect(strategy).toContainText('Mark–index premium (F31 v1)');
    await expect(strategy).toContainText('12.00 bps');
    await expect(strategy).toContainText('Next scheduled funding');
    await expect(strategy).toContainText('15m direction forecast · Measured, uncertified');
    await expect(strategy).toContainText('Bullish 60.0%');
    await expect(strategy).toContainText('0.500 model / 0.667 uniform · 31 observations');
    await expect(strategy).toContainText('Bullish 70%');
    await expect(strategy).toContainText('Uncalibrated');
    await expect(strategy.getByText('Next scheduled funding')).toHaveCount(0, { timeout: 10_000 });
    await expect(strategy).toContainText('12.00 bps');
    const smc = strategy.getByRole('region', { name: 'DEEP SMC structure evidence' });
    await expect(smc).toContainText('100.0000–110.0000 USDT');
    await expect(smc).toContainText('Research only · Abstains');
    await smc.getByText('Evidence limitations').click();
    await expect(smc.getByText('htf bias unaligned')).toBeVisible();

    await futures.selectOption({ label: 'ETHUSDT' });
    await expect(strategy).toContainText('ETHUSDT perpetual');
    await expect(strategy).toContainText('-0.0200%');
    await expect(strategy).not.toContainText('Mark–index premium (F31 v1)');
    await expect(strategy).not.toContainText('Next scheduled funding');
    await expect(strategy).toContainText('Bullish 20.0%');
    await expect(strategy).toContainText('Bullish 30%');
    await expect(strategy).not.toContainText('BTCUSDT perpetual');
    await expect(smc).not.toContainText('100.0000–110.0000 USDT');
    await expect(smc).toContainText('40.0000–50.0000 USDT');
    await expect(page.getByRole('combobox', { name: 'Spot market' })).toHaveValue('BTCUSDT');

    await futures.selectOption({ label: 'SOLUSDT' });
    await expect(strategy).toContainText('Futures evidence is stale or expired.');
    await expect(strategy).not.toContainText('SOLUSDT perpetual');
    await expect(strategy).not.toContainText('ETHUSDT perpetual');
    await expect(smc).not.toContainText('40.0000–50.0000 USDT');
    await expect(smc).toContainText('Awaiting current closed-candle structure evidence');
    await expect(page.locator('.mode')).toHaveText('READ-ONLY');
    expect(mutations).toEqual([]);
  } finally {
    page.off('request', trackRequest);
    await page.unroute(statusPath);
  }
});

test('S51 refreshes on the existing health stream and withdraws bounded evidence at expiry', async ({ browser }) => {
  const context = await browser.newContext({ storageState: await page.context().storageState() });
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const view = await context.newPage();
  let publishSample = false;
  let sampleAt = 0;
  let streamSent = false;
  let releaseStream!: () => void;
  const streamGate = new Promise<void>(resolve => { releaseStream = resolve; });
  const sourceDigest = 'e'.repeat(64);
  const deep = { symbol: 'BTCUSDT', stale: true, error: null, result: null };
  try {
    await view.clock.install();
    // Use real EventSource delivery from an intercepted offline SSE response.
    // Observe delivery before advancing the paused clock through useApi's debounce.
    await view.addInitScript(() => {
      const NativeEventSource = window.EventSource;
      window.EventSource = class extends NativeEventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          this.addEventListener('health', event => {
            if (JSON.parse((event as MessageEvent).data).type === 'deep-research-refresh') {
              document.documentElement.dataset.e2eResearchSse = 'seen';
            }
          });
        }
      };
    });
    await view.route('**/api/stream', async route => {
      await streamGate;
      const body = streamSent ? ': connected\n\n' :
        `event: health\ndata: ${JSON.stringify({ type: 'deep-research-refresh', instrumentId: 'futures:binance-usdm:BTCUSDT', at: sampleAt })}\n\n`;
      streamSent = true;
      return route.fulfill({ contentType: 'text/event-stream', headers: { 'cache-control': 'no-store' }, body });
    });
    await view.route('**/api/choice/dual/status', async (route) => {
      const now = await view.evaluate(() => Date.now());
      const expiresAt = sampleAt + 3000;
      const status = { asOf: now, tradingAuthority: false, fast: { stale: true, result: null }, deep };
      if (!publishSample) return route.fulfill({ json: status });
      return route.fulfill({ json: { ...status, deep: { ...deep,
        stale: false,
        result: {
          symbol: 'BTCUSDT', asOf: now - 100, market: 'CRYPTO_PERPETUAL_FUTURES',
          tradingAuthority: false, source: 'binance-usdm-public-klines',
          state: 'NO_TRADE', reason: 'MISSING_CONFIRMATION', plan: null,
          chartEvidence: { '15m': { trend: 'BULLISH' }, '1h': { trend: 'RANGING' }, '4h': { trend: 'BEARISH' } },
          smcEvidence: {
            version: 'smc-structure-v1', instrument: 'futures:binance-usdm:BTCUSDT', asOf: now - 100,
            expiresAt: now + 8000, tradingAuthority: false, stance: 'ABSTAIN', status: 'INCOMPLETE',
            reasons: ['MISSING_CONFIRMATION'], bias: 'UNALIGNED',
            range: { low: 100, high: 110, equilibrium: 105, zone: 'DISCOUNT',
              anchoredAt: now - 100, evaluatedAt: now - 100, evaluatedPrice: 103 },
            sweep: null, displacement: null,
          },
        },
        marketTruth: { symbol: 'BTCUSDT', tradingAuthority: false, source: 'binance-usdm-public-stream-sample',
          status: 'OBSERVED', observedAt: sampleAt, expiresAt,
          evidence: { sourceDigest,
            depth: { bidLevels: 1, askLevels: 1, bidBaseFp: '2000000000', askBaseFp: '1000000000',
              imbalanceBps: 3333, spreadMilliBps: 100, micropriceFp: '100000000000' },
            flow: { coveredSeconds: 1, aggregatePrints: 2, buyBaseFp: '2000000000', sellBaseFp: '1000000000',
              deltaBaseFp: '1000000000', pointOfControlPriceFp: '100000000000', profileStatus: 'OBSERVED', levels: [] },
          },
        },
        orderFlow: { skillId: 'S51', instrumentId: 'futures:binance-usdm:BTCUSDT', expiresAt, status: 'READY',
          stance: 'ABSTAIN', financialAuthority: false, integrity: { sourceDigest, coveredSeconds: 1, finalizedSeconds: 1 },
          microstructure: {
            scope: 'BOUNDED_USDM_RESEARCH_SAMPLE',
            book: { bestBidFp: '99000000000', bestAskFp: '101000000000', sourceAgeMs: 100, depthSourceAgeMs: 100, spreadMilliBps: 100 },
            tape: { startMs: now - 2000, endMs: now - 1000, durationMs: 1000, aggregatePrints: 2,
              buyBaseFp: '2000000000', sellBaseFp: '1000000000', deltaBaseFp: '1000000000', takerImbalanceBps: 3333 },
            cvdDivergence: null, restingAbsorptionRatio: null, oiFlushPct: null, unavailableReasons: ['INSUFFICIENT_CONTINUITY'],
          },
          features: { valueArea: { lowPriceFp: '100000000000', highPriceFp: '100000000000' },
            sampleCvd: [{ startMs: sampleAt - 2000, endMs: sampleAt - 1000, cumulativeDeltaFp: '1000000000' }] },
        },
      } } });
    });
    await view.goto('/autopilot');
    await view.getByRole('button', { name: 'DEEP' }).click();
    await view.getByText('Perpetual futures research').click();
    const flow = view.getByRole('region', { name: 'DEEP order-flow sample' });
    await expect(flow).toContainText('S51 Order Flow Intelligence');
    await expect(flow).toContainText('Awaiting a fresh Binance USD-M sample');
    const renderedAt = await view.evaluate(() => Date.now());
    await view.clock.pauseAt(renderedAt + 500);
    sampleAt = await view.evaluate(() => Date.now());
    publishSample = true;
    releaseStream();
    await expect(view.locator('html')).toHaveAttribute('data-e2e-research-sse', 'seen');
    await view.clock.runFor(601);
    await expect(flow).toContainText('1 of 1 seconds with prints');
    await expect(flow).toContainText('100–100 USDT');
    await expect(flow).toContainText('Research only · Abstains');
    await expect(flow).toContainText('99 / 101 USDT');
    await expect(flow).toContainText('SMC confirmation unavailable');
    const smc = view.getByRole('region', { name: 'DEEP SMC structure evidence' });
    await expect(smc).toContainText('100.0000–110.0000 USDT');
    await flow.getByText('Sample cumulative delta', { exact: true }).dispatchEvent('click');
    await expect(flow.getByRole('table', { name: 'Sample cumulative delta by second' })).toBeVisible();

    await view.clock.runFor(3000);
    await expect(flow).toContainText('Expired');
    await expect(flow).not.toContainText('100–100 USDT');
    await expect(flow).not.toContainText('99 / 101 USDT');
    await expect(flow.getByRole('table', { name: 'Sample cumulative delta by second' })).toHaveCount(0);
    await expect(smc).toContainText('100.0000–110.0000 USDT');
    await view.clock.runFor(5500);
    await expect(smc).toContainText('EXPIRED');
    await expect(smc).not.toContainText('100.0000–110.0000 USDT');
    await expect(view.locator('.mode')).toHaveText('READ-ONLY');
  } finally { releaseStream(); await context.close(); }
});

test('server readiness explains the disabled session controls and the Live lock', async () => {
  await page.goto('/app');
  const session = page.getByRole('region', { name: 'Trading session' });
  await expect(session.getByRole('status')).toContainText('Paper session blocked');
  // FAST and DEEP report server readiness; neither research pathway is presented as executable.
  const lanes = page.getByRole('group', { name: 'Intelligence view' });
  for (const lane of ['FAST', 'DEEP']) {
    await expect(lanes.getByRole('button', { name: lane })).toContainText('Research only');
    await expect(lanes.getByRole('button', { name: lane })).toHaveAccessibleDescription(/Execution is not certified\./);
  }
  await expect(session.getByText(/No active mandate\. Run Session asks you to authorize capital/)).toBeVisible();
  await expect(session.getByRole('button', { name: 'Run Session' })).toBeDisabled();
  await expect(session.getByRole('button', { name: 'Close Session' })).toBeDisabled();
  await expect(session.getByRole('link', { name: 'Emergency controls' })).toHaveAttribute('href', '/risk');
  await session.getByText('Session readiness checklist').click();
  await expect(session.getByRole('link', { name: 'Review Risk Policy' })).toHaveAttribute('href', '/risk');
  const before = await (await page.request.get('/api/shell')).json();
  const live = page.getByRole('group', { name: 'Execution environment' }).getByRole('button', { name: 'Live locked', exact: true });
  const response = page.waitForResponse((result) => result.url().includes('/api/session/preflight?mind=FAST&environment=LIVE'));
  await live.click();
  expect(await (await response).json()).toMatchObject({ mind: 'FAST', environment: 'LIVE', canRun: false, canClose: false });
  await expect(live).toHaveAttribute('aria-pressed', 'true');
  await expect(session.getByRole('button', { name: 'Run Session' })).toBeDisabled();
  const after = await (await page.request.get('/api/shell')).json();
  expect(after.control).toEqual(before.control);
});

test('Autopilot polls PAPER sample telemetry serially and never reports qualification from a sample', async () => {
  let requests = 0;
  let release!: () => void;
  let started!: () => void;
  const firstStarted = new Promise<void>(resolve => { started = resolve; });
  const firstRelease = new Promise<void>(resolve => { release = resolve; });
  const path = '**/api/session/paper-soak';
  await page.route(path, async route => {
    const attempt = ++requests;
    if (attempt === 1) {
      started();
      await firstRelease;
    }
    const now = Date.now();
    await route.fulfill({ json: {
      schemaVersion: 'mia.paper-soak.telemetry.v1', environment: 'PAPER', sessionState: 'RUNNING',
      capturedAt: now, status: attempt === 1 ? 'STALE_SAMPLE' : 'RECORDED_SAMPLE', detail: 'Recorded sample fixture only.',
      latestObservationAt: now - 1000, recordedSampleHealthy: true, sessionAgeAtObservationMs: 14 * 24 * 3_600_000,
      targetObservationHours: 336, targetVerifiedClosedTrades: 50, continuousOperatingHours: null,
      verifiedClosedTradeCount: null, independentWatchdogUptimeBps: null, zeroDriftVerified: null,
      certified: false, liveAllowed: false,
    } }).catch(() => { /* request may be aborted by environment scope cleanup */ });
  });
  try {
    await page.goto('/app');
    await firstStarted;
    const session = page.getByRole('region', { name: 'Trading session' });
    await session.getByText('PAPER qualification telemetry', { exact: true }).click();
    const soak = session.getByRole('region', { name: 'Prospective PAPER soak' });
    await expect(soak).toContainText('Waiting for telemetry');
    await session.getByText('Session readiness checklist').click();
    const refreshedPaper = page.waitForResponse(r => r.url().endsWith('/api/session/paper-spot'));
    await session.getByRole('button', { name: 'Refresh checks' }).click();
    await session.getByRole('button', { name: 'Refresh checks' }).click();
    await refreshedPaper;
    expect(requests).toBe(1); // two manual reloads queue one fresh request after the held one
    release();
    await expect(soak).toContainText('Recent sample recorded');
    expect(requests).toBe(2);
    await expect(soak).toContainText('Session age at sample (not uptime)');
    await expect(soak).toContainText('Not verified · 336 h target');
    await expect(soak).toContainText('Not verified · 50 target');
    await expect(soak).toContainText('Sample telemetry does not certify continuous operation or authorize trading.');
    await expect(session.getByRole('button', { name: 'Run Session' })).toBeDisabled();
    await page.getByRole('button', { name: 'Live locked', exact: true }).click();
    await expect(soak).toHaveCount(0);
    await expect(session.getByRole('button', { name: 'Run Session' })).toBeDisabled();
  } finally {
    release();
    await page.unroute(path);
  }
});

test('accept risk policy (step-up) → fund → PAPER mode', async () => {
  await page.goto('/risk'); await page.getByPlaceholder('Owner passphrase (step-up)').last().fill(PW);
  await page.getByRole('button', { name: 'Accept policy' }).click(); await expect(page.getByText(/Risk policy v1/)).toBeVisible();
  await page.goto('/bot');
  // Settle the first request against the real offline server, then lose its acknowledgement.
  // Reload recovers the exact UUID by reading its receipt, with no replayed POST.
  const beforeErrors = errors.length;
  let firstRequestId = '';
  let allocationPosts = 0;
  await page.route('**/api/bot/allocation', async route => {
    if (++allocationPosts !== 1) return route.continue();
    firstRequestId = route.request().postDataJSON().requestId;
    const settled = await route.fetch();
    expect(settled.ok()).toBe(true);
    expect((await settled.json()).allocationReceipt).toMatchObject({ ledgerId: 'allocation_' + firstRequestId, replayed: false });
    await route.abort('failed');
  });
  await page.getByRole('button', { name: 'Allocate', exact: true }).click();
  await expect(page.getByText(/Awaiting a verified PAPER allocation receipt/)).toBeVisible();
  expect(firstRequestId).toMatch(/^[0-9a-f-]{36}$/);
  const pendingKey = 'mia.paper-allocation.pending.v1';
  expect(await page.evaluate(key => sessionStorage.getItem(key), pendingKey)).toBe(firstRequestId);
  expect((await (await page.request.get('/api/bot')).json()).account.cash).toBe(10_000);
  // A tab opened on the previous app revision may still contain the old payload.
  await page.evaluate(({ key, requestId }) => sessionStorage.setItem(key, JSON.stringify({ requestId, amount: 10_000, direction: 'DEPOSIT' })),
    { key: pendingKey, requestId: firstRequestId });
  await page.reload();
  await expect(page.getByRole('spinbutton', { name: 'Amount', exact: true })).toBeDisabled();
  await expect(page.getByRole('spinbutton', { name: 'Amount', exact: true })).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Allocate', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Remove', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Check receipt', exact: true })).toBeVisible();
  expect(await page.evaluate(key => sessionStorage.getItem(key), pendingKey)).toBe(firstRequestId);
  const checked = page.waitForResponse(r => r.url().endsWith(`/api/bot/allocation/${firstRequestId}`) && r.request().method() === 'GET');
  await page.getByRole('button', { name: 'Check receipt', exact: true }).click();
  expect(await (await checked).json()).toEqual({ status: 'BOOKED', ledgerId: 'allocation_' + firstRequestId });
  await expect(page.getByText('PAPER allocation receipt confirmed.')).toBeVisible();
  expect(await page.evaluate(key => sessionStorage.getItem(key), pendingKey)).toBeNull();
  expect(allocationPosts).toBe(1);
  await page.unroute('**/api/bot/allocation');
  expect((await (await page.request.get('/api/bot')).json()).account.cash).toBe(10_000);
  await expect(page.getByText('$10,000.00').first()).toBeVisible();
  // Only the deliberately dropped acknowledgement may have produced a browser transport error.
  const expectedErrors = errors.splice(beforeErrors);
  expect(expectedErrors.every(e => /net::ERR_FAILED/.test(e)), expectedErrors.join('\n')).toBe(true);
  await page.getByPlaceholder('Owner passphrase (step-up)').fill(PW);
  await page.getByRole('button', { name: 'Switch to Paper', exact: true }).click();
  await expect(page.locator('.mode')).toHaveText('PAPER');
  await expect(page.getByText('PAPER TRADING — all balances')).toBeVisible();
});

test('BOUNDED LIVE cannot be enabled', async () => {
  await page.goto('/bot');
  const environment = page.getByRole('group', { name: 'Execution environment' });
  await expect(environment.getByRole('button', { name: 'Live locked', exact: true })).toBeVisible();
  const response = await page.request.post('/api/control', { headers: { 'x-mia-csrf': '1' }, data: { mode: 'BOUNDED_LIVE', password: PW } });
  expect(response.status()).toBe(400);
  expect(await response.json()).toMatchObject({ error: expect.stringContaining('BOUNDED_LIVE blocked') });
  await expect(page.locator('.mode')).toHaveText('PAPER');
});

test('an unbooked PAPER allocation can be cancelled and recovered after a lost cancellation reply', async () => {
  const requestId = 'a0000000-0000-4000-8000-000000000093';
  const key = 'mia.paper-allocation.pending.v1';
  const path = `/api/bot/allocation/${requestId}`;
  const beforeErrors = errors.length;
  const cash = async () => (await (await page.request.get('/api/bot')).json()).account.cash;
  const before = await cash();
  await page.goto('/bot');
  await page.evaluate(({ key, requestId }) => sessionStorage.setItem(key, JSON.stringify({ requestId, amount: 123, direction: 'WITHDRAW' })),
    { key, requestId });
  await page.reload();
  const check = page.getByRole('button', { name: 'Check receipt', exact: true });
  const cancel = page.getByRole('button', { name: 'Cancel unbooked request', exact: true });
  await check.click();
  await expect(page.getByText(/No verified receipt yet/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove', exact: true })).toBeDisabled();
  expect(await page.evaluate(key => sessionStorage.getItem(key), key)).toBe(requestId);
  const cancelRoute = `**${path}/finalize`;
  await page.route(cancelRoute, async route => {
    const resolved = await route.fetch();
    expect(await resolved.json()).toEqual({ status: 'CANCELLED', requestId });
    await route.abort('failed');
  });
  try {
    page.once('dialog', dialog => dialog.accept());
    await cancel.click();
    await expect(page.getByText('Failed to fetch', { exact: true })).toBeVisible();
    expect(await page.evaluate(key => sessionStorage.getItem(key), key)).toBe(requestId);
    await page.reload();
    await check.click();
    await expect(page.getByText('Pending PAPER allocation cancelled.', { exact: true })).toBeVisible();
    expect(await page.evaluate(key => sessionStorage.getItem(key), key)).toBeNull();
    await expect(page.getByRole('button', { name: 'Remove', exact: true })).toBeEnabled();
    expect(await cash()).toBe(before);
    const expectedErrors = errors.splice(beforeErrors);
    expect(expectedErrors.every(error => /net::ERR_FAILED/.test(error)), expectedErrors.join('\n')).toBe(true);
  } finally { await page.unroute(cancelRoute); }
});

test('Trader Joe and the portfolio use the recorded paper balance', async () => {
  await page.goto('/trader-joe');
  await page.getByRole('button', { name: 'Paper portfolio' }).click();
  await expect(page.getByRole('log', { name: 'Trader Joe conversation' })).toContainText('Paper equity $10000.00');
  await page.goto('/smart-portfolio');
  await expect(page.getByText('$10,000.00', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('PASS', { exact: true })).toBeVisible();
});

test('V22 view preferences persist, section jumps focus the real targets, and Guardian uses release evidence', async () => {
  await page.goto('/settings');
  const nav = page.getByRole('navigation', { name: 'Settings sections' });
  await nav.getByRole('button', { name: 'Appearance' }).click();
  await expect(page.locator('#appearance')).toBeFocused();
  const motion = page.getByRole('switch', { name: 'Reduce dashboard motion' });
  await expect(motion).toHaveAttribute('aria-checked', 'false');
  await motion.focus();
  await motion.press('Space');
  await expect(motion).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-mia-reduced-motion', 'true');
  await page.reload();
  await expect(motion).toHaveAttribute('aria-checked', 'true');
  const evidence = await page.request.get('/api/qa');
  expect(evidence.ok()).toBe(true);
  const { gates } = await evidence.json();
  const bar = page.getByLabel('Release gates passed');
  await expect(bar).toHaveAttribute('max', String(gates.length));
  await expect(bar).toHaveAttribute('value', String(gates.filter((g: { status: string }) => g.status === 'PASS').length));
  await expect(page.getByText(/This progress does not authorize live execution/)).toBeVisible();

  await page.goto('/smart-portfolio');
  const ranges = page.getByRole('group', { name: 'Equity history range' });
  await ranges.getByRole('button', { name: '7D' }).click();
  await expect(ranges.getByRole('button', { name: '7D' })).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(ranges.getByRole('button', { name: '7D' })).toHaveAttribute('aria-pressed', 'true');
  await ranges.getByRole('button', { name: 'ALL' }).click();
  // Reset the presentation setting for subsequent browser scenarios.
  await page.goto('/settings');
  await motion.click();
  await expect(motion).toHaveAttribute('aria-checked', 'false');
});

test('swipe authorization: Enter in a field, a repeated key or a plain click never authorizes; one explicit press sends one request', async () => {
  // The offline server never enables Run Session, so only the paper-session read model and the run command are
  // stubbed here; this test exercises the browser control, while server rejection is covered in durable-session tests.
  let runs = 0;
  await page.route('**/api/session/paper-spot', (route) => {
    const observedAt = Date.now();
    const expiresAt = observedAt + 45_000;
    return route.fulfill({ json: {
      state: 'CLOSED', canRun: true, canClose: false, checks: [], mandate: null,
      snapshot: {
        environment: 'PAPER', marketScope: 'BINANCE_SPOT', observedAt, expiresAt, readinessExpiresAt: expiresAt,
        session: null, lifecycle: [], runtimeGeneration: { epoch: 1, acquiredAt: observedAt - 1_000, expiresAt },
        entry: { status: 'BLOCKED', reason: 'No PAPER session is authorized.' },
        protection: { status: 'CURRENT', lastCompletedAt: observedAt - 50, expiresAt, reason: 'A protection pass completed.' },
        reconciliation: { status: 'RECONCILED', reason: 'The PAPER account reconciles.' },
      },
      authorization: { maxCapital: 1000, minDurationHours: 1, maxDurationHours: 720 },
    } });
  });
  await page.route('**/api/session/paper-spot/run', (route) => { runs++; return route.fulfill({ json: { state: 'RUNNING' } }); });
  try {
    await page.goto('/autopilot');
    const session = page.getByRole('region', { name: 'Trading session' });
    await session.getByRole('button', { name: 'Run Session' }).click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByText('Withdrawal permission')).toBeVisible();
    await sheet.getByLabel('Authorized capital (USD)').fill('100');
    const credential = sheet.getByPlaceholder('Owner passphrase (step-up)');
    await credential.fill('any passphrase');
    await expect(sheet.getByText('$100.00')).toBeVisible();
    await credential.press('Enter'); await credential.press('Enter');
    await expect(credential).toBeFocused(); // focus never jumps to the handle
    const handle = sheet.getByRole('button', { name: /Swipe to authorize: swipe right, or press Enter/ });
    await handle.click(); // a plain mouse click is not a swipe
    await page.waitForTimeout(300);
    expect(runs).toBe(0);
    const sent = page.waitForRequest('**/api/session/paper-spot/run');
    await handle.focus(); await page.keyboard.press('Enter');
    expect((await sent).postDataJSON()).toMatchObject({ password: 'any passphrase', capitalCeiling: 100, durationHours: 24, expectedSessionVersion: null });
    await page.waitForTimeout(300);
    expect(runs).toBe(1);
  } finally {
    await page.unroute('**/api/session/paper-spot/run'); await page.unroute('**/api/session/paper-spot');
  }
});

test('Trader Joe studio reports the real offline state and keeps accessible monitor links', async () => {
  await page.goto('/trader-joe');
  const studio = page.getByRole('region', { name: 'Trader Joe studio' });
  // Offline server: market data is stale, so Joe must not look busy or connected.
  await expect(studio.getByRole('status')).toContainText('Data disconnected');
  await expect(studio).toHaveAttribute('data-state', 'DISCONNECTED');
  // Two-core or save-data environments start on static artwork until the owner requests 3D.
  const show3d = studio.getByRole('button', { name: 'Show 3D studio' });
  const toggled = await show3d.isVisible();
  if (toggled) {
    await expect(studio.getByRole('img', { name: 'Trader Joe at his workstation' })).toBeVisible();
    await show3d.click();
  }
  // The lazy 3D chunk loads, or the scene reports that WebGL is unavailable; either way the page stays usable.
  await expect(studio.locator('.mia-joe-canvas').or(studio.getByText('3D view unavailable on this device.'))).toBeVisible();
  if (process.env.MIA_E2E_SCREENSHOTS) await studio.screenshot({ path: process.env.MIA_E2E_SCREENSHOTS + '/joe-studio.png' });
  if (toggled) await page.evaluate(() => localStorage.removeItem('mia-joe-3d'));
  for (const name of ['Decision records', 'Market terminal', 'Portfolio']) await expect(studio.getByRole('link', { name })).toBeVisible();
  await studio.getByRole('link', { name: 'Market terminal' }).click();
  await expect(page).toHaveURL(/\/terminal$/);
});

test('Trader Joe explains the real preflight and Academy exposes the capability contracts', async () => {
  await page.goto('/trader-joe');
  await page.getByRole('button', { name: 'FAST paper readiness' }).click();
  const conversation = page.getByRole('log', { name: 'Trader Joe conversation' });
  await expect(conversation).toContainText('FAST · PAPER · Run Session is unavailable');
  await expect(conversation).toContainText('Source: Autopilot session preflight.');

  await page.goto('/academy');
  await page.getByRole('tab', { name: 'Memory', exact: true }).click();
  await page.getByText('Autopilot capability evidence · 11').click();
  await page.getByText('Settings capability evidence · 7').click();
  await expect(page.getByRole('rowheader', { name: 'holder map' })).toBeVisible();
  const release = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'release gates' }) });
  await release.getByText('View source and freshness').click();
  await expect(release).toContainText('releaseGates()');
});

test('Academy distinguishes verified F48 estimates from older experiment records', async () => {
  const listPath = '**/api/academy/experiments';
  const detailPath = '**/api/academy/experiments/math50-*';
  const entries = ['math50-current', 'math50-legacy'].map((id, i) => ({
    id, kind: 'strategy_walkforward', hypothesis: i === 0 ? 'F48 study' : 'Historical study',
    dataset: { symbol: 'BTCUSDT', interval: '1h', bars: 800 }, created_at: Date.now(),
    verdict: 'INCONCLUSIVE', integrity: 'VERIFIED', limitations: [], reproduce: {},
  }));
  await page.route(listPath, route => route.fulfill({ json: entries }));
  await page.route(detailPath, route => {
    const current = route.request().url().endsWith(entries[0].id);
    return route.fulfill({ json: { ...entries[current ? 0 : 1], results: current ? { outOfSampleAggregate: {
      expectedShortfall: { formulaId: 'F48', formulaVersion: '1', unit: 'R', lossConvention: 'NEGATIVE_NET_R',
        population: 'RETAINED_CLOSED_BACKTEST_TRADES', alpha: 0.95, availability: 'ESTIMATED',
        scenarioCount: 27, value: 1.25, financialAuthority: false },
    } } : {} } });
  });
  try {
    await page.goto('/academy');
    await page.getByRole('tab', { name: 'Research lab', exact: true }).click();
    const studies = page.getByRole('button', { name: 'Open experiment strategy_walkforward' });
    await studies.filter({ hasText: 'F48 study' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Historical expected shortfall (F48 v1)');
    await expect(dialog).toContainText('1.250 R loss · 95% confidence level · 27 retained simulated trades');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await studies.filter({ hasText: 'Historical study' }).click();
    await expect(dialog).toContainText('Unavailable for this experiment');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  } finally {
    await page.unroute(listPath);
    await page.unroute(detailPath);
  }
});

test('status ribbon goes STALE (never green) when the server stops answering, then recovers', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: await page.context().storageState() }); // own tab: aborted requests are expected noise here
  const p = await ctx.newPage();
  await p.clock.install();
  await p.goto('/app');
  const ribbon = p.getByRole('group', { name: 'Autopilot status' });
  await expect(ribbon.locator('[data-seg=mode] .mode')).toHaveText('PAPER');
  await p.route('**/api/shell', (r) => r.abort());
  await p.clock.fastForward('01:00');
  await expect(p.getByRole('alert').filter({ hasText: 'Lost contact with the MIA server' })).toBeVisible();
  await expect(ribbon.locator('[data-seg=link]')).toHaveText(/LOST/);
  await expect(ribbon.locator('[data-seg=mode] .mode')).toHaveText('PAPER · STALE');
  await expect(ribbon.locator('[data-tone=ok]')).toHaveCount(0);
  await p.unroute('**/api/shell');
  await p.clock.fastForward('00:16');
  await expect(p.getByText('Lost contact with the MIA server')).toHaveCount(0);
  await expect(ribbon.locator('[data-seg=mode] .mode')).toHaveText('PAPER');
  await ctx.close();
});

test('QHEF latency cockpit shows truthful venue state, polling controls and owner reset', async () => {
  await page.goto('/qhef');
  const cockpit = page.getByRole('region', { name: 'Latency and Reliability Cockpit' });
  await expect(cockpit).toBeVisible();
  await expect(cockpit.getByText('REST_POLLING')).toBeVisible();
  await expect(cockpit.getByText('Not instrumented').first()).toBeVisible();
  const polling = cockpit.getByRole('combobox', { name: 'Latency polling interval' });
  await polling.selectOption('0');
  await expect(cockpit.getByText('Updates paused')).toBeVisible();
  const [reset] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/telemetry/latency/reset') && r.request().method() === 'POST'),
    cockpit.getByRole('button', { name: 'Reset latency telemetry' }).click(),
  ]);
  expect(reset.status()).toBe(200);
  await polling.selectOption('1000');
  await expect(cockpit.getByText('Polling every 1000 ms')).toBeVisible();
  await expect(cockpit.getByRole('alert')).toHaveCount(0);
});

for (const r of ROUTES) {
  test(`renders ${r}`, async () => {
    await page.goto(r); await expect(page.locator('h1')).toBeVisible(); await page.waitForTimeout(400);
    await expect(page.locator('[role=alert]')).toHaveCount(0); // no API error lines
  });
}

test('command palette navigates and runs a risk-reducing action', async () => {
  await page.goto('/app'); await expect(page.locator('h1')).toBeVisible(); await page.keyboard.press('Control+k');
  const box = page.getByRole('dialog', { name: 'Command palette' }); await expect(box).toBeVisible();
  await box.getByRole('textbox', { name: 'Command', exact: true }).fill('security'); await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/security$/); await expect(page.locator('h1')).toHaveText('Security Center');
  await page.keyboard.press('Control+k'); await page.getByRole('textbox', { name: 'Command', exact: true }).fill('pause new'); await page.keyboard.press('Enter');
  await expect(page.locator('.mode')).toHaveText('PAUSED · PAPER');
});

test('Bot resume and strategy re-enable refuse a wrong passphrase, then succeed', async () => {
  await page.goto('/bot'); const passphrase = page.getByPlaceholder('Owner passphrase (step-up)');
  await expect(page.locator('.mode')).toHaveText('PAUSED · PAPER');
  const resume = page.getByRole('button', { name: 'Resume', exact: true });
  await refuseStepUp(resume, passphrase, '/api/control');
  await expect(page.locator('.mode')).toHaveText('PAUSED · PAPER');
  expect((await (await page.request.get('/api/shell')).json()).control.pausedNewOrders).toBe(true);
  await passphrase.fill(PW); await resume.click();
  await expect(page.locator('.mode')).toHaveText('PAPER'); await expect(passphrase).toHaveValue('');

  const strategy = page.getByRole('row').filter({ hasText: 'Trend Pullback' });
  await strategy.getByRole('button', { name: 'Revoke', exact: true }).click();
  const reenable = strategy.getByRole('button', { name: 'Re-enable', exact: true }); await expect(reenable).toBeVisible();
  await refuseStepUp(reenable, passphrase, '/api/control');
  expect((await (await page.request.get('/api/shell')).json()).control.disabledStrategies).toContain('trend_pullback');
  await passphrase.fill(PW); await reenable.click();
  await expect(strategy.getByRole('button', { name: 'Revoke', exact: true })).toBeVisible(); await expect(passphrase).toHaveValue('');
  expect((await (await page.request.get('/api/shell')).json()).control.disabledStrategies).not.toContain('trend_pullback');
});

test('Risk resume refuses a wrong passphrase, then succeeds', async () => {
  await page.goto('/risk');
  await page.getByRole('button', { name: 'Pause new orders', exact: true }).click(); await expect(page.locator('.mode')).toHaveText('PAUSED · PAPER');
  const passphrase = page.getByPlaceholder('Owner passphrase (step-up)').first(); const resume = page.getByRole('button', { name: 'Resume new orders (step-up)', exact: true });
  await refuseStepUp(resume, passphrase, '/api/control');
  await expect(page.locator('.mode')).toHaveText('PAUSED · PAPER');
  await passphrase.fill(PW); await resume.click(); await expect(page.locator('.mode')).toHaveText('PAPER'); await expect(passphrase).toHaveValue('');
});

test('Lab promotion refuses a wrong passphrase, then succeeds; suspension needs only a session', async () => {
  await page.goto('/lab');
  const strategy = page.getByRole('row').filter({ hasText: 'Trend Pullback' }); const passphrase = page.getByPlaceholder('Owner passphrase (step-up)');
  await expect(strategy.getByText('RESEARCH', { exact: true })).toBeVisible();
  const promote = strategy.getByRole('button', { name: 'Promote to paper', exact: true });
  await refuseStepUp(promote, passphrase, '/api/lab/strategy/trend_pullback/status');
  await expect(strategy.getByText('RESEARCH', { exact: true })).toBeVisible();
  expect((await (await page.request.get('/api/lab')).json()).strategies.find((s: { id: string }) => s.id === 'trend_pullback').status).toBe('RESEARCH');
  await passphrase.fill(PW); await promote.click(); await expect(strategy.getByText('PAPER', { exact: true })).toBeVisible(); await expect(passphrase).toHaveValue('');
  await strategy.getByRole('button', { name: 'Suspend', exact: true }).click(); await expect(strategy.getByText('SUSPENDED', { exact: true })).toBeVisible();
});

test('Lab batch retries rate limits and reports partial results', async ({ browser }) => {
  const context = await browser.newContext({ storageState: await page.context().storageState() });
  try {
    await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    const lab = await context.newPage();
    const now = Date.now();
    await lab.clock.install({ time: now });
    const attempted: string[] = [];
    await lab.route('**/api/lab', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), universe: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] } });
    });
    await lab.route('**/api/lab/backtest', async route => {
      const { symbol } = route.request().postDataJSON();
      attempted.push(symbol);
      if (attempted.length === 1) return route.fulfill({ status: 429, headers: { 'retry-after': '1' }, json: { error: 'rate limit' } });
      if (symbol === 'ETHUSDT') return route.fulfill({ status: 502, json: { error: 'upstream market-data provider unavailable (binance)' } });
      return route.fulfill({ json: {} });
    });

    await lab.goto('/lab');
    const batch = lab.getByRole('button', { name: 'Run first 3 symbols' });
    await expect(batch).toBeEnabled();
    await lab.clock.pauseAt(now + 60_000);
    await batch.click();
    await expect(lab.getByRole('status').filter({ hasText: 'Waiting for the rate limit' })).toBeVisible();
    await expect(lab.getByRole('button', { name: 'Run', exact: true })).toBeDisabled();
    await lab.clock.runFor(999);
    expect(attempted).toEqual(['BTCUSDT']);
    await lab.clock.runFor(1);
    await expect.poll(() => attempted).toEqual(['BTCUSDT', 'BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
    await expect(lab.getByText(/2 of 3 backtests completed.*ETHUSDT.*upstream market-data provider unavailable/)).toBeVisible();
    await expect(lab.getByRole('button', { name: 'Run first 3 symbols' })).toBeEnabled();
  } finally {
    await context.close();
  }
});

test('Intelligence quarantine release refuses a wrong passphrase, then succeeds', async () => {
  await page.goto('/intelligence');
  const worker = page.getByRole('row').filter({ has: page.getByRole('button', { name: 'Release', exact: true }) }).first();
  await expect(worker.getByText('QUARANTINED', { exact: true })).toBeVisible(); const id = await worker.getByRole('cell').first().innerText();
  const passphrase = page.getByPlaceholder('Owner passphrase (step-up)'); const release = worker.getByRole('button', { name: 'Release', exact: true });
  await refuseStepUp(release, passphrase, `/api/workers/${id}/release`);
  expect((await (await page.request.get('/api/intelligence')).json()).workers.find((w: { id: string }) => w.id === id).quarantined).toBe(true);
  await passphrase.fill(PW); await release.click(); await expect(page.getByRole('button', { name: 'Release', exact: true })).toHaveCount(0);
  expect((await (await page.request.get('/api/intelligence')).json()).workers.find((w: { id: string }) => w.id === id).quarantined).toBe(false);
  await expect(passphrase).toHaveCount(0);
});

test('trading history CSV export downloads', async () => {
  await page.goto('/history');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export orders CSV' }).click()]);
  expect(dl.suggestedFilename()).toBe('mia-orders-paper.csv');
});

test('terminal displays chart intelligence evidence and invalidation', async () => {
  await page.route('**/api/instrument/CHARTFIXTURE?interval=1h', async route => route.fulfill({ json: {
    instrument: { base: 'CHARTFIXTURE', symbol: 'CHARTFIXTURE' }, cross: {}, candles: [], indicators: [],
    chartIntelligence: { status: 'VALID', trend: 'UNKNOWN', note: 'Fixture evidence only; confidence is not calibrated.', issues: [], detections: [{ kind: 'BREAKOUT_UP', confidence: 0.6, calibration: 'NOT_CALIBRATED', boundaries: { low: 100, high: 105 }, evidence: ['close=105'], method: 'Prior 20-bar high', invalidation: 'Close back below 100', expiresAt: 3600000 }] }
  } }));
  await page.goto('/terminal/CHARTFIXTURE');
  await expect(page.getByText('Chart intelligence · closed candles')).toBeVisible();
  await expect(page.getByRole('cell', { name: /BREAKOUT_UP/ })).toBeVisible();
  await expect(page.getByText('Close back below 100')).toBeVisible();
  await expect(page.getByText(/60% rule strength/)).toBeVisible();
  await page.unroute('**/api/instrument/CHARTFIXTURE?interval=1h');
});

test('academy: upload a document, see it indexed, search it with a cited source', async () => {
  await page.goto('/academy');
  await expect(page.getByText('Knowledge is evidence, not authority')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Trading and Exchanges' })).toBeVisible(); // catalog, AWAITING DOCUMENT
  await page.getByRole('tab', { name: 'Library' }).click();
  // Synthetic study note written for this test.
  await page.getByLabel('Document file').setInputFiles({ name: 'e2e-notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# E2E Volatility Notes\n\nVolatility clustering means large price changes tend to be followed by large changes, and quiet periods by quiet periods.') });
  await page.getByRole('button', { name: 'Upload' }).click();
  await expect(page.getByText('Uploaded — processing in the background.')).toBeVisible();
  await expect(page.getByRole('cell', { name: /E2E Volatility Notes/ })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('INDEXED', { exact: true }).first()).toBeVisible({ timeout: 10_000 });
  await page.getByRole('tab', { name: 'Search & ask' }).click();
  await page.getByLabel('Query').fill('volatility clustering');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText(/E2E Volatility Notes, chapter/).first()).toBeVisible();
  await page.getByRole('button', { name: 'What does the research say?' }).click();
  await expect(page.getByText(/Extractive mode|LLM answer/)).toBeVisible();
});

test('overview dashboard shows account, market intelligence, risk monitor, data sources and activity from the backend', async () => {
  await page.goto('/overview');
  for (const t of ['Paper account', 'Market intelligence', 'Risk monitor', 'Data sources', 'Activity', 'Trader Joe daily briefing']) await expect(page.getByText(t, { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Equity', { exact: true })).toBeVisible();
  await expect(page.getByRole('meter', { name: 'Daily loss' })).toBeVisible(); // policy accepted earlier in this suite
  await expect(page.getByText(/gates passed — live execution LOCKED/)).toBeVisible();
});

test('DITAS execution quality tab lists actual paper orders only', async () => {
  await page.goto('/ditas');
  await page.getByRole('tab', { name: 'Execution quality' }).click();
  await expect(page.getByText('Paper execution quality')).toBeVisible();
  await expect(page.getByText(/Actual paper OMS records only/)).toBeVisible();
});

test('DITAS intelligence evaluation reports areas without evidence honestly', async () => {
  await page.goto('/ditas');
  await page.getByRole('tab', { name: 'Intelligence evaluation' }).click();
  await expect(page.getByText('BrainOS intelligence evaluation')).toBeVisible();
  await expect(page.getByText('PROBABILITY', { exact: true })).toBeVisible();
  await expect(page.getByText('NEEDS_EVIDENCE').first()).toBeVisible();
  await expect(page.getByText(/Research scores and QCI votes are not probabilities/)).toBeVisible();
  await expect(page.getByText('Evidence coverage')).toBeVisible();
  await expect(page.getByText(/Session to settled outcome, every link checked/)).toBeVisible();
  await expect(page.getByText('Evidence integrity')).toBeVisible();
  await expect(page.getByText('ENTRIES ALLOWED')).toBeVisible();
  await expect(page.getByText(/Exits and stops keep running/)).toBeVisible();
});

test('no console errors anywhere', async () => { expect(errors, errors.join('\n')).toEqual([]); });

test('mobile layout has no horizontal overflow', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: await page.context().storageState() });
  const m = await ctx.newPage();
  for (const r of ['/', '/app', '/scanner', '/bot', '/risk', '/lab', '/intelligence', '/qhef', '/history', '/academy']) { await m.goto(r); await expect(m.locator('h1')).toBeVisible(); expect(await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), r).toBe(true); }
  await expect(m.getByRole('group', { name: 'Autopilot status' }).locator('[data-seg=live]')).toBeInViewport();
  for (const r of ['/smart-portfolio', '/trader-joe', '/settings']) {
    await m.goto(r);
    await expect(m.locator('.mia-section-index-select')).toBeVisible();
    expect(await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), r).toBe(true);
  }
  await m.goto('/autopilot');
  const environment = m.getByRole('group', { name: 'Execution environment' });
  const paper = environment.getByRole('button', { name: 'Paper', exact: true });
  const live = environment.getByRole('button', { name: 'Live locked', exact: true });
  await expect(paper).toBeInViewport();
  await expect(m.getByRole('button', { name: 'Run Session' })).toBeInViewport();
  await expect(m.getByText('Market data is stale or disconnected')).toBeInViewport();
  await paper.focus();
  await m.keyboard.press('Tab');
  await expect(live).toBeFocused();
  const chart = await m.getByRole('heading', { name: 'FAST market view' }).boundingBox();
  const positions = await m.getByRole('heading', { name: 'Open positions', exact: true }).boundingBox();
  const timeline = await m.getByRole('heading', { name: 'Session timeline' }).boundingBox();
  const controls = await m.getByRole('region', { name: 'Trading session' }).boundingBox();
  expect(controls!.y).toBeLessThan(timeline!.y);
  expect(timeline!.y).toBeLessThan(chart!.y);
  expect(chart!.y).toBeLessThan(positions!.y);
  await ctx.close();
});

test('Connections separates process usage, the MIA cap, and unknown upstream allowances', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: await page.context().storageState() });
  const connections = await context.newPage();
  let unavailable = false;
  const since = Date.UTC(2026, 11, 5, 10);
  try {
    await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await connections.route('**/api/connections', route => unavailable
      ? route.fulfill({ status: 503, json: { error: 'Connections currently unavailable' } })
      : route.fulfill({ json: { providers: [], latency: [], usage: { scope: 'PROCESS', since, providers: [
        { id: 'anthropic', dispatchedRequests: 5, tokenReportedResponses: 4, reportedInputTokens: 120, reportedOutputTokens: 45 },
        { id: 'binance', dispatchedRequests: 8, tokenReportedResponses: 0, reportedInputTokens: null, reportedOutputTokens: null },
      ], anthropicDailyBudget: { scope: 'SHARED_SQLITE_DATABASE', state: 'EXHAUSTED', limit: 7, used: 7,
        resetsAt: Date.UTC(2026, 11, 6) } } } }));
    await connections.goto('/connections');
    await expect(connections.getByRole('heading', { name: 'API usage', exact: true })).toBeVisible();
    await expect(connections.getByText(/provider account quotas and billing are unknown/i)).toBeVisible();
    const budget = connections.getByLabel('Anthropic daily request cap');
    await expect(budget.getByText('Exhausted', { exact: true })).toBeVisible();
    await expect(budget.getByText('7', { exact: true })).toHaveCount(2);
    const usage = connections.getByRole('table', { name: 'Provider requests and reported tokens' });
    await expect(usage.getByRole('row', { name: /anthropic/i }).getByRole('cell', { name: '120', exact: true })).toBeVisible();
    await expect(usage.getByRole('row', { name: /binance/i }).getByRole('cell', { name: 'Unknown', exact: true })).toHaveCount(2);
    await expect.poll(() => connections.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    unavailable = true;
    await connections.reload();
    await expect(connections.getByText('Current API usage is unavailable.')).toBeVisible();
    await expect(usage).toHaveCount(0);
  } finally { await context.close(); }
});
