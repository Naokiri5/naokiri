import { describe, expect, it } from 'vitest';
import { synthCandles } from './helpers.js';
import { assessMarketShock, SHOCK_BASELINE_BARS } from '../src/regime/shock.js';
import type { Candle } from '../src/market/types.js';

const H = 3_600_000;
const calm = (n = 60) => synthCandles(n, { vol: 0.002, seed: 7 });
function next(prev: Candle, o: Partial<Candle> & { c: number }): Candle {
  const t = prev.t + H;
  const open = o.o ?? prev.c;
  return { t, closeTime: t + H - 1, o: open, h: o.h ?? Math.max(open, o.c), l: o.l ?? Math.min(open, o.c), v: o.v ?? 1200, ...o };
}
const crash = (base: Candle[]) => [...base, next(base.at(-1)!, { c: base.at(-1)!.c * 0.9, v: 1250 })];

describe('assessMarketShock', () => {
  it('returns null with insufficient history', () => {
    expect(assessMarketShock(calm(SHOCK_BASELINE_BARS + 1))).toBeNull();
    expect(assessMarketShock([])).toBeNull();
    expect(assessMarketShock(calm(SHOCK_BASELINE_BARS + 2))).not.toBeNull();
  });

  it('fails closed on non-positive prices anywhere in the window', () => {
    for (const patch of [{ c: 0 }, { o: -1 }, { h: 1, l: 2 }] as Partial<Candle>[]) {
      const bars = calm();
      bars[bars.length - 10] = { ...bars[bars.length - 10], ...patch };
      expect(assessMarketShock(bars)).toBeNull();
    }
  });

  it('reports no shock on calm data', () => {
    const a = assessMarketShock(calm())!;
    expect(a.shock).toBe(false);
    expect(a.direction).toBeNull();
    expect(a.reasons).toEqual([]);
    expect(a.tradingAuthority).toBe(false);
  });

  it('flags EXTREME_RETURN DOWN for a large drop after a calm baseline', () => {
    const bars = crash(calm());
    const a = assessMarketShock(bars)!;
    expect(a).toMatchObject({ shock: true, direction: 'DOWN', barTime: bars.at(-1)!.t, tradingAuthority: false });
    expect(a.reasons).toContain('EXTREME_RETURN');
    expect(a.returnZ).toBeLessThan(-4);
  });

  it('flags an UP shock symmetrically', () => {
    const base = calm();
    const a = assessMarketShock([...base, next(base.at(-1)!, { c: base.at(-1)!.c * 1.1 })])!;
    expect(a).toMatchObject({ shock: true, direction: 'UP' });
  });

  it('flags RANGE_AND_VOLUME_EXPANSION without an extreme close-to-close return', () => {
    const base = calm();
    const p = base.at(-1)!.c;
    const a = assessMarketShock([...base, next(base.at(-1)!, { c: p * 1.0005, h: p * 1.06, l: p * 0.94, v: 9000 })])!;
    expect(a.shock).toBe(true);
    expect(a.reasons).toEqual(['RANGE_AND_VOLUME_EXPANSION']);
    expect(a.direction).toBe('UP');
    expect(a.volumeZ).toBeGreaterThanOrEqual(3);
    expect(a.rangeToPriorAtr).toBeGreaterThanOrEqual(2.5);
  });

  it('does not flag a wide bar on ordinary volume', () => {
    const base = calm();
    const p = base.at(-1)!.c;
    const a = assessMarketShock([...base, next(base.at(-1)!, { c: p * 1.0005, h: p * 1.06, l: p * 0.94, v: 1200 })])!;
    expect(a.shock).toBe(false);
  });

  it('has no look-ahead: later bars never change the assessment of an earlier prefix', () => {
    const full = crash(calm(70));
    // Assess every prefix of the longer series, then again on a series extended with a crash: prefixes unchanged.
    const extended = crash(full);
    for (let k = SHOCK_BASELINE_BARS + 2; k <= full.length; k++) {
      expect(assessMarketShock(extended.slice(0, k))).toEqual(assessMarketShock(full.slice(0, k)));
    }
  });

  it('is deterministic and does not mutate its input', () => {
    const bars = crash(calm());
    const copy = JSON.stringify(bars);
    expect(assessMarketShock(bars)).toEqual(assessMarketShock(bars));
    expect(JSON.stringify(bars)).toBe(copy);
  });
});
