import { expect, it } from 'vitest';
import { discover } from '../src/market/discover.js';
import { market } from '../src/market/store.js';
import { seedInstrument } from './helpers.js';

it('ranks each list independently, preserving insertion order for ties and filtering by eligibility', () => {
  market.reset();
  try {
    const { inst } = seedInstrument('BTCUSDT');
    const ticker = market.tickers.get(inst.id)!;
    const cap = market.cg.get(inst.base)!;
    market.tickers.clear();
    for (const [base, quoteVolume, changePct] of [
      ['BTC', 1_000_000, 4], ['ETH', 2_000_000, 4], ['SOL', 2_000_000, -5], ['XRP', 999_999, 9],
    ] as const) {
      const symbol = base + 'USDT';
      const instrumentId = 'crypto:binance:' + symbol;
      market.tickers.set(instrumentId, { ...ticker, symbol, instrumentId, base, quoteVolume, changePct });
    }
    market.cg.set('SOL', { ...cap, symbol: 'SOL' });
    const result = discover();
    const bases = (rows: typeof result.gainers) => rows.map(r => r.base);
    expect(result.universe).toBe(3);
    expect(bases(result.volumeLeaders)).toEqual(['ETH', 'SOL', 'BTC']);
    expect(bases(result.gainers)).toEqual(['BTC', 'ETH', 'SOL']);
    expect(bases(result.losers)).toEqual(['SOL', 'BTC', 'ETH']);
    expect(bases(result.largeCaps)).toEqual(['BTC', 'SOL']);
    expect(bases(result.unusualVolume)).toEqual(['BTC']);
  } finally { market.reset(); }
});
