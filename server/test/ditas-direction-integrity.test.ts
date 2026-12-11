import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { closeDb, J, run } from '../src/db/db.js';
import { buildDirectionForecast } from '../src/ditas/directionForecast.js';
import { verifyDueForecasts } from '../src/ditas/forecastVerifier.js';
import { registerDirectionForecast } from '../src/ditas/service.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import { freshDb } from './helpers.js';

const HOUR = 3_600_000;
const REGISTERED_AT = Date.UTC(2026, 10, 10, 0, 0, 1);
const TARGET_AT = Math.ceil(REGISTERED_AT / HOUR) * HOUR;
let offline: boolean;

function recordedForecast() {
  const bars = Array.from({ length: 49 }, (_, index) => {
    const t = TARGET_AT - (50 - index) * HOUR;
    return { t, o: 100, h: 110, l: 90, c: 100, v: 1, closeTime: t + HOUR - 1 };
  });
  const forecast = buildDirectionForecast('futures:binance-usdm:BTCUSDT', '1h', bars, REGISTERED_AT)!;
  const fence = acquireOrRenewLease('engine', 'forecast-integrity', 2 * HOUR)!;
  const { id } = registerDirectionForecast(forecast, fence)!;
  vi.setSystemTime(TARGET_AT + 2_001);
  return { id, forecast, fence };
}

function exactClose() {
  return new Response(JSON.stringify([[TARGET_AT - HOUR, '100', '115', '90', '110', '5', TARGET_AT - 1]]));
}

describe('original DITAS direction claim integrity', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(REGISTERED_AT);
    offline = config.offline;
    config.offline = false;
    freshDb(false);
  });

  afterEach(() => {
    closeDb();
    config.offline = offline;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('rejects a different three-class distribution even when the binary projection is unchanged', async () => {
    const { id, forecast, fence } = recordedForecast();
    const { BULLISH, SIDEWAYS, BEARISH } = forecast.probabilities;
    run('DROP TRIGGER ditas_forecasts_no_update');
    run("UPDATE ditas_forecasts SET payload=json_set(payload,'$.probabilities',json(?)) WHERE id=?",
      J({ BULLISH, SIDEWAYS: BEARISH, BEARISH: SIDEWAYS }), id);
    const fetch = vi.fn(async () => exactClose());
    vi.stubGlobal('fetch', fetch);

    expect(await verifyDueForecasts(fence)).toMatchObject({ scanned: 1, settled: 0, deferred: 1, tradingAuthority: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a direction claim with a mismatched stored cohort', async () => {
    const { id, fence } = recordedForecast();
    run('DROP TRIGGER ditas_forecasts_no_update');
    run("UPDATE ditas_forecasts SET cohort='wrong' WHERE id=?", id);
    const fetch = vi.fn(async () => exactClose());
    vi.stubGlobal('fetch', fetch);
    expect(await verifyDueForecasts(fence)).toMatchObject({ scanned: 1, settled: 0, deferred: 1 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an unverified original event before asking the provider', async () => {
    const { id, fence } = recordedForecast();
    run('DROP TRIGGER ditas_events_no_update');
    run("UPDATE ditas_events SET payload=json_set(payload,'$.reason','unverified') WHERE id=(SELECT event_id FROM ditas_forecasts WHERE id=?)",
      id);
    const fetch = vi.fn(async () => exactClose());
    vi.stubGlobal('fetch', fetch);
    expect(await verifyDueForecasts(fence)).toMatchObject({ scanned: 1, settled: 0, deferred: 1 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not reinterpret an original engine event as a manual spot forecast', async () => {
    const { id, fence } = recordedForecast();
    run('DROP TRIGGER ditas_forecasts_no_update');
    run(`UPDATE ditas_forecasts SET payload=json_set(payload,
      '$.target','CLOSE_ABOVE_REFERENCE','$.provenance','OWNER_REGISTERED_PROBABILITY',
      '$.instrumentId','crypto:binance:BTCUSDT') WHERE id=?`, id);
    const fetch = vi.fn(async () => exactClose());
    vi.stubGlobal('fetch', fetch);
    expect(await verifyDueForecasts(fence)).toMatchObject({ scanned: 1, settled: 0, deferred: 1 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rechecks the original claim under the settlement fence after awaiting the provider', async () => {
    const { id, fence } = recordedForecast();
    run('DROP TRIGGER ditas_forecasts_no_update');
    const fetch = vi.fn(async () => {
      run("UPDATE ditas_forecasts SET payload=json_set(payload,'$.referencePrice',125) WHERE id=?", id);
      return exactClose();
    });
    vi.stubGlobal('fetch', fetch);

    expect(await verifyDueForecasts(fence)).toMatchObject({ scanned: 1, settled: 0, deferred: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
