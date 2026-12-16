import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, openDb, all, get } from '../src/db/db.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import { market } from '../src/market/store.js';
import { synthCandles } from './helpers.js';
import { addOutcome, registerFirstTouchForecast, sourceVerifiedCalibration } from '../src/ditas/service.js';
import { verifyDueForecasts } from '../src/ditas/forecastVerifier.js';
import { buildFirstTouchForecast, FIRST_TOUCH_HORIZON_BARS, FIRST_TOUCH_REGISTRATION_GRACE_MS, type FirstTouchForecast } from '../src/ditas/firstTouchForecast.js';
import { verifyMemory } from '../src/ditas/memory.js';
import { closedFuturesKlinePath } from '../src/providers/binanceFuturesResearch.js';
import type { Candle } from '../src/market/types.js';

vi.mock('../src/providers/binanceFuturesResearch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/providers/binanceFuturesResearch.js')>()),
  closedFuturesKlinePath: vi.fn(),
}));
const pathMock = vi.mocked(closedFuturesKlinePath);

const H = 3_600_000;
const R = Date.UTC(2026, 10, 10, 0, 0, 0); // referenceAt: close of the reference bar, open of the first path bar
const TARGET = R + FIRST_TOUCH_HORIZON_BARS * H;
const ID = 'futures:binance-usdm:BTCUSDT';
let dir: string;

function forecast(): FirstTouchForecast {
  const candles = synthCandles(100, { vol: 0.01, seed: 1, t0: R - 100 * H });
  const f = buildFirstTouchForecast(ID, '1h', candles, R + 1000);
  if (!f || f.status !== 'SHADOW') throw new Error('fixture must produce a SHADOW forecast');
  expect(f.referenceAt).toBe(R);
  return f;
}

/** A venue path of FIRST_TOUCH_HORIZON_BARS bars; `touch` shapes the bar at index `at`. */
function venuePath(f: FirstTouchForecast, shape: (bars: Candle[]) => void = () => {}): Candle[] {
  const mid = f.referencePrice;
  const bars = Array.from({ length: FIRST_TOUCH_HORIZON_BARS }, (_, i): Candle => {
    const t = R + i * H;
    return { t, closeTime: t + H - 1, o: mid, h: mid * 1.0001, l: mid * 0.9999, c: mid, v: 10 };
  });
  shape(bars);
  return bars;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(R + 1000);
  closeDb();
  dir = mkdtempSync(join(tmpdir(), 'mia-first-touch-'));
  openDb(join(dir, 'mia.db'));
  market.reset();
  pathMock.mockReset();
});
afterEach(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  market.reset();
  vi.useRealTimers();
});

const lease = () => acquireOrRenewLease('engine', 'leader', 10 * H)!;
const rows = (table: string) => (get<{ n: number }>(`SELECT COUNT(*) n FROM ${table}`)!).n;

