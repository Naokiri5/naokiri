import { expect, test } from '@playwright/test';
import type { MarketEma } from '../web/src/marketEma';

const hour = 3_600_000;
const instrument = { id: 'crypto:binance:BTCUSDT', symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT' };
const emaValues = /EMA20 \(blue\) 102\.50* · EMA50 \(violet\) 98\.750*(?![\d.])/;
const featureValues = /^102\.50* \/ 98\.750* \/ 95(?:\.0+)?$/;

function chartFixture() {
  const formingTime = Math.floor(Date.now() / hour) * hour;
  const closed = Array.from({ length: 60 }, (_, i) => ({
    t: formingTime - (60 - i) * hour, o: 99, h: i === 57 ? 110 : 106, l: 98, c: 100, v: 50,
  }));
  const observedAt = formingTime + 1_000;
  const points = closed.map(({ t }) => ({ t, ema20: 102.5, ema50: 98.75, knownAt: t + hour + 50 }));
  return {
    instrument, cross: {}, indicators: [], prints: [],
    candles: [...closed, { t: formingTime, o: 100, h: 9999, l: 97, c: 9999, v: 100, forming: true }],
    features: { t: closed[59].t, ema20: 666, ema50: 777, ema200: 95 },
    emaSeries: { schemaVersion: 'mia.chart-ema.v1', instrumentId: instrument.id, interval: '1h',
      state: 'AVAILABLE', observedAt, formulaId: 'F02', formulaVersion: '1', points } satisfies MarketEma,
    chartIntelligence: { instrument: instrument.id, timeframe: '1h', asOf: observedAt, status: 'VALID', trend: 'UNKNOWN', issues: [], detections: [],
      atrSlope: { formulaId: 'F18', formulaVersion: '1', unit: 'ATR_PER_BAR', lookbackBars: 20,
        windowStart: closed[40].t, t: closed[59].t, knownAt: formingTime + 50, slopePerBar: 0, atr14: 8.25, value: 0 },
      confirmedPivots: [{ formulaId: 'F17', formulaVersion: '1', kind: 'HIGH', price: 110, t: closed[57].t,
        confirmedAt: formingTime, knownAt: formingTime + 50, inputBars: closed.slice(-5).map(({ t }) => t) }] },
  };
}

test.beforeEach(async ({ page }) => {
  const auth = await (await page.request.get('/api/auth/state')).json();
  const response = await page.request.post(auth.setup ? '/api/auth/login' : '/api/auth/setup', { data: { password: 'e2e owner passphrase' } });
  expect(response.ok()).toBe(true);
});

test('Terminal displays canonical closed-bar EMA and clears pivots and overlays on blocked evidence', async ({ page }) => {
  await page.clock.install();
  let state: MarketEma['state'] = 'AVAILABLE';
  const fixture = chartFixture();
  await page.route('**/api/instrument/BTCUSDT?interval=1h', (route) => route.fulfill({ json: {
    ...fixture, emaSeries: { ...fixture.emaSeries, state },
  } }));

  await page.goto('/terminal/BTCUSDT');
  const chart = page.getByRole('img', { name: 'Candlestick price chart' });
  await expect(chart.locator('canvas').first()).toBeVisible();
  await expect(page.getByText('The most recent candle may still be forming.', { exact: false })).toBeVisible();
  const ema = page.getByRole('group', { name: 'BrainOS closed-candle EMA' });
  const slope = page.getByRole('group', { name: 'ATR-normalized slope' });
  const pivots = page.getByText('Confirmed chart pivots (F17 v1)', { exact: true });
  await expect(ema).toContainText('F02 v1');
  await expect(ema).toContainText(emaValues);
  await expect(ema).not.toContainText('9999');
  await expect(page.getByText(featureValues)).toBeVisible();
  await expect(slope).toContainText('ATR-normalized slope (F18 v1)');
  await expect(slope).toContainText('0.0000 ATR per bar · 20 closed bars · Research only');
  await pivots.click();
  await expect(page.getByText(/High 110(?:\.0+)? at .* · Confirmed .* · Known/)).toBeVisible();

  state = 'STALE';
  await page.clock.fastForward(15_100);
  await expect(ema).toContainText('Historical values from stale candles');
  await expect(pivots).toHaveCount(0);
  await expect(slope).toHaveCount(0);

  state = 'INTEGRITY_BLOCKED';
  await page.clock.fastForward(15_100);
  await expect(ema).toHaveText('BrainOS EMA unavailable while candle integrity is blocked.');
  await expect(chart.locator('canvas').first()).toBeVisible();
  await expect(page.getByText(featureValues)).toHaveCount(0);
  await expect(pivots).toHaveCount(0);
  await expect(slope).toHaveCount(0);
});

test('DEEP spot uses the same canonical EMA and discards it while switching interval', async ({ page }) => {
  const fixture = chartFixture();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/instrument/BTCUSDT?interval=*', async (route) => {
    const interval = new URL(route.request().url()).searchParams.get('interval');
    if (interval === '4h') await release.promise;
    return route.fulfill({ json: fixture });
  });

  await page.goto('/autopilot');
  await page.getByRole('group', { name: 'Intelligence view' }).getByRole('button', { name: 'DEEP' }).click();
  const ema = page.getByRole('group', { name: 'BrainOS closed-candle EMA' });
  await expect(ema).toContainText(emaValues);
  try {
    await page.getByRole('group', { name: 'Chart timeframe' }).getByRole('button', { name: '4h' }).click();
    await expect(page.getByText('Loading candles…', { exact: true })).toBeVisible();
    await expect(ema).toHaveCount(0);
  } finally {
    release.resolve();
  }
  // The wrong-interval fixture is refused even after a successful HTTP response.
  await expect(ema).toHaveText('BrainOS EMA unavailable.');
});
