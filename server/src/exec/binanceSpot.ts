type RecordValue = Record<string, unknown>;

export interface BinancePriceFilter {
  minPrice: string;
  maxPrice: string;
  tickSize: string;
}

export interface BinanceLotFilter {
  minQty: string;
  maxQty: string;
  stepSize: string;
}

export interface BinanceNotionalFilter {
  minNotional: string;
  maxNotional: string | null;
  applyMinToMarket: boolean;
  applyMaxToMarket: boolean;
  avgPriceMins: number;
}

export interface BinanceSpotSymbolRules {
  symbol: string;
  base: string;
  quote: string;
  status: string;
  priceFilter: BinancePriceFilter;
  lotSize: BinanceLotFilter;
  marketLotSize: BinanceLotFilter | null;
  notionalFilters: readonly BinanceNotionalFilter[];
}

export interface BinanceSpotRulesRejection {
  index: number;
  symbol: string | null;
  reason: string;
}

export interface BinanceSpotExchangeInfo {
  symbols: BinanceSpotSymbolRules[];
  rejected: BinanceSpotRulesRejection[];
}

export interface BinanceMarketQuantityCheck {
  ok: true;
  quantity: string;
  referenceNotional: string;
  requiresVenueConfirmation: true;
}

export interface BinanceMarketQuantityRejection {
  ok: false;
  reason: string;
}

export interface BinanceSpotOrderSigningRequest {
  environment: 'LIVE';
  accountId: string;
  intentId: string;
  authorizationId: string;
  clientOrderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  type: 'MARKET';
  quantity: string;
  expiresAt: number;
}

/** Contract for an external signer; this repository intentionally provides no implementation. */
export interface BinanceSpotTradeSigner {
  signOrder(request: BinanceSpotOrderSigningRequest): Promise<{
    keyId: string;
    timestamp: number;
    signature: string;
  }>;
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
    throw new Error(`Binance exchangeInfo has invalid ${name}`);
  }
  return value;
}

function decimal(value: unknown, name: string, allowZero: boolean): string {
  if (typeof value !== 'string' || value.length > 64 || !/^\d+(?:\.\d+)?$/.test(value)) {
    throw new Error(`Binance exchangeInfo has invalid ${name}`);
  }
  const parsed = parseDecimal(value);
  if (parsed.units < 0n || (!allowZero && parsed.units === 0n)) {
    throw new Error(`Binance exchangeInfo has out-of-range ${name}`);
  }
  return value;
}

function parseDecimal(value: string): { units: bigint; scale: number } {
  const [whole, fraction = ''] = value.split('.');
  return { units: BigInt(`${whole}${fraction}`), scale: fraction.length };
}

function scaled(value: string, scale: number): bigint {
  const parsed = parseDecimal(value);
  return parsed.units * 10n ** BigInt(scale - parsed.scale);
}