describe('registerFirstTouchForecast', () => {
  it('commits a SHADOW forecast once, with the upside-first probability as its binary projection', () => {
    const f = forecast(), fence = lease();
    const r = registerFirstTouchForecast(f, fence)!;
    expect(r.id).toBeTruthy();
    const row = get<{ probability: number; target_at: number; payload: string }>('SELECT probability,target_at,payload FROM ditas_forecasts WHERE id=?', r.id)!;
    expect(row.probability).toBe(f.probabilities.upsideFirst);
    expect(row.target_at).toBe(TARGET);
    expect(JSON.parse(row.payload)).toMatchObject({ provenance: 'ENGINE_FIRST_TOUCH_RESEARCH', binaryProjection: 'UPSIDE_FIRST', referenceAt: R, horizonBars: 4 });
    expect(get('SELECT COUNT(*) n FROM ditas_events WHERE kind=?', 'FIRST_TOUCH_FORECAST')).toMatchObject({ n: 1 });
    expect(verifyMemory().ok).toBe(true);
  });

  it('does not register an ABSTAIN forecast', () => {
    const f = { ...forecast(), status: 'ABSTAIN' as const, abstainReasons: ['HIGH_UNCERTAINTY' as const] };
    expect(registerFirstTouchForecast(f, lease())).toBeNull();
    expect(rows('ditas_forecasts')).toBe(0);
    expect(rows('ditas_events')).toBe(0);
  });

  it('is idempotent: a duplicate registration returns the existing row and writes nothing', () => {
    const f = forecast(), fence = lease();
    const first = registerFirstTouchForecast(f, fence)!;
    vi.setSystemTime(R + 5000);
    const second = registerFirstTouchForecast({ ...f, asOf: R + 5000 }, fence)!;
    expect(second).toEqual({ id: first.id, cohort: first.cohort });
    expect(rows('ditas_forecasts')).toBe(1);
    expect(rows('ditas_events')).toBe(1);
  });

  it('commits only within the registration grace after the reference bar closed', () => {
    const f = forecast(), fence = lease();
    // Later in the first path bar, part of the outcome is already observable: no claim.
    vi.setSystemTime(R + FIRST_TOUCH_REGISTRATION_GRACE_MS + 1);
    expect(registerFirstTouchForecast({ ...f, asOf: R + FIRST_TOUCH_REGISTRATION_GRACE_MS }, fence)).toBeNull();
    vi.setSystemTime(R + H - 1);
    expect(registerFirstTouchForecast({ ...f, asOf: R + H - 1 }, fence)).toBeNull();
    expect(rows('ditas_forecasts')).toBe(0);
    vi.setSystemTime(R + FIRST_TOUCH_REGISTRATION_GRACE_MS);
    expect(registerFirstTouchForecast({ ...f, asOf: R + 1000 }, fence)).not.toBeNull();
  });

  it('returns null when the forecast is older than 60 seconds', () => {
    const f = forecast(), fence = lease();
    vi.setSystemTime(R + 1000 + 60_001);
    expect(registerFirstTouchForecast(f, fence)).toBeNull();
  });

  it('rejects a malformed or authority-bearing claim and a non-engine or lost lease', () => {
    const f = forecast(), fence = lease();
    expect(() => registerFirstTouchForecast({ ...f, tradingAuthority: true as never }, fence)).toThrow('invalid prospective first-touch forecast');
    expect(() => registerFirstTouchForecast({ ...f, instrumentId: 'futures:binance-usdm:DOGEUSDT' }, fence)).toThrow('invalid prospective');
    expect(() => registerFirstTouchForecast({ ...f, targetAt: f.targetAt + H }, fence)).toThrow('invalid prospective');
    expect(() => registerFirstTouchForecast({ ...f, barriers: { ...f.barriers, lower: f.referencePrice + 1 } }, fence)).toThrow('invalid prospective');
    expect(() => registerFirstTouchForecast(f, { ...fence, name: 'other' } as never)).toThrow();
    expect(() => registerFirstTouchForecast(f, undefined as never)).toThrow();
    expect(rows('ditas_forecasts')).toBe(0);
  });

  it('rejects registration after the lease was taken over', () => {
    const f = forecast();
    const old = acquireOrRenewLease('engine', 'old', 5)!;
    vi.setSystemTime(R + 1006);
    acquireOrRenewLease('engine', 'next', 10 * H);
    expect(() => registerFirstTouchForecast({ ...f, asOf: R + 1006 }, old)).toThrow('engine lease lost');
  });
});

