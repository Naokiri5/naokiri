import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetDualResearchForTests, dualResearchStatus, runDualResearchPass } from '../src/choice/dualRuntime.js';
import { config } from '../src/config.js';
import { all, closeDb, get, run } from '../src/db/db.js';
import { captureObservedDirectionInput, verifyObservedDirectionInput } from '../src/ditas/directionInput.js';
import { verifyDueForecasts } from '../src/ditas/forecastVerifier.js';
import { memoryDetail, verifyMemory } from '../src/ditas/memory.js';
import { calibrationFor, registerDirectionForecast } from '../src/ditas/service.js';
import { INTERVAL_MS, type Candle, type Interval } from '../src/market/types.js';
import { market } from '../src/market/store.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import { FUTURES_CONTEXT_MAX_AGE_MS, parseFuturesMarketContext,
  type FuturesResearchSnapshot, type FuturesResearchSymbol } from '../src/providers/binanceFuturesResearch.js';
import { freshDb } from './helpers.js';

const START = Date.UTC(2026, 10, 23, 12, 0, 5);
const CAPTURE = START + 1_000;
const CUTOFF = START - 2_000;
let offline: boolean;

function bars(horizon: Interval, cutoff: number): Candle[] {
  const width = INTERVAL_MS[horizon];
  const boundary = Math.floor(cutoff / width) * width;
  return Array.from({ length: 80 }, (_, i) => {
    const t = boundary - (80 - i) * width;
    return { t, o: 100, h: 105, l: 95, c: 100, v: 1, closeTime: t + width - 1 };
  });
}

function fixtureSnapshot(symbol: FuturesResearchSymbol, cutoff: number): FuturesResearchSnapshot {
  return { symbol, market: 'CRYPTO_PERPETUAL_FUTURES', source: 'binance-usdm-public-klines', asOf: cutoff,
    candles: { '15m': bars('15m', cutoff), '1h': bars('1h', cutoff), '4h': bars('4h', cutoff) } };
}

async function capture(observePremium = false) {
  const state = await runDualResearchPass(async (symbol, cutoff) => {
    vi.setSystemTime(CAPTURE);
    const snapshot = fixtureSnapshot(symbol, cutoff!);
    if (observePremium) snapshot.context = parseFuturesMarketContext(symbol, {
      symbol, time: START, markPrice: '101', indexPrice: '100', nextFundingTime: CAPTURE + 2_000,
    }, null, CAPTURE, CAPTURE);
    return snapshot;
  });
  const result = state.directionForecastCaptures.find(({ forecast }) => forecast.horizon === '15m');
  expect(result).toBeDefined();
  return result!;
}

