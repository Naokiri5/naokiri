import { market } from '../market/store.js';
import { bookImpact } from '../market/quality.js';
import type { DexPair } from '../providers/dexscreener.js';

/** Part 2.5 asset safety classification. Incomplete checks can never yield a "safe" verdict. */
export type SafetyStatus = 'APPROVED_FOR_MONITORING' | 'CAUTION' | 'HIGH_RISK' | 'REJECTED' | 'UNVERIFIED';
export interface SafetyResult { status: SafetyStatus; reasons: string[]; checks: { name: string; result: 'PASS' | 'WARN' | 'FAIL' | 'NOT_AVAILABLE'; detail: string }[]; eligibleForAutomation: boolean }
export const SAFETY_LIMITS = { minQuoteVolume24h: 5_000_000, maxSpreadBps: 15, minDepth1pct: 150_000, pumpPct24h: 35, minTrades24h: 20_000 };

const rank: Record<SafetyStatus, number> = { APPROVED_FOR_MONITORING: 0, CAUTION: 1, UNVERIFIED: 2, HIGH_RISK: 3, REJECTED: 4 };
const worst = (a: SafetyStatus, b: SafetyStatus) => (rank[a] >= rank[b] ? a : b);

export function assessCexAsset(instrumentId: string): SafetyResult {
  const checks: SafetyResult['checks'] = []; const reasons: string[] = [];
  let status: SafetyStatus = 'APPROVED_FOR_MONITORING';
  const t = market.tickers.get(instrumentId); const d = market.deep.get(instrumentId);
  const add = (name: string, result: SafetyResult['checks'][0]['result'], detail: string, s?: SafetyStatus) => { checks.push({ name, result, detail }); if (s) { status = worst(status, s); reasons.push(`${name}: ${detail}`); } };
  if (!t) { add('market data', 'FAIL', 'no ticker', 'UNVERIFIED'); return { status, reasons, checks, eligibleForAutomation: false }; }
  t.quoteVolume >= SAFETY_LIMITS.minQuoteVolume24h ? add('24h volume', 'PASS', `$${fmt(t.quoteVolume)}`) : add('24h volume', 'FAIL', `$${fmt(t.quoteVolume)} < $${fmt(SAFETY_LIMITS.minQuoteVolume24h)}`, 'REJECTED');
  t.trades >= SAFETY_LIMITS.minTrades24h ? add('participation', 'PASS', `${t.trades} trades/24h`) : add('participation', 'WARN', `${t.trades} trades/24h`, 'CAUTION');
  const imp = bookImpact(d?.book ?? null, 'buy', 1000);
  if (!imp) add('order book', 'NOT_AVAILABLE', 'no depth snapshot', 'UNVERIFIED');
  else {
    imp.spreadBps <= SAFETY_LIMITS.maxSpreadBps ? add('spread', 'PASS', `${imp.spreadBps.toFixed(1)} bps`) : add('spread', 'FAIL', `${imp.spreadBps.toFixed(1)} bps > ${SAFETY_LIMITS.maxSpreadBps}`, 'HIGH_RISK');
    imp.depth1pct >= SAFETY_LIMITS.minDepth1pct ? add('depth ±1%', 'PASS', `$${fmt(imp.depth1pct)}`) : add('depth ±1%', 'WARN', `$${fmt(imp.depth1pct)} < $${fmt(SAFETY_LIMITS.minDepth1pct)}`, 'CAUTION');
  }
  Math.abs(t.changePct) >= SAFETY_LIMITS.pumpPct24h ? add('pump/dump pattern', 'FAIL', `${t.changePct.toFixed(1)}% in 24h`, 'HIGH_RISK') : add('pump/dump pattern', 'PASS', `${t.changePct.toFixed(1)}% in 24h`);
  const cg = market.cg.get(t.base);
  if (!cg) add('market-cap reference', 'NOT_AVAILABLE', 'not in CoinGecko top-250 (or not yet loaded)', 'CAUTION');
  else {
    add('market-cap reference', 'PASS', `rank #${cg.rank}, mcap $${fmt(cg.marketCap)}`);
    const turnover = cg.marketCap ? cg.volume / cg.marketCap : 0;
    turnover > 1.5 ? add('wash-trading proxy (volume/mcap)', 'WARN', `${turnover.toFixed(2)}× daily turnover`, 'CAUTION') : add('wash-trading proxy (volume/mcap)', 'PASS', `${turnover.toFixed(2)}×`);
  }
  const eligible = status === 'APPROVED_FOR_MONITORING' || status === 'CAUTION';
  return { status, reasons, checks, eligibleForAutomation: eligible };
}

