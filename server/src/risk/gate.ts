import { storageBlocksEntries, storageStatus, type StorageStatus } from '../ops/storage.js';
import { currentPolicy, RiskPolicy } from './policy.js';
import { normalizeEntryQty } from './quantity.js';
import { aggregateOpenRisk, entryLossPerUnit, exposureNotionalLimit, markedExposure, positionCapacityDenials } from './exposure.js';
import { strategyQualification } from '../lab/evidence.js';
import type { QualificationReport } from '../lab/qualification.js';
import { evaluateEvidenceIntegrity, type EvidenceIntegrity } from '../ditas/evidenceIntegrity.js';
import { accountState, openPositions, PAPER_ACCOUNT, type AccountState, type PositionRow } from '../portfolio/ledger.js';
import type { StressTerms } from '../portfolio/marksContract.js';
import { market } from '../market/store.js';
import { assessQuality, bookImpact, bookAge, bookFreshForExecution, walkBook, QUALITY_LIMITS } from '../market/quality.js';
import { entrySourceBlockers } from '../fabric/sourceRegistry.js';
import { assessCexAsset } from '../safety/safety.js';
import { correlation } from '../portfolio/correlation.js';
import { iso } from '../core/util.js';
import { runtimeIntegrityStatus, type RuntimeIntegrityStatus } from '../ops/runtimeIntegrity.js';
import { entryHistoryVerdict, lossStreakVerdict, type EntryHistoryArgs, type EntryHistoryFacts } from './entryThrottleContract.js';
import { readEntryHistorySqlite } from './sqliteEntryThrottle.js';
import { strategyAdmissionVerdict, type StrategyAdmissionFacts } from './strategyAdmissionContract.js';
import { readStrategyAdmissionSqlite } from './sqliteStrategyAdmission.js';
import { controlDenials, incidentDenials, protectionDenials, strategyDisabledDenials, type AccountProtectionFacts } from './accountProtectionContract.js';
import { readAccountProtectionSqlite } from './sqliteAccountProtection.js';

/** Part 17.9 risk gate contract. Deterministic, fail-closed: any exception ⇒ DENY. */
export type RiskDecisionKind = 'ALLOW' | 'DENY' | 'NEEDS_REVIEW';
export interface RiskProposal { instrumentId: string; strategyId: string; strategyVersion?: string; side: 'buy'; entryPrice: number; stopPrice: number; idempotencyKey: string; traceId: string; account?: string; /** Internal bundle ceiling: may only reduce canonical allocations. */ reduction?: { maxCost: number; maxLoss: number } }
/**
 * `notional` and `estFees` are top-of-book estimates (best ask, both legs). `limitPrice`, `maxEntryFee` and `maxCost`
 * are the conservative execution bounds: the worst entry the slippage policy permits and the most the entry may spend.
 */
export interface Sizing { qty: number; notional: number; maxNotional: number; riskBudget: number; remainingOpenRisk: number; plannedMaxLoss: number; perUnitLoss: number; conservativeStopFill: number; estEntry: number; estFees: number; limitPrice: number; maxEntryFee: number; maxCost: number }
export interface RiskDecision { decision: RiskDecisionKind; reasonCodes: string[]; evaluated: Record<string, number | string | boolean | null>; sizing: Sizing | null; policyVersion: number | null; ts: string; traceId: string }

/**
 * Every store read the gate performs, each called at its original place in the evaluation (BrainOS G2). The incumbent
 * implementation reads SQLite on demand; the PostgreSQL rehearsal (postgresGate.ts) reads one snapshot up front and
 * replays each result, or its error, when the gate asks. Market data stays in memory and is read directly by the gate.
 * A stored policy is returned unvalidated: the gate re-validates it on every evaluation.
 */
export interface RiskReads {
  policy(): { version: number; policy: unknown } | null;
  protection(account: string): AccountProtectionFacts;
  storage(nowTs: number): StorageStatus;
  evidenceIntegrity(nowTs: number): EvidenceIntegrity;
  runtimeIntegrity(nowTs: number): RuntimeIntegrityStatus;
  strategyAdmission(strategyId: string): StrategyAdmissionFacts;
  qualification(strategyId: string): QualificationReport;
  openPositions(account: string): PositionRow[];
  accountState(account: string, nowTs: number, stress: StressTerms): AccountState;
  entryHistory(args: EntryHistoryArgs): EntryHistoryFacts;
}

