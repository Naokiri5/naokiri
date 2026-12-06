import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { buildContext } from '../src/market/scanner.js';
import { market } from '../src/market/store.js';
import { aggTrades } from '../src/providers/binance.js';
import { printContext, recentPrints, scanPrints } from '../src/whales/prints.js';
import { WORKERS } from '../src/workers/registry.js';
import type { Candidate } from '../src/workers/types.js';
import { freshDb, seedInstrument } from './helpers.js';

const NOW = Date.parse('2026-12-05T23:00:00Z');
const HOUR = 3_600_000;
const trade = (a: number, overrides: Record<string, unknown> = {}) => ({ a, p: '2500.00', q: '100.00', T: NOW - 60_000, m: false, ...overrides });

describe('observed Binance large prints', () => {
  const fetchTrades = vi.fn<typeof fetch>();
  let previousOffline: boolean;

  beforeEach(() => {
    previousOffline = config.offline;
    config.offline = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    fetchTrades.mockReset();
    vi.stubGlobal('fetch', fetchTrades);
    market.reset();
  });

  afterEach(() => {
    config.offline = previousOffline;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('keeps future, expired and malformed source rows out of both the scanner worker and API view', async () => {
    freshDb(false);
    const { inst, last } = seedInstrument('ETHUSDT');
    const candidate: Candidate = {
      id: 'large-print-candidate', eventId: 'large-print-event', traceId: 'large-print-trace',
      instrumentId: inst.id, symbol: inst.symbol, base: inst.base, market: inst.market, venue: inst.venue,
      strategyId: 'trend_pullback', strategyVersion: '1.0.0', interval: '1h', regime: 'TREND_UP', createdAt: NOW,
      signal: { direction: 'long', entryRef: last, stop: last * 0.95, targets: [{ r: 2, fraction: 1 }],
        maxHoldBars: 48, trailAfterR: 1, trigger: 'fixture', invalidation: 'fixture', reasons: [] },
    };
    fetchTrades.mockResolvedValueOnce(Response.json([
      trade(70, { T: NOW + 1, m: true }), trade(71, { T: NOW - 6 * HOUR }),
      trade(72, { a: '72' }), trade(73, { a: -1 }), trade(74, { T: `${NOW}` }),
      trade(75, { m: 'false' }), trade(76, { p: '0x1000' }), trade(77, { p: 'Infinity' }),
      trade(78, { q: '0' }), trade(79, { q: -100 }), trade(80, { p: `1${'0'.repeat(155)}`, q: `1${'0'.repeat(155)}` }),
      trade(81), trade(81, { m: true }), trade(82, { m: true }), trade(82), null,
    ]));
    expect(await scanPrints([inst.id])).toBe(0);
    expect(recentPrints().filter((p) => p.instrumentId === inst.id)).toEqual([]);
    const worker = WORKERS.find((w) => w.dependencyGroup === 'aggtrades')!;
    expect(worker.evaluate(buildContext(candidate)).stance).toBe('ABSTAIN');

    fetchTrades.mockResolvedValueOnce(Response.json([trade(9), trade(9), trade(0, { m: true }), trade(8, { q: '1' })]));
    expect(await scanPrints([inst.id])).toBe(2);
    expect(buildContext(candidate).prints).toEqual({ count: 2, buyNotional: 250_000, sellNotional: 250_000 });
    const available = recentPrints().filter((p) => p.instrumentId === inst.id);
    expect(available.map((p) => p.sourceTradeId).sort()).toEqual([0, 9]);
    expect(available.every((p) => p.receivedAt === NOW)).toBe(true);

    fetchTrades.mockResolvedValueOnce(Response.json([trade(9), trade(8)]));
    expect(await scanPrints([inst.id])).toBe(0);
    expect(printContext(inst.id).count).toBe(2);
  });

  it('refuses a redirect that could relabel another symbol’s response', async () => {
    fetchTrades.mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { location: 'https://data-api.binance.vision/api/v3/aggTrades?symbol=BTCUSDT' },
    }));
    await expect(aggTrades('ETHUSDT')).rejects.toThrow(/redirect/i);
    expect(fetchTrades).toHaveBeenCalledTimes(1);
  });

  it('exposes the same records to both readers only after receipt and only within their windows', async () => {
    const { inst } = seedInstrument('SOLUSDT');
    fetchTrades.mockImplementationOnce(async () => {
      vi.setSystemTime(NOW + 100);
      return Response.json([trade(5, { T: NOW })]);
    });
    expect(await scanPrints([inst.id])).toBe(1);
    const rowsAt = (at: number) => recentPrints(200, at).filter((p) => p.instrumentId === inst.id);
    expect(rowsAt(NOW)).toHaveLength(0);
    expect(printContext(inst.id, HOUR, NOW).count).toBe(0);
    expect(rowsAt(NOW + 100)).toHaveLength(1);
    expect(printContext(inst.id, HOUR, NOW + 100).count).toBe(1);
    expect(printContext(inst.id, HOUR, NOW + HOUR).count).toBe(0);
    expect(rowsAt(NOW + 6 * HOUR)).toHaveLength(0);
    expect(printContext(inst.id, 12 * HOUR, NOW + 6 * HOUR).count).toBe(0);
  });
});
