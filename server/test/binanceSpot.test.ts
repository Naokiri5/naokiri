import { describe, expect, it } from 'vitest';
import {
  checkBinanceMarketQuantity,
  parseBinanceSpotExchangeInfo,
  parseBinanceSpotSymbolRules,
} from '../src/exec/binanceSpot.js';

const SYMBOL = {
  symbol: 'BTCUSDT',
  status: 'TRADING',
  baseAsset: 'BTC',
  quoteAsset: 'USDT',
  filters: [
    { filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '1000000', tickSize: '0.01' },
    { filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '1000', stepSize: '0.01' },
    { filterType: 'MARKET_LOT_SIZE', minQty: '0.001', maxQty: '500', stepSize: '0.001' },
    {
      filterType: 'NOTIONAL', minNotional: '10', maxNotional: '100000',
      applyMinToMarket: true, applyMaxToMarket: true, avgPriceMins: 5,
    },
  ],
};

describe('Binance Spot order-rule foundation', () => {
  it('parses explicit price, lot, market-lot and notional filters without zero defaults', () => {
    const rules = parseBinanceSpotSymbolRules(SYMBOL);
    expect(rules.priceFilter).toEqual({ minPrice: '0.01', maxPrice: '1000000', tickSize: '0.01' });
    expect(rules.marketLotSize?.stepSize).toBe('0.001');
    expect(rules.notionalFilters[0]).toMatchObject({
      minNotional: '10', maxNotional: '100000', applyMinToMarket: true, applyMaxToMarket: true,
    });
  });

  it('accepts disabled PRICE_FILTER bounds and a zero market minimum quantity', () => {
    const rules = parseBinanceSpotSymbolRules({
      ...SYMBOL,
      filters: SYMBOL.filters.map((filter) => filter.filterType === 'PRICE_FILTER'
        ? { ...filter, maxPrice: '0' }
        : filter.filterType === 'MARKET_LOT_SIZE' ? { ...filter, minQty: '0' } : filter),
    });
    expect(rules.priceFilter).toEqual({ minPrice: '0.01', maxPrice: '0', tickSize: '0.01' });
    expect(rules.priceFilter.maxPrice).toBe('0');
    expect(rules.marketLotSize?.minQty).toBe('0');
    expect(checkBinanceMarketQuantity(rules, '1', '10')).toMatchObject({ ok: true, quantity: '1' });
    expect(parseBinanceSpotSymbolRules({
      ...SYMBOL,
      filters: SYMBOL.filters.map((filter) => filter.filterType === 'PRICE_FILTER'
        ? { ...filter, minPrice: '0', maxPrice: '0', tickSize: '0' }
        : filter),
    }).priceFilter).toEqual({ minPrice: '0', maxPrice: '0', tickSize: '0' });
  });

  it('floors quantity to the common lot step and applies market notional bounds exactly', () => {
    const rules = parseBinanceSpotSymbolRules(SYMBOL);
    expect(checkBinanceMarketQuantity(rules, '1.239', '10')).toEqual({
      ok: true, quantity: '1.23', referenceNotional: '12.3', requiresVenueConfirmation: true,
    });
    expect(checkBinanceMarketQuantity(rules, '1.239', '1')).toMatchObject({
      ok: false, reason: 'NOTIONAL_BELOW_MINIMUM',
    });
    expect(checkBinanceMarketQuantity(rules, '500.01', '10')).toMatchObject({
      ok: false, reason: 'QUANTITY_ABOVE_MAXIMUM',
    });
  });

  it('uses exact common multiples when filter steps are not nested', () => {
    const rules = parseBinanceSpotSymbolRules({
      ...SYMBOL,
      filters: SYMBOL.filters.map((filter) => filter.filterType === 'MARKET_LOT_SIZE'
        ? { ...filter, stepSize: '0.03' }
        : filter.filterType === 'LOT_SIZE' ? { ...filter, stepSize: '0.02' } : filter),
    });
    expect(checkBinanceMarketQuantity(rules, '0.13', '100')).toMatchObject({
      ok: true, quantity: '0.12', referenceNotional: '12',
    });
  });

  it('fails closed on missing or duplicate filter data and symbols not trading', () => {
    expect(() => parseBinanceSpotSymbolRules({ ...SYMBOL, filters: SYMBOL.filters.slice(1) })).toThrow(/PRICE_FILTER/);
    expect(() => parseBinanceSpotSymbolRules({
      ...SYMBOL, filters: [...SYMBOL.filters, SYMBOL.filters[0]],
    })).toThrow(/duplicate filter/);
    const rules = parseBinanceSpotSymbolRules({ ...SYMBOL, status: 'BREAK' });
    expect(checkBinanceMarketQuantity(rules, '1', '100')).toMatchObject({
      ok: false, reason: 'SYMBOL_NOT_TRADING',
    });
  });

  it('isolates malformed symbols while retaining valid symbols in strict exchangeInfo parsing', () => {
    const mixed = parseBinanceSpotExchangeInfo({
      symbols: [
        SYMBOL,
        { ...SYMBOL, symbol: 'BROKENUSDT', filters: SYMBOL.filters.filter((filter) => filter.filterType !== 'LOT_SIZE') },
      ],
    });
    expect(mixed.symbols.map((rules) => rules.symbol)).toEqual(['BTCUSDT']);
    expect(mixed.rejected).toEqual([
      { index: 1, symbol: 'BROKENUSDT', reason: 'Binance exchangeInfo has invalid LOT_SIZE' },
    ]);
  });

  it('does not treat undocumented zero market step or maximum as disabled filters', () => {
    for (const patch of [{ stepSize: '0' }, { maxQty: '0' }]) {
      const filters = SYMBOL.filters.map((filter) => filter.filterType === 'MARKET_LOT_SIZE'
        ? { ...filter, ...patch }
        : filter);
      expect(() => parseBinanceSpotSymbolRules({ ...SYMBOL, filters })).toThrow(/MARKET_LOT_SIZE/);
    }
  });

  it('rejects invalid quantities, reference prices and missing notional rules', () => {
    const rules = parseBinanceSpotSymbolRules(SYMBOL);
    expect(checkBinanceMarketQuantity(rules, '1e-8', '10')).toMatchObject({
      ok: false, reason: 'INVALID_QUANTITY_OR_REFERENCE_PRICE',
    });
    expect(checkBinanceMarketQuantity(rules, '1', '0')).toMatchObject({
      ok: false, reason: 'INVALID_QUANTITY_OR_REFERENCE_PRICE',
    });
    expect(() => parseBinanceSpotSymbolRules({
      ...SYMBOL, filters: SYMBOL.filters.filter((filter) => filter.filterType !== 'NOTIONAL'),
    })).toThrow(/notional filter/);
  });
});
