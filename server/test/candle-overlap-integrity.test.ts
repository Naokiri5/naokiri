import { afterEach, describe, expect, it, vi } from 'vitest';
import { ingestCandleBatch, refreshDeep, REBUILD_MIN_BARS } from '../src/market/fabric.js';
import { assessQuality } from '../src/market/quality.js';
import { market } from '../src/market/store.js';
import type { Candle } from '../src/market/types.js';
import * as binance from '../src/providers/binance.js';
import * as kraken from '../src/providers/kraken.js';
import * as coinbase from '../src/providers/coinbase.js';
import { seedInstrument, synthCandles } from './helpers.js';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 6);

function fixture() {
  const { inst } = seedInstrument('OVERLAPUSDT', { nowTs: NOW });
  const state = market.deep.get(inst.id)!;
  const engine = state.engines['1h'];
  const retained = engine.candles.at(-1)!;
  Object.assign(retained, { qv: retained.c * retained.v, n: 12 });
  const prior = { ...retained };
  const next: Candle = { t: prior.t + HOUR, o: prior.c, h: prior.c * 1.02,
    l: prior.c * 0.98, c: prior.c * 1.01, v: 2000, qv: prior.c * 2000,
    n: 20, tbv: 1000, closeTime: prior.t + 2 * HOUR - 1 };
  return { inst, state, engine, prior, next, observedAt: next.t + HOUR };
}

afterEach(() => { market.reset(); vi.restoreAllMocks(); });