describe('CORTEX observed futures input lineage', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    offline = config.offline;
    config.offline = true;
    market.reset();
    _resetDualResearchForTests();
    freshDb(false);
  });

  afterEach(() => {
    closeDb();
    market.reset();
    _resetDualResearchForTests();
    config.offline = offline;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('registers a local prefix once and scores the independently observed bar using the original event', async () => {
    const { forecast, inputLineage } = await capture();
    expect(inputLineage).toMatchObject({ capturedAt: CAPTURE, closedBarCutoffAt: CUTOFF, instrumentId: 'futures:binance-usdm:BTCUSDT' });
    expect(forecast.asOf).toBe(CAPTURE);
    expect(dualResearchStatus(CAPTURE - 1).deep.result?.directionForecasts['15m']).toBeUndefined();
    expect(verifyObservedDirectionInput(forecast, inputLineage, CAPTURE)).toBe(true);

    const fence = acquireOrRenewLease('engine', 'lineage', 3_600_000)!;
    const record = registerDirectionForecast(forecast, fence, inputLineage)!;
    expect(registerDirectionForecast(forecast, fence, inputLineage)).toEqual(record);
    const event = get<{ id: string; payload: string }>("SELECT id,payload FROM ditas_events WHERE kind='DIRECTION_FORECAST'")!;
    expect(JSON.parse(event.payload).inputLineage).toEqual(inputLineage);
    const receipt = memoryDetail(event.id)?.event.payload.inputLineage;
    expect(receipt).toMatchObject({ inputHash: inputLineage.inputHash, barCount: 80 });
    expect(receipt).not.toHaveProperty('bars');
    expect(verifyMemory().ok).toBe(true);

    config.offline = false;
    const width = INTERVAL_MS['15m'];
    vi.setSystemTime(forecast.targetAt + 2001);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([
      [forecast.targetAt - width, '100', '105', '95', '104', '1', forecast.targetAt - 1],
    ]))));
    expect(await verifyDueForecasts(fence)).toMatchObject({ settled: 1 });
    expect(await verifyDueForecasts(fence)).toMatchObject({ settled: 0 });
    expect(await calibrationFor(record.cohort)).toMatchObject({ sample: 1, sourceVerified: {
      inputEvidence: { locallyObserved: 1, legacy: 0, excluded: 0 }, tradingAuthority: false, automaticPromotion: false,
    } });
    vi.setSystemTime(forecast.targetAt + 2000);
    expect(await calibrationFor(record.cohort)).toMatchObject({ sample: 0, sourceVerified: {
      inputEvidence: { locallyObserved: 0, legacy: 0, excluded: 1 },
    } });
    vi.setSystemTime(forecast.targetAt + 2001);

    run('DROP TRIGGER ditas_outcomes_no_update');
    run("UPDATE ditas_outcomes SET payload=json_set(payload,'$.score.brierScore',0) WHERE forecast_id=?", record.id);
    expect(await calibrationFor(record.cohort)).toMatchObject({ sample: 0, sourceVerified: {
      inputEvidence: { locallyObserved: 0, legacy: 0, excluded: 1 },
    } });
    for (const table of ['orders', 'fills', 'positions', 'ledger_entries']) expect(all('SELECT * FROM ' + table)).toHaveLength(0);
  });

  it('publishes premium and schedule only while current and preserves the persisted forecast and event bytes', async () => {
    const baseline = await capture();
    const fence = acquireOrRenewLease('engine', 'premium-lineage', 3_600_000)!;
    const original = registerDirectionForecast(baseline.forecast, fence, baseline.inputLineage)!;
    expect(original).toBeTruthy();
    const persisted = () => ({
      forecasts: all('SELECT * FROM ditas_forecasts'),
      events: all("SELECT * FROM ditas_events WHERE kind='DIRECTION_FORECAST'"),
    });
    const before = persisted();
    expect(before.forecasts).toHaveLength(1);
    expect(before.events).toHaveLength(1);

    _resetDualResearchForTests();
    vi.setSystemTime(START);
    const after = await capture(true);
    expect(after).toEqual(baseline);
    expect(registerDirectionForecast(after.forecast, fence, after.inputLineage)).toEqual(original);
    expect(persisted()).toEqual(before);
    expect(dualResearchStatus(CAPTURE - 1).deep.result?.marketContext).not.toHaveProperty('markIndex');
    expect(dualResearchStatus(CAPTURE - 1).deep.result?.marketContext).not.toHaveProperty('fundingSchedule');
    const viewed = dualResearchStatus(CAPTURE);
    expect(viewed.deep.result).toMatchObject({ tradingAuthority: false, marketContext: {
      markIndex: { symbol: 'BTCUSDT', premiumBps: 100 }, fundingSchedule: { expiresAt: CAPTURE + 2_000 },
    } });
    expect(viewed.deepInstruments.filter(item => item.result?.marketContext.markIndex).map(item => item.symbol)).toEqual(['BTCUSDT']);
    const earlierExpiry = dualResearchStatus(CAPTURE + 2_000).deep.result?.marketContext;
    expect(earlierExpiry).not.toHaveProperty('fundingSchedule');
    expect(earlierExpiry?.markIndex?.premiumBps).toBe(100);
    expect(dualResearchStatus(START + FUTURES_CONTEXT_MAX_AGE_MS).deep.result?.marketContext).not.toHaveProperty('markIndex');
    for (const table of ['orders', 'fills', 'positions', 'ledger_entries'])
      expect(all('SELECT * FROM ' + table)).toHaveLength(0);
  });

  it('rejects a changed or future-visible prefix and excludes an elapsed target before building a claim', async () => {
    const { forecast, inputLineage } = await capture();
    const changed = structuredClone(inputLineage);
    changed.bars[0][4] = 103;
    expect(verifyObservedDirectionInput(forecast, changed, CAPTURE)).toBe(false);
    const future = captureObservedDirectionInput(forecast, bars('15m', forecast.targetAt), CUTOFF)!;
    expect(verifyObservedDirectionInput(forecast, future, CAPTURE)).toBe(false);
    const fence = acquireOrRenewLease('engine', 'lineage', 3_600_000)!;
    expect(() => registerDirectionForecast(forecast, fence, changed)).toThrow('invalid prospective direction input lineage');
    expect(all('SELECT * FROM ditas_forecasts')).toHaveLength(0);

    _resetDualResearchForTests();
    vi.setSystemTime(forecast.targetAt - 1);
    const state = await runDualResearchPass(async (symbol, cutoff) => {
      vi.setSystemTime(forecast.targetAt);
      return fixtureSnapshot(symbol, cutoff!);
    });
    expect(state.directionForecastCaptures.some(({ forecast }) => forecast.horizon === '15m')).toBe(false);
  });

  it('rolls back both evidence rows if the target expires before the fenced transaction finishes', async () => {
    const { forecast, inputLineage } = await capture();
    const fence = acquireOrRenewLease('engine', 'lineage', 3_600_000)!;
    vi.spyOn(Date, 'now').mockImplementation(() => get('SELECT id FROM ditas_forecasts LIMIT 1') ? forecast.targetAt : CAPTURE);
    expect(registerDirectionForecast(forecast, fence, inputLineage)).toBeNull();
    expect(get('SELECT id FROM ditas_forecasts LIMIT 1')).toBeUndefined();
    expect(get("SELECT id FROM ditas_events WHERE kind='DIRECTION_FORECAST'")).toBeUndefined();
  });
});