/** DEX token heuristics. Mint checks alone cannot establish executable sell routes or automation eligibility. */
export function assessDexPair(p: DexPair, nowTs = Date.now()): SafetyResult & { hardLaunchRisk: boolean; requiredDexEvidenceComplete: boolean } {
  const checks: SafetyResult['checks'] = []; const reasons: string[] = [];
  let status: SafetyStatus = 'CAUTION';
  let hardLaunchRisk = false;
  const add = (name: string, result: SafetyResult['checks'][0]['result'], detail: string, s?: SafetyStatus, expectedLaunchRisk = false) => {
    checks.push({ name, result, detail });
    if (!s) return;
    status = worst(status, s);
    reasons.push(`${name}: ${detail}`);
    if (!expectedLaunchRisk && (s === 'REJECTED' || s === 'HIGH_RISK')) hardLaunchRisk = true;
  };
  add('contract permissions / sell simulation', 'NOT_AVAILABLE', 'Full contract and executable sell-route verification unavailable', 'UNVERIFIED');
  const { liquidityUsd, buys24h, sells24h, fdv, volume24h, change24h } = p;
  const liquidityAvailable = liquidityUsd !== null && Number.isFinite(liquidityUsd) && liquidityUsd >= 0;
  const activityAvailable = buys24h !== null && sells24h !== null && Number.isSafeInteger(buys24h) &&
    Number.isSafeInteger(sells24h) && buys24h >= 0 && sells24h >= 0;
  if (!liquidityAvailable) add('pool liquidity', 'NOT_AVAILABLE', 'Liquidity observation unavailable', 'UNVERIFIED');
  else if (liquidityUsd < 10_000) add('pool liquidity', 'FAIL', `$${fmt(liquidityUsd)}`, 'REJECTED');
  else if (liquidityUsd < 100_000) add('pool liquidity', 'WARN', `$${fmt(liquidityUsd)}`, 'HIGH_RISK');
  else add('pool liquidity', 'PASS', `$${fmt(liquidityUsd)}`);
  if (!activityAvailable) add('sell activity', 'NOT_AVAILABLE', '24h buy or sell count unavailable', 'UNVERIFIED');
  else if (buys24h > 30 && sells24h === 0) add('sell activity', 'FAIL', `${buys24h} buys, 0 sells — possible honeypot`, 'REJECTED');
  else if (sells24h > 0 && buys24h / sells24h > 5) add('buy/sell imbalance', 'WARN', `${buys24h}/${sells24h}`, 'HIGH_RISK');
  else add('sell activity', 'PASS', `${buys24h} buys / ${sells24h} sells`);
  const ageH = p.pairCreatedAt ? (nowTs - p.pairCreatedAt) / 3600_000 : null;
  if (ageH == null) add('pair age', 'NOT_AVAILABLE', 'unknown');
  else if (ageH < 24) add('pair age', 'WARN', `${ageH.toFixed(1)}h old`, 'HIGH_RISK', true); else add('pair age', 'PASS', `${(ageH / 24).toFixed(1)}d`);
  if (liquidityAvailable && liquidityUsd > 0 && fdv !== null && fdv / liquidityUsd > 200)
    add('FDV/liquidity', 'WARN', `${(fdv / liquidityUsd).toFixed(0)}×`, 'HIGH_RISK');
  if (liquidityAvailable && liquidityUsd > 0 && volume24h !== null && volume24h / liquidityUsd > 50)
    add('volume/liquidity (wash proxy)', 'WARN', `${(volume24h / liquidityUsd).toFixed(0)}×`, 'HIGH_RISK');
  if (change24h !== null && Math.abs(change24h) > 300) add('pump/dump pattern', 'WARN', `${change24h.toFixed(0)}% 24h`, 'HIGH_RISK');
  if (!p.hasWebsite && !p.hasSocials) add('project metadata', 'WARN', 'no website or socials', 'CAUTION');
  return { status, reasons, checks, eligibleForAutomation: false, hardLaunchRisk,
    requiredDexEvidenceComplete: liquidityAvailable && activityAvailable };
}
const fmt = (x: number) => (x >= 1e9 ? `${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `${(x / 1e3).toFixed(1)}K` : x.toFixed(0));