describe('closed-candle overlap integrity', () => {
  it('blocks a contradictory finalized overlap before advancing canonical features', () => {
    const { inst, state, engine, prior, next, observedAt } = fixture();
    const before = structuredClone({ candles: engine.candles, last: engine.last, history: engine.history });
    const contradictory = { ...prior, c: (prior.h + prior.c) / 2 };

    expect(ingestCandleBatch(state, '1h', [contradictory, next], observedAt)).toBe(0);
    expect({ candles: engine.candles, last: engine.last, history: engine.history }).toEqual(before);
    expect(state.integrityIssues?.['1h']?.join('; ')).toMatch(/conflicting closed candle/);
    expect(assessQuality(inst.id, '1h', observedAt).issues.join('; ')).toMatch(/conflicting closed candle/);
  });

  it.each(['o', 'h', 'l', 'c', 'v', 'qv', 'n', 'tbv'] as const)('quarantines conflicting observed %s', field => {
    const { state, engine, prior, next, observedAt } = fixture();
    const contradictory = { ...prior };
    if (field === 'o' || field === 'c') contradictory[field] = (prior[field] + prior.h) / 2;
    else if (field === 'l' || field === 'tbv') contradictory[field] = prior[field]! * 0.9;
    else contradictory[field] = prior[field]! * 1.1;
    if (field === 'n') contradictory.n = prior.n! + 1;

    expect(ingestCandleBatch(state, '1h', [contradictory, next], observedAt)).toBe(0);
    expect(engine.lastT).toBe(prior.t);
    expect(state.integrityIssues?.['1h']).toEqual([`conflicting closed candle at ${prior.t}`]);
  });

  it('keeps exact overlaps idempotent and advances a consistent batch only once', () => {
    const { state, engine, prior, next, observedAt } = fixture();
    const batch = [prior, next];
    expect(ingestCandleBatch(state, '1h', batch, observedAt)).toBe(1);
    const before = structuredClone(engine.last);
    expect(ingestCandleBatch(state, '1h', batch, observedAt)).toBe(0);
    expect(engine.last).toEqual(before);
    expect(state.integrityIssues?.['1h']).toEqual([]);
  });

  it('does not invent a conflict from omitted or first-observed optional metadata', () => {
    const { state, engine, prior, next, observedAt } = fixture();
    delete engine.candles.at(-1)!.qv;
    delete engine.candles.at(-1)!.n;
    delete prior.tbv;
    delete prior.closeTime;

    expect(ingestCandleBatch(state, '1h', [prior, next], observedAt)).toBe(1);
    expect(state.integrityIssues?.['1h']).toEqual([]);
    // An observed field is not retroactively written into already-derived history.
    expect(engine.candles.at(-2)!.qv).toBeUndefined();
    expect(engine.candles.at(-2)!.n).toBeUndefined();
  });

  it('retains conflict evidence through empty, malformed, unrelated and metadata-omitting batches', () => {
    const { state, engine, prior, next, observedAt } = fixture();
    const contradictory = { ...prior, qv: prior.qv! + 1 };
    expect(ingestCandleBatch(state, '1h', [contradictory, next], observedAt)).toBe(0);
    const omitted = { ...prior }; delete omitted.qv;
    for (const batch of [[], [{ ...prior, c: -1 }, next], [next], [omitted, next]]) {
      expect(ingestCandleBatch(state, '1h', batch, observedAt)).toBe(0);
      expect(state.integrityIssues?.['1h']).toContain(`conflicting closed candle at ${prior.t}`);
      expect(engine.lastT).toBe(prior.t);
    }
    expect(ingestCandleBatch(state, '1h', [prior, next], observedAt)).toBe(1);
    expect(state.integrityIssues?.['1h']).toEqual([]);
    expect(engine.lastT).toBe(next.t);
  });

  it.each(['malformed', 'future'] as const)('retains a valid overlap contradiction beside a %s companion', kind => {
    const { state, engine, prior, next, observedAt } = fixture();
    const companion = kind === 'malformed' ? { ...next, c: -1 }
      : { ...next, t: observedAt + HOUR, closeTime: observedAt + 2 * HOUR - 1 };

    expect(ingestCandleBatch(state, '1h', [{ ...prior, v: prior.v + 1 }, companion], observedAt)).toBe(0);
    expect(state.integrityIssues?.['1h']).toContain(`conflicting closed candle at ${prior.t}`);
    // Rejecting one bad row must not erase contradictory finalized evidence from another row.
    expect(ingestCandleBatch(state, '1h', [next], observedAt)).toBe(0);
    expect(engine.lastT).toBe(prior.t);
    expect(state.integrityIssues?.['1h']).toEqual([`conflicting closed candle at ${prior.t}`]);
    // A matching overlap in another bad batch cannot clear the dispute either.
    expect(ingestCandleBatch(state, '1h', [prior, companion], observedAt)).toBe(0);
    expect(state.integrityIssues?.['1h']).toContain(`conflicting closed candle at ${prior.t}`);
    expect(ingestCandleBatch(state, '1h', [prior, next], observedAt)).toBe(1);
    expect(state.integrityIssues?.['1h']).toEqual([]);
  });

  it('retains older overlap contradictions without applying standalone-history freshness', () => {
    const { state, engine, next, observedAt } = fixture();
    const retained = engine.candles.slice(-5).map(c => ({ ...c }));
    const contradictory = retained.map(c => ({ ...c }));
    contradictory[0].v += 1;
    expect(ingestCandleBatch(state, '1h', [...contradictory, { ...next, c: -1 }], observedAt)).toBe(0);
    expect(state.integrityIssues?.['1h']).toContain(`conflicting closed candle at ${retained[0].t}`);
    expect(ingestCandleBatch(state, '1h', [next], observedAt)).toBe(0);
    expect(ingestCandleBatch(state, '1h', [...retained, next], observedAt)).toBe(1);
    expect(state.integrityIssues?.['1h']).toEqual([]);
  });

  it.each(['malformed', 'future', 'invalid timestamp'] as const)('does not retain a contradiction from a %s candidate row', kind => {
    const { state, engine, prior, next, observedAt } = fixture();
    const contradictory = { ...prior, v: prior.v + 1, ...(kind === 'malformed' ? { c: -1 } : {}),
      ...(kind === 'invalid timestamp' ? { closeTime: prior.t + HOUR - 2 } : {}) };
    const invalidObservation = kind === 'future' ? prior.t - 1 : observedAt;

    expect(ingestCandleBatch(state, '1h', [contradictory, next], invalidObservation)).toBe(0);
    expect(state.integrityIssues?.['1h']?.join('; ')).not.toMatch(/conflicting closed candle/);
    expect(engine.lastT).toBe(prior.t);
    expect(ingestCandleBatch(state, '1h', [next], observedAt)).toBe(1);
    expect(state.integrityIssues?.['1h']).toEqual([]);
  });

  it('requires every disputed field and timestamp while keeping other intervals quarantined', () => {
    const { state, engine, prior, next, observedAt } = fixture();
    const earlier = { ...engine.candles.at(-2)! };
    state.integrityIssues = { '4h': ['separate provider failure'] };
    const batch = [{ ...earlier, v: earlier.v * 2 }, { ...prior, qv: prior.qv! + 1, n: prior.n! + 1 }, next];
    expect(ingestCandleBatch(state, '1h', batch, observedAt)).toBe(0);
    expect(state.integrityIssues?.['1h']).toHaveLength(2);
    const partial = { ...prior }; delete partial.n;
    expect(ingestCandleBatch(state, '1h', [partial, next], observedAt)).toBe(0);
    expect(state.integrityIssues?.['1h']).toHaveLength(2);
    expect(ingestCandleBatch(state, '1h', [prior, next], observedAt)).toBe(0);
    expect(state.integrityIssues?.['1h']).toEqual([`conflicting closed candle at ${earlier.t}`]);
    expect(ingestCandleBatch(state, '1h', [earlier, prior, next], observedAt)).toBe(1);
    expect(state.integrityIssues).toEqual({ '1h': [], '4h': ['separate provider failure'] });
  });

  it('bounds quarantine to retained history and does not grow it on repeated contradictions', () => {
    const { state, engine, observedAt } = fixture();
    const retainedCount = engine.candles.length;
    const contradictions = engine.candles.map(c => ({ ...c, v: c.v * 2 }));
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(ingestCandleBatch(state, '1h', contradictions, observedAt)).toBe(0);
      expect(state.integrityIssues?.['1h']).toHaveLength(retainedCount);
      expect(engine.candles).toHaveLength(retainedCount);
    }
    expect(ingestCandleBatch(state, '1h', engine.candles.map(c => ({ ...c })), observedAt)).toBe(0);
    expect(state.integrityIssues?.['1h']).toEqual([]);
  });

  it('preserves the validated wholly-new-window rebuild policy after a contradiction', () => {
    const { state, engine, prior, next, observedAt } = fixture();
    ingestCandleBatch(state, '1h', [{ ...prior, v: prior.v * 2 }, next], observedAt);
    const later = prior.t + 500 * HOUR;
    const short = synthCandles(50, { t0: later - 50 * HOUR });
    expect(ingestCandleBatch(state, '1h', short, later + HOUR)).toBe(0);
    expect(state.engines['1h']).toBe(engine);
    expect(state.integrityIssues?.['1h']).toContain(`conflicting closed candle at ${prior.t}`);
    const complete = synthCandles(REBUILD_MIN_BARS, { t0: later - REBUILD_MIN_BARS * HOUR });
    expect(ingestCandleBatch(state, '1h', complete, later + HOUR)).toBe(REBUILD_MIN_BARS);
    expect(state.engines['1h']).not.toBe(engine);
    expect(state.integrityIssues?.['1h']).toEqual([]);
    expect(ingestCandleBatch(state, '1h', complete, later + HOUR)).toBe(0);
    expect(state.integrityIssues?.['1h']).toEqual([]);
  });

  it('detaches accepted closed and forming candles from caller-owned input', () => {
    const { state, engine, prior, next, observedAt } = fixture();
    const forming = { ...next, t: next.t + HOUR, closeTime: next.t + 2 * HOUR - 1 };
    expect(ingestCandleBatch(state, '1h', [prior, next, forming], observedAt)).toBe(1);
    const accepted = structuredClone(engine.candles.at(-1));
    const observedForming = structuredClone(state.forming['1h']);
    next.c = next.h;
    next.v *= 2;
    forming.c = forming.l;
    expect(engine.candles.at(-1)).toEqual(accepted);
    expect(state.forming['1h']).toEqual(observedForming);
    expect(engine.last?.close).toBe(accepted!.c);
  });

  it('detaches a validated replacement window from caller-owned input', () => {
    const { state, prior } = fixture();
    const later = prior.t + 500 * HOUR;
    const complete = synthCandles(REBUILD_MIN_BARS, { t0: later - REBUILD_MIN_BARS * HOUR });
    expect(ingestCandleBatch(state, '1h', complete, later + HOUR)).toBe(REBUILD_MIN_BARS);
    const accepted = structuredClone(state.engines['1h'].candles);
    complete[0].v *= 2;
    complete.at(-1)!.c = complete.at(-1)!.h;
    expect(state.engines['1h'].candles).toEqual(accepted);
    expect(state.engines['1h'].last?.close).toBe(accepted.at(-1)!.c);
  });

  it('uses the existing poller to recover a disputed bar older than the latest 400 rows', async () => {
    const { inst, state, engine, next, observedAt } = fixture();
    const retained = engine.candles.map(c => ({ ...c }));
    const disputed = retained[0];
    const contradictory = retained.map(c => ({ ...c }));
    contradictory[0].v *= 2;
    expect(ingestCandleBatch(state, '1h', [...contradictory, next], observedAt)).toBe(0);
    const clock = observedAt + 3_000;
    const forming = { ...next, t: next.t + HOUR, closeTime: next.t + 2 * HOUR - 1 };
    const history = [...retained, next, forming];
    vi.spyOn(Date, 'now').mockReturnValue(clock);
    const klines = vi.spyOn(binance, 'klines').mockImplementation(async (_symbol, interval, limit) =>
      interval === '1h' ? history.slice(-limit!) : []);
    vi.spyOn(binance, 'depth').mockResolvedValue({ ...state.book!, ts: clock });
    vi.spyOn(kraken, 'tickers').mockResolvedValue({});
    vi.spyOn(coinbase, 'ticker').mockResolvedValue({ ...state.cross.coinbase, ts: clock });

    await refreshDeep([inst.id]);
    const request = klines.mock.calls.find(call => call[1] === '1h')!;
    expect(request[2]).toBeGreaterThan(400);
    expect(request[2]).toBeLessThanOrEqual(1_000);
    expect(history.slice(-request[2]!)[0].t).toBeLessThanOrEqual(disputed.t);
    expect(state.integrityIssues?.['1h']).toEqual([]);
    expect(engine.lastT).toBe(next.t);
    expect(state.forming['1h']?.t).toBe(forming.t);
  });

  it('caps recovery requests and preserves quarantine when the response cannot resolve history', async () => {
    const { inst, state, engine, prior, next, observedAt } = fixture();
    ingestCandleBatch(state, '1h', [{ ...prior, v: prior.v * 2 }, next], observedAt);
    const clock = observedAt + 2_000 * HOUR;
    vi.spyOn(Date, 'now').mockReturnValue(clock);
    const latest = synthCandles(20, { t0: clock - 20 * HOUR });
    const klines = vi.spyOn(binance, 'klines').mockResolvedValue(latest);
    vi.spyOn(binance, 'depth').mockResolvedValue({ ...state.book!, ts: clock });
    vi.spyOn(kraken, 'tickers').mockResolvedValue({});
    vi.spyOn(coinbase, 'ticker').mockResolvedValue({ ...state.cross.coinbase, ts: clock });

    await refreshDeep([inst.id]);
    expect(klines.mock.calls.find(call => call[1] === '1h')?.[2]).toBe(1_000);
    expect(state.engines['1h']).toBe(engine);
    expect(engine.lastT).toBe(prior.t);
    expect(state.integrityIssues?.['1h']).toContain(`conflicting closed candle at ${prior.t}`);
  });
});
