import { describe, expect, it } from 'vitest';
import { MONEY_TOLERANCE, MONEY_TOLERANCE_UNITS, USDT_SCALE, parseDecimal, formatDecimal, mulDecimal, ledgerUnitsToDecimal, checkedUnits, fromUnits, toUnits } from '../src/portfolio/money.js';

describe('exact USDT units', () => {
  it('names the scale and tolerance', () => {
    expect(USDT_SCALE).toBe(8);
    expect(MONEY_TOLERANCE).toBe(1e-6);
    expect(MONEY_TOLERANCE_UNITS).toBe(100);
  });
  it('rounds half to even at the 8th decimal, computed exactly', () => {
    expect(toUnits(0.000000005)).toBe(0);   // tie -> even (0)
    expect(toUnits(0.000000015)).toBe(2);   // tie -> even (2)
    expect(toUnits(0.000000025)).toBe(2);   // tie -> even (2)
    expect(toUnits(0.000000035)).toBe(4);
    expect(toUnits(-0.000000005)).toBe(0);
    expect(toUnits(-0.000000015)).toBe(-2);
    expect(toUnits(-0.000000025)).toBe(-2);
    expect(toUnits(0.0000000051)).toBe(1);
    expect(toUnits(0.0000000049)).toBe(0);
    expect(Object.is(toUnits(-0.000000005), -0)).toBe(false);
  });
  it('is exact where float multiplication is not', () => {
    expect(toUnits(1.000000005)).toBe(100000000); // tie -> even
    expect(toUnits(1.000000015)).toBe(100000002);
    expect(toUnits(2.675e-8)).toBe(3);
    expect(toUnits(1.00000000500000001)).toBe(100000000); // text of the double is 1.000000005
    expect(toUnits(0.1 + 0.2)).toBe(30000000);   // 0.30000000000000004 rounds to 0.3
    expect(toUnits(1e-7)).toBe(10);
    expect(toUnits(1.5e-8)).toBe(2);
  });
  it('round-trips typical amounts', () => {
    for (const v of [0, 1, -1, 10000, 0.1, 123.45678912, -99.99999999, 0.00000001, 1e6, 5.5e-7]) expect(fromUnits(toUnits(v))).toBe(v);
    expect(toUnits(1000000)).toBe(100000000000000);
  });
  it('handles extreme magnitudes without -0 or float multiplication', () => {
    expect(toUnits(5e-324)).toBe(0);
    expect(Object.is(toUnits(-1.5e-9), -0)).toBe(false);
    expect(toUnits(-1.5e-9)).toBe(0);
    expect(toUnits(-1.5e-8)).toBe(-2);   // tie on the shortest decimal text -> even
    expect(() => toUnits(1e21)).toThrow('MONEY_OUT_OF_RANGE');
    expect(toUnits(50_000_000.12345678)).toBe(5_000_000_012_345_678);
  });
  it('throws on non-finite and out-of-range input', () => {
    for (const v of [NaN, Infinity, -Infinity]) expect(() => toUnits(v)).toThrow('MONEY_INVALID_AMOUNT');
    expect(() => toUnits(9.1e7)).toThrow('MONEY_OUT_OF_RANGE');
    expect(() => toUnits(-9.1e7)).toThrow('MONEY_OUT_OF_RANGE');
    expect(() => toUnits(1e300)).toThrow('MONEY_OUT_OF_RANGE');
    expect(toUnits(9e7)).toBe(9000000000000000);
    expect(() => fromUnits(1.5)).toThrow();
  });
  it('checkedUnits accepts only safe integers', () => {
    expect(checkedUnits(5)).toBe(5);
    expect(checkedUnits(-7n)).toBe(-7);
    for (const v of [1.5, '5', null, undefined, NaN, Number.MAX_SAFE_INTEGER + 1, BigInt(Number.MAX_SAFE_INTEGER) + 1n]) expect(() => checkedUnits(v)).toThrow();
  });
});

describe('exact PostgreSQL decimal boundary', () => {
  it('preserves full NUMERIC(38,18) precision, negative amounts and integer ledger units', () => {
    const max = '99999999999999999999.999999999999999999';
    expect(formatDecimal(parseDecimal(max))).toBe(max);
    expect(formatDecimal(parseDecimal('-0.000000000000000001'))).toBe('-0.000000000000000001');
    expect(formatDecimal(parseDecimal('-0.000000000000000000'))).toBe('0');
    expect(formatDecimal(ledgerUnitsToDecimal(9007199254740993n))).toBe('90071992.54740993');
  });
  it('rejects excess precision, notation, non-numeric input and overflow rather than rounding', () => {
    for (const value of ['1e2', '1.0000000000000000001', '100000000000000000000', 'NaN', ' 1', '1.', '.5', ''])
      expect(() => parseDecimal(value)).toThrow();
    expect(() => formatDecimal(10n ** 38n)).toThrow();
    expect(() => mulDecimal(parseDecimal('99999999999999999999'), parseDecimal('2'), 'ceiling')).toThrow();
  });
  it('requires an intentional rounding direction and handles signed ties exactly', () => {
    const unit = parseDecimal('0.000000000000000001'), half = parseDecimal('0.5');
    expect(mulDecimal(unit, half, 'ceiling')).toBe(1n);
    expect(mulDecimal(unit, half, 'floor')).toBe(0n);
    expect(mulDecimal(-unit, half, 'floor')).toBe(-1n);
    expect(mulDecimal(-unit, half, 'ceiling')).toBe(0n);
    expect(mulDecimal(unit, half, 'half-even')).toBe(0n);
    expect(mulDecimal(3n, half, 'half-even')).toBe(2n);
    expect(mulDecimal(-3n, half, 'half-even')).toBe(-2n);
    expect(mulDecimal(parseDecimal('0.1'), parseDecimal('0.2'), 'toward-zero')).toBe(parseDecimal('0.02'));
  });
});