describe('verifyDueForecasts first-touch settlement', () => {
  const settleAt = TARGET + 2_001;
  function registered() {
    const f = forecast(), fence = lease();
    const r = registerFirstTouchForecast(f, fence)!;
    return { f, fence, r };
  }
  const outcome = (id: string) => {
    const o = get<{ outcome: number; payload: string }>('SELECT outcome,payload FROM ditas_outcomes WHERE forecast_id=?', id)!;
    return o && { outcome: o.outcome, payload: JSON.parse(o.payload) };
  };

  it('does not fetch before the path has closed', async () => {
    const { fence } = registered();
    vi.setSystemTime(TARGET + 1000);
    expect(await verifyDueForecasts(fence)).toMatchObject({ settled: 0, scanned: 0 });
    expect(pathMock).not.toHaveBeenCalled();
  });

  it('settles UPSIDE_FIRST as outcome 1 with a three-class score, exactly once', async () => {
    const { f, fence, r } = registered();
    pathMock.mockResolvedValue(venuePath(f, (b) => { b[1].h = f.barriers.upper * 1.001; }));
    vi.setSystemTime(settleAt);
    expect(await verifyDueForecasts(fence)).toMatchObject({ settled: 1, deferred: 0, tradingAuthority: false });
    expect(pathMock).toHaveBeenCalledWith('BTCUSDT', '1h', R, TARGET);
    const o = outcome(r.id);
    expect(o.outcome).toBe(1);
    expect(o.payload).toMatchObject({ realizedLabel: 'UPSIDE_FIRST', realizedClass: 'BULLISH', provenance: 'BINANCE_USDM_CLOSED_PATH' });
    expect(o.payload.score.brierScore).toBeGreaterThan(0);
    expect(o.payload.score.logLoss).toBeGreaterThan(0);
    expect(o.payload.path).toHaveLength(4);
    expect(o.payload.pathHash).toMatch(/^[0-9a-f]{64}$/);
    // Idempotent: a rerun neither fetches again nor writes a second outcome.
    expect(await verifyDueForecasts(fence)).toMatchObject({ settled: 0 });
    expect(pathMock).toHaveBeenCalledTimes(1);
    expect(rows('ditas_outcomes')).toBe(1);
    expect(await sourceVerifiedCalibration(r.cohort)).toMatchObject({ sample: 1, binaryProjection: 'UPSIDE_FIRST', direction: { sample: 1 }, tradingAuthority: false });
    for (const table of ['orders', 'fills', 'positions', 'ledger_entries']) expect(rows(table)).toBe(0);
  });

  it('settles DOWNSIDE_FIRST and NEITHER as outcome 0 with a score', async () => {
    const { f, fence, r } = registered();
    pathMock.mockResolvedValue(venuePath(f, (b) => { b[2].l = f.barriers.lower * 0.999; }));
    vi.setSystemTime(settleAt);
    await verifyDueForecasts(fence);
    expect(outcome(r.id)).toMatchObject({ outcome: 0, payload: { realizedLabel: 'DOWNSIDE_FIRST', realizedClass: 'BEARISH' } });
    expect(outcome(r.id).payload.score).toBeDefined();
  });

  it('settles a path that touches neither barrier as NEITHER (SIDEWAYS, outcome 0)', async () => {
    const { f, fence, r } = registered();
    pathMock.mockResolvedValue(venuePath(f));
    vi.setSystemTime(settleAt);
    await verifyDueForecasts(fence);
    expect(outcome(r.id)).toMatchObject({ outcome: 0, payload: { realizedLabel: 'NEITHER', realizedClass: 'SIDEWAYS' } });
  });

  it('settles an AMBIGUOUS bar as outcome 0 with no score and no realized class', async () => {
    const { f, fence, r } = registered();
    pathMock.mockResolvedValue(venuePath(f, (b) => { b[0].h = f.barriers.upper * 1.001; b[0].l = f.barriers.lower * 0.999; }));
    vi.setSystemTime(settleAt);
    expect(await verifyDueForecasts(fence)).toMatchObject({ settled: 1 });
    const o = outcome(r.id);
    expect(o.outcome).toBe(0);
    expect(o.payload.realizedLabel).toBe('AMBIGUOUS');
    expect(o.payload).not.toHaveProperty('score');
    expect(o.payload).not.toHaveProperty('realizedClass');
    // The stored probability is conditional on an unambiguous path, so no calibration report scores this row.
    expect(await sourceVerifiedCalibration(r.cohort)).toMatchObject({ sample: 0, direction: { sample: 0 } });
  });

  it('settles inclusive barrier touches at the exact barrier price', async () => {
    const { f, fence, r } = registered();
    pathMock.mockResolvedValue(venuePath(f, (b) => { b[3].h = f.barriers.upper; }));
    vi.setSystemTime(settleAt);
    await verifyDueForecasts(fence);
    expect(outcome(r.id).payload.realizedLabel).toBe('UPSIDE_FIRST');
  });

  it('defers, writes nothing and retries later when the path is null, short, long, malformed or throws', async () => {
    const { f, fence, r } = registered();
    vi.setSystemTime(settleAt);
    const good = venuePath(f, (b) => { b[0].h = f.barriers.upper * 1.001; });
    const cases: (() => Promise<Candle[] | null>)[] = [
      async () => null,
      async () => good.slice(0, 3),
      async () => [...good, good[0]],
      async () => venuePath(f, (b) => { b[1].h = 1; b[1].l = 2; }),
      async () => { throw new Error('provider down'); },
    ];
    for (const impl of cases) {
      pathMock.mockReset(); pathMock.mockImplementation(impl);
      expect(await verifyDueForecasts(fence)).toMatchObject({ settled: 0, deferred: 1 });
      expect(rows('ditas_outcomes')).toBe(0);
    }
    pathMock.mockReset(); pathMock.mockResolvedValue(good);
    expect(await verifyDueForecasts(fence)).toMatchObject({ settled: 1, deferred: 0 });
    expect(outcome(r.id).outcome).toBe(1);
  });

  it('rejects settlement after lease takeover during network I/O', async () => {
    const f = forecast();
    registerFirstTouchForecast(f, acquireOrRenewLease('engine', 'registrar', H)!);
    vi.setSystemTime(settleAt);
    const old = acquireOrRenewLease('engine', 'old', 50)!;
    expect(old).not.toBeNull();
    pathMock.mockImplementation(async () => {
      vi.setSystemTime(settleAt + 100);
      acquireOrRenewLease('engine', 'new', 10 * H);
      return venuePath(f);
    });
    await expect(verifyDueForecasts(old)).rejects.toThrow('engine lease lost');
    expect(rows('ditas_outcomes')).toBe(0);
  });

  it('refuses an owner-reported outcome for a first-touch forecast and leaves it unsettled', async () => {
    const { f, fence, r } = registered();
    vi.setSystemTime(settleAt);
    expect(() => addOutcome(r.id, f.referencePrice * 1.1, TARGET, 'owner fixture')).toThrow('independent venue settlement');
    expect(rows('ditas_outcomes')).toBe(0);
    pathMock.mockResolvedValue(venuePath(f));
    expect(await verifyDueForecasts(fence)).toMatchObject({ settled: 1 });
  });

  it('reports a claim this build can never settle as unsettleable, not as a transient deferral', async () => {
    const { fence, r } = registered();
    // Simulate a row left by an older model version: the immutable payload no longer matches this build.
    const db = (await import('../src/db/db.js'));
    db.run('DROP TRIGGER IF EXISTS ditas_forecasts_no_update');
    const payload = JSON.parse(get<{ payload: string }>('SELECT payload FROM ditas_forecasts WHERE id=?', r.id)!.payload);
    db.run('UPDATE ditas_forecasts SET payload=? WHERE id=?', JSON.stringify({ ...payload, modelVersion: 'retired-v0' }), r.id);
    vi.setSystemTime(settleAt);
    expect(await verifyDueForecasts(fence)).toMatchObject({ settled: 0, deferred: 0, unsettleable: 1 });
    expect(pathMock).not.toHaveBeenCalled();
    expect(rows('ditas_outcomes')).toBe(0);
  });
});