const SQLITE_READS: RiskReads = {
  policy: () => currentPolicy(),
  protection: account => readAccountProtectionSqlite({ account }),
  storage: nowTs => storageStatus(nowTs),
  evidenceIntegrity: nowTs => evaluateEvidenceIntegrity(nowTs),
  runtimeIntegrity: nowTs => runtimeIntegrityStatus(nowTs),
  strategyAdmission: strategyId => readStrategyAdmissionSqlite({ strategyId }),
  qualification: strategyId => strategyQualification(strategyId),
  openPositions: account => openPositions(account),
  accountState: (account, nowTs, stress) => accountState(account, nowTs, stress),
  entryHistory: args => readEntryHistorySqlite(args),
};

export function evaluateRisk(p: RiskProposal, nowTs = Date.now()): RiskDecision {
  return evaluateRiskWith(SQLITE_READS, p, nowTs);
}

/** The canonical gate over any store's reads. Deterministic and fail-closed: any exception, read errors included, denies. */
export function evaluateRiskWith(reads: RiskReads, p: RiskProposal, nowTs: number): RiskDecision {
  if (p.account !== undefined && p.account !== PAPER_ACCOUNT) {
    return { decision: 'DENY', reasonCodes: ['ACCOUNT_UNSUPPORTED'], evaluated: {}, sizing: null, policyVersion: null, ts: iso(nowTs), traceId: p.traceId };
  }
  try { return evaluateInner(reads, p, nowTs); }
  catch (e: any) { return { decision: 'DENY', reasonCodes: [`RISK_ENGINE_EXCEPTION: ${String(e?.message ?? e).slice(0, 200)}`], evaluated: {}, sizing: null, policyVersion: policyVersionSafe(reads), ts: iso(nowTs), traceId: p.traceId }; }
}
const policyVersionSafe = (reads: RiskReads) => { try { return reads.policy()?.version ?? null; } catch { return null; } };


