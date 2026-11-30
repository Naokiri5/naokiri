import { describe, expect, it } from 'vitest';
import { filterEquityCurve, parseDisplayPreferences } from './workspacePreferences';
import { currentSection } from './components/SectionIndex';

describe('V22 display preferences', () => {
  it('validates only local presentation preferences', () => {
    expect(parseDisplayPreferences(JSON.stringify({
      equityRange: '7D', researchTimeframe: '4h', reduceMotion: true, sidebarCollapsed: true,
      mode: 'BOUNDED_LIVE', session: { active: true }, token: 'not-retained', tradeAuthority: true,
    }))).toEqual({ equityRange: '7D', researchTimeframe: '4h', reduceMotion: true, sidebarCollapsed: true });
  });
  it.each([null, '{', 'null', '[]', '{"equityRange":"1Y","researchTimeframe":"5m","reduceMotion":"true","sidebarCollapsed":"yes"}'])('uses safe defaults for invalid preference %s', raw => {
    expect(parseDisplayPreferences(raw)).toEqual({ equityRange: 'ALL', researchTimeframe: '1h', reduceMotion: false, sidebarCollapsed: false });
  });
  it('filters recorded equity without manufacturing samples or modifying original data', () => {
    const day = 86_400_000;
    const now = 100 * day;
    const points = [
      { t: now - 31 * day, equity: 8 }, { t: now - 7 * day, equity: 9 },
      { t: now - day, equity: 10 }, { t: now, equity: 11 },
      { t: now + 1, equity: 12 }, { t: now, equity: NaN }, { t: NaN, equity: 3 },
    ];
    expect(filterEquityCurve(points, '24H', now)).toEqual(points.slice(2, 4));
    expect(filterEquityCurve(points, '7D', now)).toEqual(points.slice(1, 4));
    expect(filterEquityCurve(points, '30D', now)).toEqual(points.slice(1, 4));
    expect(filterEquityCurve(points, 'ALL', now)).toEqual(points.slice(0, 4));
    expect(points).toHaveLength(7);
    expect(filterEquityCurve([], 'ALL', now)).toEqual([]);
  });
});

describe('V22 section tracker', () => {
  const sections = [{ id: 'first', top: -30 }, { id: 'second', top: 50 }, { id: 'third', top: 50 }, { id: 'last', top: 400 }];
  it('tracks the latest passed section and preserves focus in same-row anchors', () => {
    expect(currentSection(sections, 0, false)).toBe('first');
    expect(currentSection(sections, 60, false)).toBe('second');
    expect(currentSection(sections, 60, false, 'third')).toBe('third');
  });
  it('handles scroll clamping at the bottom and empty targets', () => {
    expect(currentSection(sections, 0, true)).toBe('last');
    expect(currentSection(sections, 0, true, 'second')).toBe('second');
    expect(currentSection([], 0, false)).toBeUndefined();
  });
});
