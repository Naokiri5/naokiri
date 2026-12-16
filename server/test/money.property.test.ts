import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  floorPositiveCashUnits, formatDecimal, fromUnits, mulDecimal, parseDecimal, roundedUnitRatio, toUnits,
} from '../src/portfolio/money.js';

// Fixed seed: the generated cases are identical on every run, so a failure is reproducible offline.
const RUN = { seed: 20261213, numRuns: 2000 } as const;
const FACTOR = 10n ** 18n;

// Cash units with at most 15 significant digits: every such decimal survives a round trip through a double.
const cashUnits = fc.integer({ min: -(10 ** 15), max: 10 ** 15 });
// Finite amounts well inside the safe ledger range (about 90 million USDT).
const amount = fc.double({ min: -1e7, max: 1e7, noNaN: true, noDefaultInfinity: true });
const bigDecimal = fc.bigInt({ min: -(10n ** 27n), max: 10n ** 27n });

describe('exact money properties (fast-check)', () => {
  it('units survive a USDT round trip unchanged', () => {
    fc.assert(fc.property(cashUnits, (u) => {
      expect(toUnits(fromUnits(u))).toBe(u);
    }), RUN);
  });

  it('an exact half-unit tie always books the even neighbour', () => {
    // Random doubles almost never land on a tie, so build them: k units plus exactly half a unit.
    fc.assert(fc.property(fc.integer({ min: 0, max: 10 ** 6 }), fc.boolean(), (k, negative) => {
      const text = String(k).padStart(9, '0');
      const tie = Number(`${negative ? '-' : ''}${text.slice(0, -8)}.${text.slice(-8)}5`);
      const booked = Math.abs(toUnits(tie));
      expect(booked === k || booked === k + 1).toBe(true);
      expect(booked % 2).toBe(0);
    }), RUN);
  });

  it('rounding is symmetric in sign (half-even has no direction bias)', () => {
    fc.assert(fc.property(amount, (x) => {
      expect(toUnits(-x)).toBe(-toUnits(x) || 0);
    }), RUN);
  });

  it('rounding is monotonic: a larger amount never books fewer units', () => {
    fc.assert(fc.property(amount, amount, (a, b) => {
      const [lo, hi] = a <= b ? [a, b] : [b, a];
      expect(toUnits(lo)).toBeLessThanOrEqual(toUnits(hi));
    }), RUN);
  });

  it('an owner cap is never rounded upward', () => {
    fc.assert(fc.property(fc.double({ min: 0, max: 1e7, noNaN: true }), (cap) => {
      const floored = floorPositiveCashUnits(cap);
      const nearest = toUnits(cap);
      expect(floored).toBeLessThanOrEqual(nearest);
      expect(nearest - floored).toBeLessThanOrEqual(1);
    }), RUN);
  });

  it('cost-basis allocation rounds to the nearest unit', () => {
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 10n ** 30n }), fc.bigInt({ min: 1n, max: 10n ** 18n }), (num, den) => {
      const units = roundedUnitRatio(num, den);
      const error = units * den - num;
      expect(2n * (error < 0n ? -error : error) <= den).toBe(true);
    }), RUN);
  });

  it('decimal text round-trips through the NUMERIC(38,18) boundary', () => {
    fc.assert(fc.property(fc.bigInt({ min: -(10n ** 38n) + 1n, max: 10n ** 38n - 1n }), (v) => {
      expect(parseDecimal(formatDecimal(v))).toBe(v);
    }), RUN);
  });

  it('every rounding mode brackets the exact product within one step', () => {
    fc.assert(fc.property(bigDecimal, bigDecimal, (a, b) => {
      const exact = a * b; // scaled by 1e36; the result is scaled by 1e18
      const floor = mulDecimal(a, b, 'floor');
      const ceiling = mulDecimal(a, b, 'ceiling');
      const zero = mulDecimal(a, b, 'toward-zero');
      const even = mulDecimal(a, b, 'half-even');
      expect(floor * FACTOR <= exact && exact <= ceiling * FACTOR).toBe(true);
      expect(ceiling - floor <= 1n).toBe(true);
      expect(zero === floor || zero === ceiling).toBe(true);
      expect((zero < 0n ? -zero : zero) * FACTOR <= (exact < 0n ? -exact : exact)).toBe(true);
      expect(even === floor || even === ceiling).toBe(true);
      const distance = even * FACTOR - exact;
      expect(2n * (distance < 0n ? -distance : distance) <= FACTOR).toBe(true);
    }), RUN);
  });
});
