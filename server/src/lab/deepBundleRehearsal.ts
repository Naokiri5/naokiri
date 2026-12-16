import { validateDeepBundle, type DeepPositionBundle } from '../choice/dpbm.js';
import { bookFreshForExecution, walkBook } from '../market/quality.js';
import { formatDecimal, parseDecimal } from '../portfolio/money.js';
import type { Book } from '../providers/binance.js';

const MAX_EVIDENCE_AGE_MS = 30_000;
const positive = (v: number) => Number.isFinite(v) && v > 0;
const nonnegative = (v: number) => Number.isFinite(v) && v >= 0;
const rate = (v: number) => nonnegative(v) && v < 1;
const fresh = (at: number, now: number) => Number.isSafeInteger(at) && Number.isSafeInteger(now) && at > 0 &&
  now >= at && now - at <= MAX_EVIDENCE_AGE_MS;

export interface DeepFuturesLegPlan { legId: string; quantity: number; stopPrice: number }
export interface DeepFuturesMarginTier {
  /** Upper bound for the ENTIRE same-symbol isolated position (not just one leg). */
  notionalCeilingUsd: number;
  maxLeverage: number;
  maintenanceMarginRate: number;
}
export interface DeepFuturesRehearsalInput {
  bundle: DeepPositionBundle;
  legs: readonly DeepFuturesLegPlan[];
  now: number;
  market: {
    venue: 'BINANCE_FUTURES'; symbol: string; contract: 'LINEAR_USDT'; marginMode: 'ISOLATED';
    markPrice: number; markObservedAt: number; book: Book;
  };
  tierEvidence: { symbol: string; observedAt: number; tiers: readonly DeepFuturesMarginTier[] };
  availableCollateralUsd: number;
  isolatedCollateralUsd: number;
  leverage: number;
  /** Forecast costs, never rebate credits; applied to the larger entry/mark/stressed notional. */
  feeRate: number;
  maximumFundingDebitRatePerPeriod: number;
  fundingPeriods: number;
  additionalAdverseGapRate: number;
  minimumMarginBufferRate: number;
}
export interface DeepFuturesStressMetrics {
  totalQuantity: number;
  entryPrice: number;
  stressedPrice: number;
  entryNotionalUsd: number;
  stressedNotionalUsd: number;
  marginTierCeilingUsd: number;
  initialMarginUsd: number;
  maintenanceMarginUsd: number;
  requiredMarginBufferUsd: number;
  feeReserveUsd: number;
  fundingReserveUsd: number;
  stressedLossUsd: number;
  stressedEquityUsd: number;
  marginHeadroomUsd: number;
  legRisk: { legId: string; stressedLossUsd: number }[];
}
export interface DeepFuturesRehearsalResult {
  verdict: 'REJECT_REHEARSAL' | 'RESEARCH_REVIEW_ONLY';
  problems: string[];
  metrics: DeepFuturesStressMetrics | null;
  tradingAuthority: false;
}

/** A deliberately conservative isolated, linear, same-symbol admission rehearsal.
 * All planned legs consume the book once; no offset from hoped-for partial exits or funding credits.
 * The largest notional and highest applicable maintenance rate omit venue deductions on purpose.
 * NOT a venue liquidation-price calculator, margin ledger, venue adapter, or entry authorization.
 * Even a successful calculation depends on externally verified inputs and canonical risk/OMS review.
 */
