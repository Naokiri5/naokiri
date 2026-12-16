import { market } from '../market/store.js';
import { validateCandles } from '../chart/analysis.js';
/** Pearson correlation of the last N 1h log returns. null ⇒ unknown (callers must be conservative). */
export function correlation(a: string, b: string, n = 100, asOf?: number): number | null {
  if (a === b) return 1;
  const da = market.deep.get(a), db = market.deep.get(b);
  const ca = da?.engines['1h'].candles, cb = db?.engines['1h'].candles;
  if (!ca || !cb) return null;
  // Exposure authorization requires point-in-time valid returns. Unknown or stale
  // correlation is conservatively counted as correlated by the caller.
  if (asOf !== undefined && (da?.integrityIssues?.['1h']?.length || db?.integrityIssues?.['1h']?.length ||
      validateCandles(ca, '1h', asOf).length || validateCandles(cb, '1h', asOf).length)) return null;
  const mb = new Map(cb.map((c) => [c.t, c.c]));
  const pairs: [number, number][] = [];
  for (let i = 1; i < ca.length; i++) { const x0 = mb.get(ca[i - 1].t), x1 = mb.get(ca[i].t); if (x0 && x1) pairs.push([Math.log(ca[i].c / ca[i - 1].c), Math.log(x1 / x0)]); }
  const s = pairs.slice(-n); if (s.length < 30) return null;
  const mx = s.reduce((t, p) => t + p[0], 0) / s.length, my = s.reduce((t, p) => t + p[1], 0) / s.length;
  let sxy = 0, sxx = 0, syy = 0; for (const [x, y] of s) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}