function formatDecimal(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  if (scale === 0) return `${negative ? '-' : ''}${digits}`;
  const whole = digits.slice(0, -scale);
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

function compareDecimal(left: string, right: string): number {
  const scale = Math.max(parseDecimal(left).scale, parseDecimal(right).scale);
  const a = scaled(left, scale);
  const b = scaled(right, scale);
  return a < b ? -1 : a > b ? 1 : 0;
}

function multiplyDecimal(left: string, right: string): string {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  return formatDecimal(a.units * b.units, a.scale + b.scale);
}

function parseLotFilter(value: unknown, name: string): BinanceLotFilter {
  if (!isRecord(value)) throw new Error(`Binance exchangeInfo has invalid ${name}`);
  const result = {
    minQty: decimal(value.minQty, `${name}.minQty`, true),
    maxQty: decimal(value.maxQty, `${name}.maxQty`, false),
    stepSize: decimal(value.stepSize, `${name}.stepSize`, false),
  };
  if (compareDecimal(result.minQty, result.maxQty) > 0) {
    throw new Error(`Binance exchangeInfo has inconsistent ${name}`);
  }
  return result;
}

function parseNotionalFilter(value: unknown, type: 'NOTIONAL' | 'MIN_NOTIONAL'): BinanceNotionalFilter {
  if (!isRecord(value)) throw new Error(`Binance exchangeInfo has invalid ${type}`);
  const minNotional = decimal(value.minNotional, `${type}.minNotional`, true);
  const rawMax = type === 'NOTIONAL' ? decimal(value.maxNotional, `${type}.maxNotional`, true) : '0';
  const maxNotional = compareDecimal(rawMax, '0') > 0 ? rawMax : null;
  if (maxNotional && compareDecimal(minNotional, maxNotional) > 0) {
    throw new Error(`Binance exchangeInfo has inconsistent ${type}`);
  }
  const minFlag = type === 'NOTIONAL' ? value.applyMinToMarket : value.applyToMarket;
  const maxFlag = type === 'NOTIONAL' ? value.applyMaxToMarket : false;
  const parseFlag = (flag: unknown, name: string) => {
    if (flag === true || flag === 'true') return true;
    if (flag === false || flag === 'false') return false;
    throw new Error(`Binance exchangeInfo has invalid ${type}.${name}`);
  };
  const avgPriceMins = value.avgPriceMins;
  if (!Number.isSafeInteger(avgPriceMins) || (avgPriceMins as number) < 0) {
    throw new Error(`Binance exchangeInfo has invalid ${type}.avgPriceMins`);
  }
  return {
    minNotional,
    maxNotional,
    applyMinToMarket: parseFlag(minFlag, type === 'NOTIONAL' ? 'applyMinToMarket' : 'applyToMarket'),
    applyMaxToMarket: parseFlag(maxFlag, 'applyMaxToMarket'),
    avgPriceMins: avgPriceMins as number,
  };
}

export function parseBinanceSpotSymbolRules(value: unknown): BinanceSpotSymbolRules {
  if (!isRecord(value) || !Array.isArray(value.filters)) {
    throw new Error('Binance exchangeInfo has invalid symbol record');
  }
  const byType = new Map<string, unknown>();
  for (const filter of value.filters) {
    if (!isRecord(filter) || typeof filter.filterType !== 'string' || byType.has(filter.filterType)) {
      throw new Error('Binance exchangeInfo has invalid or duplicate filter');
    }
    byType.set(filter.filterType, filter);
  }
  const price = byType.get('PRICE_FILTER');
  if (!isRecord(price)) throw new Error('Binance exchangeInfo is missing PRICE_FILTER');
  const priceFilter = {
    minPrice: decimal(price.minPrice, 'PRICE_FILTER.minPrice', true),
    maxPrice: decimal(price.maxPrice, 'PRICE_FILTER.maxPrice', true),
    tickSize: decimal(price.tickSize, 'PRICE_FILTER.tickSize', true),
  };
  if (compareDecimal(priceFilter.maxPrice, '0') > 0 &&
      compareDecimal(priceFilter.minPrice, priceFilter.maxPrice) > 0) {
    throw new Error('Binance exchangeInfo has inconsistent PRICE_FILTER');
  }
  const lotSize = parseLotFilter(byType.get('LOT_SIZE'), 'LOT_SIZE');
  const marketFilter = byType.get('MARKET_LOT_SIZE');
  const notionalFilters = [
    ...(byType.has('NOTIONAL') ? [parseNotionalFilter(byType.get('NOTIONAL'), 'NOTIONAL')] : []),
    ...(byType.has('MIN_NOTIONAL') ? [parseNotionalFilter(byType.get('MIN_NOTIONAL'), 'MIN_NOTIONAL')] : []),
  ];
  if (!notionalFilters.length) throw new Error('Binance exchangeInfo is missing a notional filter');
  return {
    symbol: requiredString(value.symbol, 'symbol'),
    base: requiredString(value.baseAsset, 'baseAsset'),
    quote: requiredString(value.quoteAsset, 'quoteAsset'),
    status: requiredString(value.status, 'status'),
    priceFilter,
    lotSize,
    marketLotSize: marketFilter === undefined ? null : parseLotFilter(marketFilter, 'MARKET_LOT_SIZE'),
    notionalFilters,
  };
}

/** Parse each public symbol independently so one unsupported rule cannot hide valid symbols. */
export function parseBinanceSpotExchangeInfo(value: unknown): BinanceSpotExchangeInfo {
  if (!isRecord(value) || !Array.isArray(value.symbols)) {
    throw new Error('Binance exchangeInfo has invalid response');
  }
  const symbols: BinanceSpotSymbolRules[] = [];
  const rejected: BinanceSpotRulesRejection[] = [];
  for (const [index, rawSymbol] of value.symbols.entries()) {
    try {
      symbols.push(parseBinanceSpotSymbolRules(rawSymbol));
    } catch (error) {
      rejected.push({
        index,
        symbol: isRecord(rawSymbol) && typeof rawSymbol.symbol === 'string' ? rawSymbol.symbol : null,
        reason: error instanceof Error ? error.message.slice(0, 200) : 'INVALID_SYMBOL_FILTERS',
      });
    }
  }
  return { symbols, rejected };
}

function gcd(left: bigint, right: bigint): bigint {
  let a = left;
  let b = right;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

function commonStep(left: string, right: string): string {
  const scale = Math.max(parseDecimal(left).scale, parseDecimal(right).scale);
  const a = scaled(left, scale);
  const b = scaled(right, scale);
  return formatDecimal((a / gcd(a, b)) * b, scale);
}

function floorToStep(value: string, step: string): string {
  const scale = Math.max(parseDecimal(value).scale, parseDecimal(step).scale);
  const quantity = scaled(value, scale);
  const stepUnits = scaled(step, scale);
  return formatDecimal((quantity / stepUnits) * stepUnits, scale);
}

export function checkBinanceMarketQuantity(
  rules: BinanceSpotSymbolRules,
  desiredQuantity: string,
  referencePrice: string,
): BinanceMarketQuantityCheck | BinanceMarketQuantityRejection {
  if (rules.status !== 'TRADING') return { ok: false, reason: 'SYMBOL_NOT_TRADING' };
  let desired: string;
  let price: string;
  try {
    desired = decimal(desiredQuantity, 'quantity', false);
    price = decimal(referencePrice, 'referencePrice', false);
  } catch {
    return { ok: false, reason: 'INVALID_QUANTITY_OR_REFERENCE_PRICE' };
  }

  const marketLotSize = rules.marketLotSize ?? rules.lotSize;
  const step = commonStep(rules.lotSize.stepSize, marketLotSize.stepSize);
  const quantity = floorToStep(desired, step);
  for (const filter of [rules.lotSize, marketLotSize]) {
    if (compareDecimal(quantity, filter.minQty) < 0) return { ok: false, reason: 'QUANTITY_BELOW_MINIMUM' };
    if (compareDecimal(quantity, filter.maxQty) > 0) return { ok: false, reason: 'QUANTITY_ABOVE_MAXIMUM' };
  }

  const referenceNotional = multiplyDecimal(quantity, price);
  for (const filter of rules.notionalFilters) {
    if (filter.applyMinToMarket && compareDecimal(referenceNotional, filter.minNotional) < 0) {
      return { ok: false, reason: 'NOTIONAL_BELOW_MINIMUM' };
    }
    if (filter.applyMaxToMarket && filter.maxNotional &&
        compareDecimal(referenceNotional, filter.maxNotional) > 0) {
      return { ok: false, reason: 'NOTIONAL_ABOVE_MAXIMUM' };
    }
  }
  return { ok: true, quantity, referenceNotional, requiresVenueConfirmation: true };
}