export function rehearseDeepFuturesEntry(input: DeepFuturesRehearsalInput): DeepFuturesRehearsalResult {
  if (!input || !input.market || !input.tierEvidence) return { verdict: 'REJECT_REHEARSAL',
    problems: ['MISSING_REHEARSAL_EVIDENCE'], metrics: null, tradingAuthority: false };
  const { bundle, legs, market, tierEvidence, now } = input;
  const problems = validateDeepBundle(bundle);
  const finish = (metrics: DeepFuturesStressMetrics | null = null): DeepFuturesRehearsalResult => ({
    verdict: problems.length ? 'REJECT_REHEARSAL' : 'RESEARCH_REVIEW_ONLY',
    problems: [...new Set(problems)], metrics, tradingAuthority: false,
  });
  if (problems.length) return finish();
  if (bundle.currentOpenRiskUsd !== 0 || bundle.legs.some(l => !['PLANNED','ELIGIBLE_FOR_EVAL'].includes(l.state)))
    problems.push('EXISTING_OR_PENDING_EXPOSURE_REQUIRES_RECONCILIATION');
  if (market.venue !== 'BINANCE_FUTURES' || market.symbol !== bundle.symbol || market.contract !== 'LINEAR_USDT' ||
      market.marginMode !== 'ISOLATED' || tierEvidence.symbol !== bundle.symbol)
    problems.push('UNSUPPORTED_OR_MISMATCHED_MARGIN_MODEL');
  if (!positive(market.markPrice) || !fresh(market.markObservedAt, now) || !fresh(tierEvidence.observedAt, now) ||
      !fresh(market.book?.ts, now) || !bookFreshForExecution(market.book, now)) problems.push('STALE_OR_INVALID_MARK_BOOK_OR_TIER');
  if (!(positive(input.availableCollateralUsd) && positive(input.isolatedCollateralUsd) &&
    input.isolatedCollateralUsd <= input.availableCollateralUsd && Number.isFinite(input.leverage) && input.leverage >= 1 &&
    rate(input.feeRate) && rate(input.maximumFundingDebitRatePerPeriod) &&
    Number.isSafeInteger(input.fundingPeriods) && input.fundingPeriods >= 0 && input.fundingPeriods <= 365 &&
    positive(input.additionalAdverseGapRate) && input.additionalAdverseGapRate < 1 &&
    positive(input.minimumMarginBufferRate) && input.minimumMarginBufferRate < 1)) problems.push('INVALID_COLLATERAL_OR_COST_ASSUMPTION');
  const tiers = tierEvidence.tiers;
  if (!Array.isArray(tiers) || !tiers.length || tiers.length > 100 || Array.from(tiers).some((t, i) =>
    !t || !positive(t.notionalCeilingUsd) || !Number.isFinite(t.maxLeverage) || t.maxLeverage < 1 ||
    !positive(t.maintenanceMarginRate) || t.maintenanceMarginRate >= 1 ||
    (i > 0 && (t.notionalCeilingUsd <= tiers[i-1].notionalCeilingUsd || t.maxLeverage > tiers[i-1].maxLeverage ||
      t.maintenanceMarginRate < tiers[i-1].maintenanceMarginRate)))) problems.push('INVALID_MARGIN_TIERS');
  if (!Array.isArray(legs) || legs.length !== bundle.legs.length ||
      Array.from(legs).some(l => !l || !bundle.legs.some(b => b.legId === l.legId) || !positive(l.quantity) || !positive(l.stopPrice)) ||
      new Set(legs.map(l => l.legId)).size !== legs.length)
    problems.push('INVALID_REHEARSAL_LEGS');
  if (problems.length) return finish();
  const qty = legs.reduce((a, l) => a + l.quantity, 0);
  const long = bundle.side === 'LONG';
  const entry = walkBook(market.book, long ? 'buy' : 'sell', qty);
  const exit = walkBook(market.book, long ? 'sell' : 'buy', qty);
  if (!entry?.filledFully || !exit?.filledFully) {
    problems.push('INSUFFICIENT_AGGREGATE_EXECUTABLE_DEPTH'); return finish();
  }
  // Use the worst level for every leg rather than counting depth again for each order.
  const px = entry.worst;
  if (legs.some(l => long ? l.stopPrice >= Math.min(px, market.markPrice) : l.stopPrice <= Math.max(px, market.markPrice))) {
    problems.push('STOP_NOT_ADVERSE_TO_ENTRY_AND_MARK'); return finish();
  }
  const base = long ? Math.min(exit.worst, market.markPrice, ...legs.map(l => l.stopPrice))
    : Math.max(exit.worst, market.markPrice, ...legs.map(l => l.stopPrice));
  const stressed = base * (1 + (long ? -1 : 1) * input.additionalAdverseGapRate);
  const maxPx = Math.max(px, stressed, market.markPrice);
  const entryNotional = qty * px;
  const stressedNotional = qty * stressed;
  const maxNotional = qty * maxPx;
  if (![stressed, entryNotional, stressedNotional, maxNotional].every(positive)) {
    problems.push('ARITHMETIC_OUT_OF_RANGE'); return finish();
  }
  const tier = tiers.find(t => t.notionalCeilingUsd >= maxNotional);
  if (!tier) { problems.push('MARGIN_TIER_DOES_NOT_COVER_STRESS'); return finish(); }
  if (input.leverage > tier.maxLeverage) problems.push('LEVERAGE_EXCEEDS_STRESSED_TIER');
  const initialMargin = maxNotional / input.leverage;
  const maintenance = maxNotional * tier.maintenanceMarginRate;
  const buffer = maxNotional * input.minimumMarginBufferRate;
  const fees = maxNotional * 2 * input.feeRate;
  const funding = maxNotional * input.maximumFundingDebitRatePerPeriod * input.fundingPeriods;
  const perUnitLoss = Math.abs(px - stressed) + maxPx * (2 * input.feeRate + input.maximumFundingDebitRatePerPeriod * input.fundingPeriods);
  const legRisk = legs.map(l => ({ legId: l.legId, stressedLossUsd: l.quantity * perUnitLoss }));
  const loss = legRisk.reduce((a, l) => a + l.stressedLossUsd, 0);
  const equityAtStress = input.isolatedCollateralUsd - loss;
  const headroom = equityAtStress - maintenance - buffer;
  if (![initialMargin, maintenance, buffer, fees, funding, loss, equityAtStress, headroom].every(Number.isFinite)) {
    problems.push('ARITHMETIC_OUT_OF_RANGE'); return finish();
  }
  if (maxNotional > bundle.plannedNotionalUsd) problems.push('BUNDLE_NOTIONAL_CAP_EXCEEDED');
  if (loss > bundle.aggregateRiskCapUsd) problems.push('BUNDLE_STRESS_RISK_CAP_EXCEEDED');
  for (const l of legRisk) {
    const plan = legs.find(p => p.legId === l.legId)!;
    const cap = bundle.legs.find(b => b.legId === l.legId)!;
    if (plan.quantity * maxPx > cap.maxNotionalUsd) problems.push(`LEG_NOTIONAL_CAP_EXCEEDED:${l.legId}`);
    if (l.stressedLossUsd > cap.maxRiskUsd) problems.push(`LEG_STRESS_RISK_CAP_EXCEEDED:${l.legId}`);
  }
  if (input.isolatedCollateralUsd < initialMargin + fees + funding) problems.push('INSUFFICIENT_INITIAL_MARGIN_AND_COST_RESERVE');
  if (headroom <= 0) problems.push('INSUFFICIENT_STRESSED_MAINTENANCE_BUFFER');
  return finish({ totalQuantity: qty, entryPrice: px, stressedPrice: stressed,
    entryNotionalUsd: entryNotional, stressedNotionalUsd: stressedNotional, marginTierCeilingUsd: tier.notionalCeilingUsd,
    initialMarginUsd: initialMargin, maintenanceMarginUsd: maintenance, requiredMarginBufferUsd: buffer,
    feeReserveUsd: fees, fundingReserveUsd: funding, stressedLossUsd: loss, stressedEquityUsd: equityAtStress,
    marginHeadroomUsd: headroom, legRisk });
}

