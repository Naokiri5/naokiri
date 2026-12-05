import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { ingestCandleBatch } from '../src/market/fabric.js';
import { assessQuality, bookFreshForExecution } from '../src/market/quality.js';
import { market } from '../src/market/store.js';
import { closedKlineAt, klines } from '../src/providers/binance.js';
import { seedInstrument, setBook } from './helpers.js';

const hour = 3_600_000;
const target = Date.UTC(2026, 11, 5, 8);
const open = target - hour;
const now = target + 5_000;
const validRow = [open, '10', '12', '9', '11', '1', target - 1, '10', 1, '0'];

describe('Binance spot kline ingress', () => {
  const fetchKlines = vi.fn<typeof fetch>();
  let offline: boolean;

  beforeEach(() => {
    offline = config.offline;
    config.offline = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    fetchKlines.mockReset();
    vi.stubGlobal('fetch', fetchKlines);
    market.reset();
  });

  afterEach(() => {
    config.offline = offline;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    market.reset();
  });

  it.each([
    { field: 'base volume', index: 5, invalid: null },
    { field: 'quote volume', index: 7, invalid: '' },
    { field: 'trade count', index: 8, invalid: false },
    { field: 'taker buy volume', index: 9, invalid: null },
  ])('blocks a closed bar with malformed $field at canonical ingestion', async ({ index, invalid }) => {
    const { inst, last } = seedInstrument('ETHUSDT', { nowTs: now - hour });
    setBook(inst.id, last, now);
    const state = market.deep.get(inst.id)!;
    const engine = state.engines['1h'];
    const lastGood = engine.lastT;
    const row: unknown[] = [...validRow];
    row[index] = invalid;
    fetchKlines.mockResolvedValueOnce(Response.json([row]));

    expect(bookFreshForExecution(state.book, now)).toBe(true);
    expect(ingestCandleBatch(state, '1h', await klines(inst.symbol, '1h', 1), now, now - 2_000)).toBe(0);
    expect(engine.lastT).toBe(lastGood);
    expect(assessQuality(inst.id, '1h', now).issues).toContain('1h source batch: invalid OHLCV');
    expect(bookFreshForExecution(state.book, now)).toBe(true);
  });

  it('preserves observed zeros and ingests the following valid closed batch after a missing field', async () => {
    const { inst } = seedInstrument('ETHUSDT', { nowTs: now - hour });
    const state = market.deep.get(inst.id)!;
    fetchKlines.mockResolvedValueOnce(Response.json([validRow.slice(0, 9)]));
    expect(ingestCandleBatch(state, '1h', await klines(inst.symbol, '1h', 1), now, now - 2_000)).toBe(0);
    expect(state.integrityIssues?.['1h']).toContain('invalid OHLCV');

    fetchKlines.mockResolvedValueOnce(Response.json([[open, '10', '12', '9', '11', '0.0000', target - 1, '0', 0, '0.0']]));
    const bars = await klines(inst.symbol, '1h', 1);
    expect(bars).toMatchObject([{ t: open, closeTime: target - 1, v: 0, qv: 0, n: 0, tbv: 0 }]);
    expect(ingestCandleBatch(state, '1h', bars, now, now - 2_000)).toBe(1);
    expect(state.engines['1h'].lastT).toBe(open);
    expect(state.integrityIssues?.['1h']).toEqual([]);
  });

  it('requires exact closed timestamps and decimal volume for independent spot settlement', async () => {
    fetchKlines.mockResolvedValueOnce(Response.json([[open, '10', '12', '9', '11', '0x10', target - 1]]));
    await expect(closedKlineAt('ETHUSDT', '1h', target)).resolves.toBeNull();
    fetchKlines.mockResolvedValueOnce(Response.json([[open, '10', '12', '9', '11', '0', target]]));
    await expect(closedKlineAt('ETHUSDT', '1h', target)).resolves.toBeNull();
    fetchKlines.mockResolvedValueOnce(Response.json([[open, '10', '12', '9', '11', '0', target - 1]]));
    await expect(closedKlineAt('ETHUSDT', '1h', target)).resolves.toMatchObject({ t: open, closeTime: target - 1, v: 0 });
  });
});
