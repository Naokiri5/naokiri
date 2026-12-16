import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { FeatureEngine } from '../src/features/indicators.js';
import { FAST_TRADE_BARS, TradeBarBuilder } from '../src/market/tradeBars.js';
import { performanceMetrics } from '../src/knowledge/research.js';
import type { BtTrade } from '../src/lab/backtest.js';
import { synthCandles } from './helpers.js';

/**
 * Output-parity guard for the BrainOS performance work (docs/engineering/MIA_BRAINOS_PERFORMANCE.md).
 * The optimized FeatureEngine, FAST trade-bar builder and research bootstrap must keep producing exactly the
 * results of the pre-optimization implementation (commit 9916fb6), whose outputs these digests were taken from
 * and re-checked against the current code. A change that alters decision or risk inputs fails here instead of
 * relying on the manual benchmark `cmp`. Update a digest only with an intended, reviewed behavior change.
 */
const stable = (_: string, v: unknown) => typeof v === 'bigint' ? String(v) + 'n'
  : (typeof v === 'number' && !Number.isFinite(v)) ? String(v) : Object.is(v, -0) ? '-0' : v;
const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x, stable)).digest('hex');
const START = 1_700_000_000_000;

describe('BrainOS output parity (frozen against the pre-optimization implementation)', () => {
  it('FeatureEngine snapshots, chart EMA observations and ATR slope are unchanged', () => {
    const candles = synthCandles(1200, { seed: 85 });
    const engine = new FeatureEngine({ chartObservations: true });
    const closedAt = (c: (typeof candles)[number]) => { if (c.closeTime === undefined) throw new Error('fixture candle without closeTime'); return c.closeTime + 1; };
    for (const candle of candles) engine.ingest([candle], closedAt(candle));
    const lastCandle = candles.at(-1)!;
    expect(engine.last?.t).toBe(lastCandle.t);
    expect(digest([engine.history, engine.chartEmaObservations(), engine.chartAtrSlope('1h', closedAt(lastCandle))]))
      .toBe('e6c35ecf58d8df8d01f583de7c42a134eecaae266944a05426cff7330f421ada');
  });

  it('FAST trade bars and their quality counters are unchanged', () => {
    const instrumentId = 'SOLANA_JUPITER:TEST';
    const builder = new TradeBarBuilder({ ...FAST_TRADE_BARS, instrumentId });
    for (let i = 0; i < 5000; i++) {
      const event = { instrumentId, eventId: 'trade' + i, eventTimeMs: START + i * 10, priceFp: 1_000_000_000n + BigInt(i),
        baseQtyFp: 1_000_000_000n, aggressor: (i % 2 ? 'sell' : 'buy') as 'sell' | 'buy', participant: 'p' + (i % 40), finality: 'final' as const };
      builder.ingest(event, event.eventTimeMs);
    }
    builder.advance(START + 52_000);
    expect(builder.quality().accepted).toBe(5000);
    expect(digest([builder.digest(), builder.quality()])).toBe('2a605c1ac1eb523b97b8a4acfb2df84fe6780b1a64a816d3aced9e4a6cd4f81e');
  });

  it('research bootstrap metrics are unchanged for fixed seeds', () => {
    // performanceMetrics reads only `r` and `bars`; the remaining BtTrade fields are filled with neutral values.
    const trades: BtTrade[] = Array.from({ length: 250 }, (_, i) => ({ r: ((i * 17) % 57 - 20) / 19, bars: i % 7,
      entryT: 0, exitT: 0, entry: 0, exit: 0, reason: 'fixture', regime: 'fixture', segment: 'OOS', mfe: 0, mae: 0 } as BtTrade));
    expect(digest([31, 32, 33].map((seed) => performanceMetrics(trades, 0.5, 8000, '1h', seed))))
      .toBe('f3d2b575d2ada1536574c64abfae779509dd93cddf73d274382e8d4bcba4fb32');
  });
});