export interface DeepReduceOnlyRehearsalInput {
  side: DeepPositionBundle['side'];
  /** Quantities come from reconciled receipts, not requested order sizes. */
  settledEntryQuantity: string; settledExitQuantity: string; outstandingExitQuantity: string;
  requestedExitQuantity: string; lotStep: string;
  settledAverageEntryPrice: number;
  settledEntryFeesUsd: number;
  /** The independently reconciled aggregate exit quantity must match these unique settled receipts exactly. */
  settledExitFills: readonly { fillId: string; quantity: string; fillPrice: number; feeUsd: number }[];
  settledNetFundingDebitUsd: number;
  remainingFundingDebitReserveUsd: number;
  expectedExitFeeRate: number;
  ledgerReconciled: boolean; reconciledAt: number; now: number;
  /** A venue capability must be independently qualified; this does not check a real venue. */
  reduceOnlySupported: boolean;
}
export interface DeepReduceOnlyRehearsalResult {
  status: 'BLOCKED' | 'RESEARCH_REVIEW_ONLY'; reason: string;
  maxAdditionalExitQuantity: string;
  proposedExitQuantity: string;
  exitSide: 'SELL' | 'BUY' | null;
  netBreakevenPrice: number | null;
  settledGrossExitPnlUsd: number | null; settledFeesUsd: number | null;
  breakevenStatus: 'ESTIMATED' | 'NO_POSITIVE_BREAKEVEN_NEEDED' | 'NO_POSITIVE_BREAKEVEN_POSSIBLE' | 'UNAVAILABLE';
  tradingAuthority: false;
}

/** Exact quantity math reuses the shared decimal boundary, so pending exits cannot over-close a position.
 * No order is returned: the result is a research sizing ceiling, not an executable protective instruction.
 * Break-even uses confirmed gross PnL on exited quantity, already-paid costs and estimated remaining costs.
 */
