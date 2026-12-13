import { expect, it } from 'vitest';
import { fmt } from './api';

it('preserves locale, precision, signs and invalid data in repeated market rows', () => {
  for (const x of [null, undefined, NaN, Infinity, -Infinity, 0, -0, -13.105, 1e-8, 0.5, 1, 999.9999, 1000, 12861.999]) {
    for (const dp of [0, 2, 4, 8, 1, 2]) {
      const opts = { minimumFractionDigits: dp, maximumFractionDigits: dp };
      const valid = x != null && Number.isFinite(x);
      expect(fmt.usd(x, dp)).toBe(valid ? `${x < 0 ? '-' : ''}$${Math.abs(x).toLocaleString(undefined, opts)}` : '—');
      expect(fmt.num(x, dp)).toBe(valid ? x.toLocaleString(undefined, opts) : '—');
    }
    expect(fmt.px(x)).toBe(x == null || !Number.isFinite(x) ? '—' : x >= 1000
      ? x.toLocaleString(undefined, { maximumFractionDigits: 2 }) : x >= 1 ? x.toFixed(4) : x.toPrecision(4));
  }
  expect(() => fmt.num(1, -1)).toThrow(RangeError);
});
