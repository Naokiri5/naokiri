import { describe, expect, it } from 'vitest';
import { synthCandles } from './helpers.js';
import { assessFallingKnife, KNIFE_EXPIRY_BARS, KNIFE_REPLAY_BARS } from '../src/regime/fallingKnife.js';
import { SHOCK_BASELINE_BARS } from '../src/regime/shock.js';
import type { Candle } from '../src/market/types.js';

const H = 3_600_000;
const calm = () => synthCandles(60, { vol: 0.002, seed: 7 });
const bar = (prev: Candle, o: number, h: number, l: number, c: number, v = 1200): Candle => {
  const t = prev.t + H;
  return { t, closeTime: t + H - 1, o, h, l, c, v };
};
/** Append a bar defined relative to the series, using absolute prices. */
const add = (bars: Candle[], o: number, h: number, l: number, c: number) => [...bars, bar(bars.at(-1)!, o, h, l, c)];

function afterCrash() {
  const base = calm();
  const origin = base.at(-1)!.c;
  const crashClose = origin * 0.9;
  const bars = add(base, origin, origin, crashClose * 0.995, crashClose);
  return { bars, origin, crashClose, low: crashClose * 0.995 };
}

describe('assessFallingKnife', () => {
  it('returns null with too little history', () => {
    expect(assessFallingKnife(synthCandles(SHOCK_BASELINE_BARS + 1, { vol: 0.002 }))).toBeNull();
  });

  it('is NORMAL with no restriction on calm data', () => {
    expect(assessFallingKnife(calm())).toMatchObject({ state: 'NORMAL', entryRestriction: 'NONE', shockAt: null, anchors: null,
      barsSinceShock: null, tradingAuthority: false, transitions: [] });
  });

  it('enters SHOCK_DETECTED with NO_NEW_LONGS on a crash bar', () => {
    const { bars, origin, low } = afterCrash();
    const a = assessFallingKnife(bars)!;
    expect(a).toMatchObject({ state: 'SHOCK_DETECTED', entryRestriction: 'NO_NEW_LONGS', shockAt: bars.at(-1)!.t, barsSinceShock: 0 });
    expect(a.anchors).toMatchObject({ origin, low });
    expect(a.anchors!.midpoint).toBeCloseTo((origin + low) / 2);
  });

  it('does not treat an upward shock as a knife', () => {
    const base = calm(); const p = base.at(-1)!.c;
    expect(assessFallingKnife(add(base, p, p * 1.12, p, p * 1.1))!.state).toBe('NORMAL');
  });

  it('moves to COLLAPSE_CONTINUING on a further lower low', () => {
    const { bars, low } = afterCrash();
    const a = assessFallingKnife(add(bars, bars.at(-1)!.c, bars.at(-1)!.c, low * 0.999, low * 1.0005))!;
    expect(a.state).toBe('COLLAPSE_CONTINUING');
    expect(a.entryRestriction).toBe('NO_NEW_LONGS');
    expect(a.anchors!.low).toBeCloseTo(low * 0.999);
  });

  it('moves to STABILIZATION_CANDIDATE when a bar holds above the low', () => {
    const { bars, low, crashClose } = afterCrash();
    const a = assessFallingKnife(add(bars, crashClose, crashClose * 1.002, low * 1.001, crashClose * 1.001))!;
    expect(a.state).toBe('STABILIZATION_CANDIDATE');
    expect(a.entryRestriction).toBe('NO_NEW_LONGS');
  });

  function toReversal() {
    const { bars, origin, low, crashClose } = afterCrash();
    let s = add(bars, crashClose, crashClose * 1.002, low * 1.001, crashClose * 1.001);
    const midpoint = (origin + low) / 2;
    const revClose = midpoint * 1.002, revHigh = revClose * 1.001;
    s = add(s, crashClose * 1.001, revHigh, low * 1.001, revClose);
    return { s, low, revHigh, revClose };
  }

  it('moves to REVERSAL_CANDIDATE when a close reclaims the midpoint', () => {
    const { s } = toReversal();
    const a = assessFallingKnife(s)!;
    expect(a.state).toBe('REVERSAL_CANDIDATE');
    expect(a.entryRestriction).toBe('REVERSAL_RESEARCH_ONLY');
    expect(a.transitions.map((t) => t.to)).toEqual(['SHOCK_DETECTED', 'STABILIZATION_CANDIDATE', 'REVERSAL_CANDIDATE']);
  });

  it('confirms RECOVERY_CONFIRMED when a close clears the reversal bar high', () => {
    const { s, revHigh, low } = toReversal();
    const a = assessFallingKnife(add(s, s.at(-1)!.c, revHigh * 1.01, s.at(-1)!.c, revHigh * 1.005))!;
    expect(a.state).toBe('RECOVERY_CONFIRMED');
    expect(a.entryRestriction).toBe('NONE');
    expect(a.anchors!.low).toBeCloseTo(low);
  });

  it('stays REVERSAL_CANDIDATE when the next close does not clear the reversal high', () => {
    const { s, revHigh } = toReversal();
    const a = assessFallingKnife(add(s, s.at(-1)!.c, revHigh, s.at(-1)!.c * 0.999, revHigh * 0.9995))!;
    expect(a.state).toBe('REVERSAL_CANDIDATE');
  });

  it('INVALIDATES a reversal on a lower low', () => {
    const { s, low } = toReversal();
    // A wicked lower low with an ordinary close (no shock) breaks the reversal hypothesis.
    const a = assessFallingKnife(add(s, s.at(-1)!.c, s.at(-1)!.c, low * 0.998, s.at(-1)!.c * 0.999))!;
    expect(a.state).toBe('INVALIDATED');
    expect(a.entryRestriction).toBe('NO_NEW_LONGS');
    expect(a.transitions.at(-1)).toMatchObject({ from: 'REVERSAL_CANDIDATE', to: 'INVALIDATED' });
  });

  it('expires back to NORMAL after KNIFE_EXPIRY_BARS without a new low, but not one bar earlier', () => {
    const { bars, low, crashClose } = afterCrash();
    expect(KNIFE_EXPIRY_BARS).toBeLessThan(KNIFE_REPLAY_BARS);
    // Flat bars hold above the low and never reclaim the midpoint (they stay at the crash close).
    const flat = (s: Candle[]) => add(s, crashClose, crashClose * 1.0005, low * 1.001, crashClose);
    let early = bars, expired = bars;
    for (let i = 0; i < KNIFE_EXPIRY_BARS - 1; i++) early = flat(early);
    for (let i = 0; i < KNIFE_EXPIRY_BARS; i++) expired = flat(expired);
    expect(assessFallingKnife(early)!.state).toBe('STABILIZATION_CANDIDATE');
    const a = assessFallingKnife(expired)!;
    expect(a).toMatchObject({ state: 'NORMAL', entryRestriction: 'NONE', shockAt: null, anchors: null });
    expect(a.transitions.at(-1)).toMatchObject({ from: 'STABILIZATION_CANDIDATE', to: 'NORMAL' });
  });

  it('is prefix-stable: the state at a prefix is not changed by later bars', () => {
    const { s } = toReversal();
    const prefix = assessFallingKnife(s);
    const later = [...s, bar(s.at(-1)!, s.at(-1)!.c, s.at(-1)!.c * 1.2, s.at(-1)!.c, s.at(-1)!.c * 1.15)];
    expect(assessFallingKnife(later.slice(0, -1))).toEqual(prefix);
  });

  it('restarts the expiry clock on a fresh down shock that does not make a new low', () => {
    const { bars: crashed, origin, low } = afterCrash();
    let bars = crashed;
    // Rally back toward the origin, then a second sharp drop that stays above the episode low.
    for (let i = 0; i < KNIFE_EXPIRY_BARS - 3; i++) {
      const p = bars.at(-1)!.c, next = p + (origin - p) * 0.2;
      bars = add(bars, p, next * 1.001, p * 0.999, next);
    }
    const top = bars.at(-1)!.c;
    bars = add(bars, top, top, top * 0.915, top * 0.92);
    expect(top * 0.915).toBeGreaterThan(low);
    expect(assessFallingKnife(bars)!.state).toBe('SHOCK_DETECTED');
    for (let i = 0; i < 3; i++) {
      const p = bars.at(-1)!.c;
      bars = add(bars, p, p * 1.001, p * 0.999, p);
    }
    // The original low is now KNIFE_EXPIRY_BARS old, but the fresh shock keeps the episode (and its caution) active.
    const a = assessFallingKnife(bars)!;
    expect(a.state).not.toBe('NORMAL');
    expect(a.entryRestriction).not.toBe('NONE');
    expect(a.shockAt).toBe(bars.at(-4)!.t);
  });
});