function evaluateInner(reads: RiskReads, p: RiskProposal, nowTs: number): RiskDecision {
  const deny: string[] = []; const review: string[] = []; const ev: RiskDecision['evaluated'] = {};
  if (p.reduction !== undefined && (!p.reduction ||
      ![p.reduction.maxCost, p.reduction.maxLoss].every(x => Number.isFinite(x) && x > 0))) {
    return { decision: 'DENY', reasonCodes: ['INVALID_BUNDLE_REDUCTION'], evaluated: {}, sizing: null, policyVersion: null, ts: iso(nowTs), traceId: p.traceId };
  }
  const pv = reads.policy();
  if (!pv) return { decision: 'DENY', reasonCodes: ['POLICY_NOT_ACCEPTED: owner must review and accept a risk policy'], evaluated: {}, sizing: null, policyVersion: null, ts: iso(nowTs), traceId: p.traceId };
  // Stored policies are re-validated on every read: an out-of-bounds row must never size an order.
  const parsed = RiskPolicy.safeParse(pv.policy);
  if (!parsed.success) return { decision: 'DENY', reasonCodes: ['POLICY_INVALID: stored risk policy fails validation'], evaluated: {}, sizing: null, policyVersion: pv.version, ts: iso(nowTs), traceId: p.traceId };
  const pol: RiskPolicy = parsed.data; const account = PAPER_ACCOUNT;
  // Owner control, reconciliation, incident and stop facts are shared with the PostgreSQL rehearsal
  // (accountProtectionContract.ts); the denials stay at their original places, so the reason order is unchanged.
  const protection = reads.protection(account);
  ev.mode = protection.authority.control.mode;
  deny.push(...controlDenials(protection));
  // A nearly full volume could reject the fills, settlements and stop updates a new position would need.
  const storage = reads.storage(nowTs); ev.storage = storage.level;
  if (storageBlocksEntries(storage)) deny.push(`STORAGE_${storage.level}: database volume too full to accept new exposure safely`);
  // Owner-approved: no new exposure while the closed-trade evidence the learning loop relies on is broken (settlement
  // mismatch, linker failing, altered records). Computed here, not read from a background status, so it cannot be stale.
  const integrity = reads.evidenceIntegrity(nowTs);
  if (!integrity.ok) deny.push(`EVIDENCE_INTEGRITY_FAILED: ${integrity.reasons.join('; ')}`);
  // Database, audit/memory chain, ledger and protective-stop checks re-run by the background lane after takeover.
  const runtime = reads.runtimeIntegrity(nowTs);
  if (!runtime.ok) deny.push(...runtime.reasons);
  deny.push(...strategyDisabledDenials(protection, p.strategyId));
  // Suspension and lifecycle rules are shared with the PostgreSQL rehearsal (strategyAdmissionContract.ts).
  // Both reads run unconditionally, as before; a corrupt suspension setting throws and denies the gate closed.
  const admission = strategyAdmissionVerdict(reads.strategyAdmission(p.strategyId), p.strategyId, p.strategyVersion);
  deny.push(...admission.deny);
  if (admission.qualify) {
    // Owner-approved: a PAPER strategy trades only while its out-of-sample evidence still qualifies (deflated Sharpe,
    // significant post-cost expectancy, current fill model). A strategy that stops qualifying stops opening positions;
    // its open positions keep their protection, which never passes through this gate.
    const q = reads.qualification(p.strategyId);
    if (q.verdict !== 'QUALIFIED') deny.push(`STRATEGY_NOT_QUALIFIED: ${q.reasons.join(', ')}`);
  }

  const inst = market.instruments.get(p.instrumentId);
  if (!inst) { deny.push('INSTRUMENT_UNKNOWN'); return out(); }
  deny.push(...incidentDenials(protection));
  if (!pol.approvedMarkets.includes(inst.market as any)) deny.push(`MARKET_NOT_APPROVED:${inst.market}`);
  const safety = assessCexAsset(p.instrumentId); ev.safety = safety.status;
  if (!safety.eligibleForAutomation) deny.push(`ASSET_INELIGIBLE:${safety.status}`);
  const q = assessQuality(p.instrumentId, '1h', nowTs); ev.dataQuality = q.status;
  if (q.status === 'FAIL') deny.push(`DATA_QUALITY_FAIL:${q.issues.join('|')}`);
  // SYNAPSE source registry: an unresolved sequence gap on the venue's stream means its data is not verifiably complete.
  const sourceGaps = entrySourceBlockers(inst.venue, [inst.id, inst.symbol]); ev.sourceGaps = sourceGaps.length;
  deny.push(...sourceGaps);
  const px = market.price(p.instrumentId);
  if (!px) { deny.push('NO_PRICE'); return out(); }
  const dev = (Math.abs(px.price - p.entryPrice) / p.entryPrice) * 100; ev.priceDeviationPct = round(dev, 4);
  if (!(p.entryPrice > 0) || !Number.isFinite(dev)) deny.push('ENTRY_PRICE_INVALID');
  else if (dev > pol.maxPriceDeviationPct) deny.push(`PRICE_DEVIATION ${dev.toFixed(3)}% > ${pol.maxPriceDeviationPct}%`);
  if (!(p.stopPrice > 0 && p.stopPrice < px.price)) deny.push('STOP_DIRECTION_INVALID (long stop must be below price)');

  const open = reads.openPositions(account);
  deny.push(...protectionDenials(protection));
  const acct: AccountState = reads.accountState(account, nowTs, pol);
  Object.assign(ev, { equity: round(acct.equity, 2), dailyPnlPct: round(acct.dailyPnlPct, 3), weeklyPnlPct: round(acct.weeklyPnlPct, 3), drawdownPct: round(acct.drawdownPct, 3), openRiskPct: round(acct.openRiskPct, 3), openCount: acct.openCount, consecutiveLosses: acct.consecutiveLosses });
  if (acct.marksMissing.length) {
    const instruments = acct.marksMissing.join(',');
    deny.push(`POSITION_MARKS_MISSING:${instruments}`);
    if (pol.adaptiveDrawdownSizing) deny.push(`ADAPTIVE_SIZING_MARKS_STALE:${instruments}`);
  }
  if (acct.stopsCrossed.length) deny.push(`POSITION_STOP_CROSSED:${acct.stopsCrossed.join(',')}`);
  const exposureEnabled = pol.maxAggregateNotionalPct !== undefined || pol.maxCorrelatedNotionalPct !== undefined;
  const openExposure = new Map<string, number>();
  if (exposureEnabled) {
    const invalid: string[] = [];
    for (const position of open) {
      const value = markedExposure(position, nowTs);
      if (value === null) invalid.push(position.instrument);
      else openExposure.set(position.id, value);
    }
    if (invalid.length) {
      const instruments = [...new Set(invalid)].join(',');
      deny.push(`EXPOSURE_MARKS_INVALID:${instruments}`);
      if (pol.adaptiveDrawdownSizing && !acct.marksMissing.length) deny.push(`ADAPTIVE_SIZING_MARKS_STALE:${instruments}`);
      return out();
    }
  }
  // Cost-basis estimates on incomplete valuations cannot produce new entry sizing.
  if (acct.marksMissing.length || acct.stopsCrossed.length) return out();
  if (acct.equity <= 0) deny.push('NO_EQUITY (fund the paper bot allocation)');
  if (-acct.dailyPnlPct >= pol.dailyLossPct) deny.push(`DAILY_LOSS_BREAKER ${acct.dailyPnlPct.toFixed(2)}%`);
  if (-acct.weeklyPnlPct >= pol.weeklyLossPct) deny.push(`WEEKLY_LOSS_BREAKER ${acct.weeklyPnlPct.toFixed(2)}%`);
  if (acct.drawdownPct >= pol.drawdownHaltPct) deny.push(`DRAWDOWN_CAPITAL_PRESERVATION ${acct.drawdownPct.toFixed(2)}%`);
  else if (acct.drawdownPct >= pol.drawdownWarnPct) review.push(`DRAWDOWN_WARNING ${acct.drawdownPct.toFixed(2)}%`);
  // Derive throttles from persisted orders and positions; no resettable in-memory counter.
  // The rules are shared with the PostgreSQL rehearsal (entryThrottleContract.ts).
  const history = reads.entryHistory({ account, instrumentId: p.instrumentId, idempotencyKey: p.idempotencyKey,
    nowTs, windowMs: pol.entryFrequencyWindowMs ?? 0 });
  const streak = lossStreakVerdict(history, acct.consecutiveLosses, pol, nowTs);
  deny.push(...streak.deny); review.push(...streak.review);
  deny.push(...positionCapacityDenials(open, p.instrumentId, pol.maxConcurrentPositions));
  const throttles = entryHistoryVerdict(history, pol, nowTs);
  deny.push(...throttles.deny);
  Object.assign(ev, throttles.evaluated);
  // correlation / concentration (conservative when unknown)
  let correlated = 0, correlatedNotional = 0, totalNotional = 0;
  for (const o of open) {
    const c = correlation(o.instrument, p.instrumentId, 100, pol.maxCorrelatedNotionalPct !== undefined ? nowTs : undefined);
    const value = openExposure.get(o.id) ?? 0;
    totalNotional += value;
    if (c == null || (exposureEnabled && (!Number.isFinite(c) || Math.abs(c) > 1)) || c >= pol.correlationThreshold) {
      correlated++;
      correlatedNotional += value;
    }
  }
  ev.correlatedOpenPositions = correlated;
  if (correlated >= pol.maxCorrelatedPositions) deny.push(`CORRELATION_LIMIT ${correlated} correlated open positions`);

  // Sizing (Part 17.3) — conservative execution assumptions
  const d = market.deep.get(p.instrumentId);
  // Entries buy at the ask. Without a positive ask there is no executable price to bound the order with.
  if (!(px.ask > 0)) { deny.push('NO_ASK_QUOTE'); return out(); }
  const estEntry = px.ask;
  const conservativeStopFill = p.stopPrice * (1 - pol.stopFillBufferPct / 100);
  // Size from the worst entry permitted by the slippage policy; actual fills are rechecked by the OMS.
  // The notional cap uses it too: the OMS enforces the cap at the executed price, which may be worse than the top ask.
  const worstPermittedEntry = estEntry * (1 + pol.maxSlippageBps / 10_000);
  const perUnitLoss = entryLossPerUnit(worstPermittedEntry, conservativeStopFill, pol.feeRate);
  // Reduce only; reuse persisted deposit-invariant high-water marks and loss streaks.
  let allocationMultiplier = 1;
  if (pol.adaptiveDrawdownSizing === true) {
    if (!Number.isFinite(acct.drawdownPct) || acct.drawdownPct < 0 || !Number.isSafeInteger(acct.consecutiveLosses) || acct.consecutiveLosses < 0) {
      deny.push('INVALID_DRAWDOWN_EVIDENCE'); return out();
    }
    if (acct.drawdownPct >= 8 || acct.consecutiveLosses >= 7) allocationMultiplier = 0;
    else if (acct.drawdownPct >= 5 || acct.consecutiveLosses >= 5) allocationMultiplier = 0.35;
    else if (acct.drawdownPct >= 2.5 || acct.consecutiveLosses >= 3) allocationMultiplier = 0.65;
    ev.adaptiveAllocationMultiplier = allocationMultiplier;
    if (allocationMultiplier === 0) deny.push('ADAPTIVE_DRAWDOWN_HALT');
  }
  // Loss breakers also constrain *prospective* exposure. Existing stop stress is deducted
  // from each period's remaining capacity, not counted again as a historical loss.
  // Profitable periods do not increase the original allocation; this intentionally conservative
  // model can deny an entry even when stressed liquidation would still leave a period profit.
  const stress = acct.openStressLossUsd ?? NaN;
  const headroom = (reference: number, limit: number, lossPct: number) =>
    reference * (limit - Math.max(0, lossPct)) / 100;
  const daily = headroom(acct.startOfDayEquity, pol.dailyLossPct, -acct.dailyPnlPct);
  const weekly = headroom(acct.startOfWeekEquity, pol.weeklyLossPct, -acct.weeklyPnlPct);
  const drawdown = headroom(acct.highWaterMark, pol.drawdownHaltPct, acct.drawdownPct);
  if (![stress, daily, weekly, drawdown].every(Number.isFinite) || stress < 0) {
    deny.push('INVALID_LOSS_BUDGET_EVIDENCE'); return out();
  }
  const remainingLossBudget = Math.max(0, Math.min(daily, weekly, drawdown) - stress);
  const unitRisk = acct.equity * (pol.riskPerTradePct / 100) * allocationMultiplier;
  Object.assign(ev, { dailyLossHeadroomUsd: daily, weeklyLossHeadroomUsd: weekly,
    drawdownLossHeadroomUsd: drawdown, openStressLossUsd: stress,
    remainingLossBudgetUsd: remainingLossBudget,
    livesRemaining: unitRisk > 0 ? Math.floor(remainingLossBudget / unitRisk) : 0 });
  if (remainingLossBudget <= 0) { deny.push('LOSS_BUDGET_EXHAUSTED'); return out(); }
  const riskBudget = Math.min(unitRisk, remainingLossBudget, p.reduction?.maxLoss ?? Infinity);
  let qty = perUnitLoss > 0 ? riskBudget / perUnitLoss : 0;
  // The only financial authority is the canonical gate, re-evaluated inside the OMS
  // transaction. Treat the two optional reserves as disjoint logical cash portions.
  // Do not invent settlement balances, allocate against stale proposals, or release cash
  // on an exit request. The ledger credits cash only after the existing exit settles.
  const unallocatedPct = pol.minUnallocatedReservePct ?? 0;
  const settlementPct = pol.minSettlementReservePct ?? 0;
  let maxNotional = Math.min(acct.equity * (pol.maxPositionNotionalPct / 100), acct.cash * 0.98) * allocationMultiplier;
  if (unallocatedPct + settlementPct > 0) {
    const floor = acct.equity * ((unallocatedPct + settlementPct) / 100);
    const cashHeadroom = acct.cash - floor;
    const reserveNotional = Math.max(0, cashHeadroom / (1 + pol.feeRate));
    if (![floor, cashHeadroom, reserveNotional].every(Number.isFinite)
        || !Number.isFinite(pol.feeRate) || pol.feeRate < 0) {
      deny.push('INVALID_CASH_RESERVE_EVIDENCE');
      return out();
    }
    ev.cashReserveFloorUsd = floor;
    ev.cashReserveHeadroomUsd = Math.max(0, cashHeadroom);
    if (cashHeadroom <= 0) deny.push('CASH_RESERVE_FLOOR_REACHED');
    maxNotional = Math.min(maxNotional, reserveNotional);
    // Use the worst allowed entry to avoid allocating beyond the reserve on a depth walk.
    qty = Math.min(qty, reserveNotional / worstPermittedEntry);
  }
  // Additional exposure limits cap total/correlated marked holdings plus the worst new entry.
  // No additional funding account exists; OMS repeats this gate under its existing write transaction.
  if (p.reduction) {
    const costLimit = p.reduction.maxCost / (1 + pol.feeRate);
    maxNotional = Math.min(maxNotional, costLimit);
    qty = Math.min(qty, costLimit / worstPermittedEntry);
    ev.bundleCostCeiling = p.reduction.maxCost;
    ev.bundleLossCeiling = p.reduction.maxLoss;
  }
  const exposureLimits = [
    { pct: pol.maxAggregateNotionalPct, existing: totalNotional, code: 'AGGREGATE_NOTIONAL_CAPACITY', key: 'aggregate' },
    { pct: pol.maxCorrelatedNotionalPct, existing: correlatedNotional, code: 'CORRELATED_NOTIONAL_CAPACITY', key: 'correlated' },
  ].filter((x): x is typeof x & { pct: number } => x.pct !== undefined);
  let potentialFlatNotional = maxNotional;
  const beforeExposureQty = qty;
  const bindingLimits: { code: string; existing: number; maxNotional: number }[] = [];
  if (exposureLimits.length) {
    if (![acct.equity,px.price,worstPermittedEntry,totalNotional,correlatedNotional].every(Number.isFinite) ||
        px.price <= 0 || worstPermittedEntry <= 0) {
      deny.push('INVALID_EXPOSURE_EVIDENCE'); return out();
    }
    ev.openNotionalUsd = totalNotional;
    ev.correlatedNotionalUsd = correlatedNotional;
    // All resulting orders are no larger than this prospective quantity. A fully walked bid supplies a conservative
    // per-unit valuation floor for them. If the depth cannot prove a floor, give it no credit in the cap calculation.
    const prospectiveQty = Math.min(qty, maxNotional / worstPermittedEntry);
    const book = d?.book;
    const liquidation = bookFreshForExecution(book, nowTs) ? walkBook(book, 'sell', prospectiveQty) : null;
    const liquidationFloor = liquidation?.filledFully ? liquidation.worst : 0;
    for (const limit of exposureLimits) {
      const budget = exposureNotionalLimit(limit.pct, acct.equity, limit.existing, worstPermittedEntry, px.price, pol.feeRate, liquidationFloor);
      const flat = exposureNotionalLimit(limit.pct, acct.equity, 0, worstPermittedEntry, px.price, pol.feeRate, liquidationFloor);
      ev[`${limit.key}NotionalLimitUsd`] = budget.limit;
      ev[`${limit.key}NotionalHeadroomUsd`] = budget.headroom;
      potentialFlatNotional = Math.min(potentialFlatNotional, flat.maxNotional);
      maxNotional = Math.min(maxNotional, budget.maxNotional);
      bindingLimits.push({ code: limit.code, existing: limit.existing, maxNotional: budget.maxNotional });
    }
  }
  // Cap at the worst permitted entry so any fill within the slippage policy also fits the cap the OMS enforces.
  if (qty * worstPermittedEntry > maxNotional) qty = maxNotional / worstPermittedEntry;
  // Exact lot-step floor plus venue limits after rounding; never rounded up to meet a minimum.
  const normalized = normalizeEntryQty(qty, inst, estEntry);
  if (!normalized.ok) {
    deny.push(normalized.reason);
    // Only a genuinely capacity-squeezed quantity can be retried on settlement. An intrinsically
    // too-small allocation (even while flat), invalid instrument rules or stale data is terminal.
    if (bindingLimits.length && normalized.reason.startsWith('SIZE_BELOW_VENUE_MINIMUM') &&
        normalizeEntryQty(Math.min(beforeExposureQty, potentialFlatNotional / worstPermittedEntry), inst, estEntry).ok) {
      for (const limit of bindingLimits) {
        if (limit.existing > 0 && !normalizeEntryQty(Math.min(beforeExposureQty, limit.maxNotional / worstPermittedEntry), inst, estEntry).ok)
          deny.push(limit.code);
      }
    }
  }
  qty = normalized.qty;
  const notional = qty * estEntry;
  const plannedMaxLoss = qty * perUnitLoss;
  // Conservative cost: every unit at the worst permitted entry plus the entry fee. The notional cap already keeps this
  // under cash for a valid policy; the check is the backstop the authorization's maxCost is bound to.
  const maxEntryFee = qty * worstPermittedEntry * pol.feeRate;
  const maxCost = qty * worstPermittedEntry + maxEntryFee;
  if (!(maxCost <= acct.cash)) deny.push(`INSUFFICIENT_BUYING_POWER: worst-case cost ${maxCost.toFixed(2)} > cash ${acct.cash.toFixed(2)}`);
  const { remaining: remainingOpenRisk, denial: aggregateDenial } =
    aggregateOpenRisk(acct.equity, acct.openRiskUsd, plannedMaxLoss, pol.maxOpenRiskPct);
  // NaN compares false against every limit, so a non-finite input would otherwise slip through as ALLOW.
  if (![acct.equity, acct.cash, acct.dailyPnlPct, acct.weeklyPnlPct, acct.drawdownPct, estEntry, perUnitLoss, qty, notional, maxNotional, riskBudget, remainingOpenRisk, plannedMaxLoss].every(Number.isFinite)) deny.push('NON_FINITE_INPUT (risk cannot be computed)');
  if (aggregateDenial !== null) deny.push(aggregateDenial);
  const imp = bookImpact(d?.book ?? null, 'buy', Math.max(notional, 1));
  const age = bookAge(d?.book, nowTs); ev.bookAgeMs = age;
  if (!imp || age == null) deny.push('NO_ORDER_BOOK (cannot estimate slippage)');
  else if (age > QUALITY_LIMITS.maxExecBookAgeMs) deny.push(`ORDER_BOOK_STALE ${Math.round(age / 1000)}s > ${Math.round(QUALITY_LIMITS.maxExecBookAgeMs / 1000)}s (slippage cannot be trusted)`);
  else {
    ev.spreadBps = round(imp.spreadBps, 2); ev.impactBps = Number.isFinite(imp.impactBps) ? round(imp.impactBps, 2) : null;
    if (imp.spreadBps > pol.maxSpreadBps) deny.push(`SPREAD ${imp.spreadBps.toFixed(1)}bps > ${pol.maxSpreadBps}`);
    if (!imp.filledFully || imp.impactBps > pol.maxSlippageBps) deny.push(`SLIPPAGE ${imp.impactBps.toFixed(1)}bps > ${pol.maxSlippageBps}`);
    const costR = ((2 * pol.feeRate + (imp.spreadBps + 2 * (Number.isFinite(imp.impactBps) ? imp.impactBps : 1e4)) / 1e4) * estEntry) / (estEntry - p.stopPrice);
    ev.costR = round(costR, 4);
    if (costR > pol.maxCostR) deny.push(`COST_R ${costR.toFixed(3)} > ${pol.maxCostR}`);
  }
  const sizing: Sizing = { qty, notional: round(notional, 2), maxNotional, riskBudget, remainingOpenRisk, plannedMaxLoss: round(plannedMaxLoss, 2), perUnitLoss, conservativeStopFill, estEntry, estFees: round(pol.feeRate * notional * 2, 4), limitPrice: worstPermittedEntry, maxEntryFee, maxCost };
  return out(sizing);

  function out(sz: Sizing | null = null): RiskDecision {
    const decision: RiskDecisionKind = deny.length ? 'DENY' : review.length ? 'NEEDS_REVIEW' : 'ALLOW';
    return { decision, reasonCodes: [...deny, ...review], evaluated: ev, sizing: sz, policyVersion: pv!.version, ts: iso(nowTs), traceId: p.traceId };
  }
}
const round = (x: number, dp: number) => Math.round(x * 10 ** dp) / 10 ** dp;