export function rehearseDeepReduceOnlyExit(input: DeepReduceOnlyRehearsalInput): DeepReduceOnlyRehearsalResult {
  const blocked = (reason: string): DeepReduceOnlyRehearsalResult => ({ status: 'BLOCKED', reason,
    maxAdditionalExitQuantity: '0', proposedExitQuantity: '0', exitSide: null, netBreakevenPrice: null,
    settledGrossExitPnlUsd: null, settledFeesUsd: null, breakevenStatus: 'UNAVAILABLE', tradingAuthority: false });
  if (!input || input.ledgerReconciled !== true || input.reduceOnlySupported !== true || !fresh(input.reconciledAt, input.now))
    return blocked('RECONCILIATION_OR_VENUE_CAPABILITY_MISSING');
  if (!['LONG','SHORT'].includes(input.side) || !positive(input.settledAverageEntryPrice) ||
    !nonnegative(input.settledEntryFeesUsd) ||
    !Number.isFinite(input.settledNetFundingDebitUsd) || !nonnegative(input.remainingFundingDebitReserveUsd) ||
    !rate(input.expectedExitFeeRate)) return blocked('INVALID_SETTLED_FINANCIAL_EVIDENCE');
  let entered: bigint, exited: bigint, pending: bigint, requested: bigint, step: bigint;
  try {
    [entered, exited, pending, requested, step] = [input.settledEntryQuantity, input.settledExitQuantity,
      input.outstandingExitQuantity, input.requestedExitQuantity, input.lotStep].map(parseDecimal);
  } catch { return blocked('INVALID_QUANTITY'); }
  if (entered <= 0n || exited < 0n || pending < 0n || requested <= 0n || step <= 0n ||
    exited + pending > entered) return blocked('INCONSISTENT_SETTLED_OR_PENDING_QUANTITY');
  if (!Array.isArray(input.settledExitFills) || input.settledExitFills.length > 512) return blocked('INVALID_SETTLED_EXIT_RECEIPTS');
  const long = input.side === 'LONG';
  let receiptQty = 0n, gross = 0, fees = input.settledEntryFeesUsd;
  const ids = new Set<string>();
  for (const fill of input.settledExitFills) {
    if (!fill || typeof fill.fillId !== 'string' || !fill.fillId.trim() || ids.has(fill.fillId) ||
      !positive(fill.fillPrice) || !nonnegative(fill.feeUsd)) return blocked('INVALID_SETTLED_EXIT_RECEIPTS');
    ids.add(fill.fillId);
    let fillQty: bigint;
    try { fillQty = parseDecimal(fill.quantity); } catch { return blocked('INVALID_SETTLED_EXIT_RECEIPTS'); }
    if (fillQty <= 0n || receiptQty + fillQty > exited) return blocked('INVALID_SETTLED_EXIT_RECEIPTS');
    receiptQty += fillQty;
    gross += Number(formatDecimal(fillQty)) * (long ? 1 : -1) * (fill.fillPrice - input.settledAverageEntryPrice);
    fees += fill.feeUsd;
  }
  if (receiptQty !== exited || !Number.isFinite(gross) || !Number.isFinite(fees)) return blocked('INVALID_SETTLED_EXIT_RECEIPTS');
  const remaining = entered - exited;
  const available = remaining - pending;
  const maxAdditional = available / step * step;
  const capped = (requested < maxAdditional ? requested : maxAdditional) / step * step;
  if (capped === 0n) return blocked('NO_ADDITIONAL_REDUCE_ONLY_QUANTITY');
  const residual = Number(formatDecimal(remaining));
  const costs = fees + input.settledNetFundingDebitUsd + input.remainingFundingDebitReserveUsd;
  const net = gross - costs;
  const px = (residual * input.settledAverageEntryPrice + (long ? -net : net)) /
    (residual * (1 + (long ? -1 : 1) * input.expectedExitFeeRate));
  if (!Number.isFinite(px)) return blocked('BREAKEVEN_ARITHMETIC_OUT_OF_RANGE');
  return { status: 'RESEARCH_REVIEW_ONLY', reason: 'QUANTITY_CAPPED_BY_RECONCILED_RESIDUAL_AND_PENDING_EXITS',
    maxAdditionalExitQuantity: formatDecimal(maxAdditional), proposedExitQuantity: formatDecimal(capped),
    exitSide: long ? 'SELL' : 'BUY', netBreakevenPrice: px > 0 ? px : null,
    settledGrossExitPnlUsd: gross, settledFeesUsd: fees,
    breakevenStatus: px > 0 ? 'ESTIMATED' : long ? 'NO_POSITIVE_BREAKEVEN_NEEDED' : 'NO_POSITIVE_BREAKEVEN_POSSIBLE',
    tradingAuthority: false };
}
