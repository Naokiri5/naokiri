import { storageBlocksEntries, storageStatus } from '../ops/storage.js';
import { currentPolicy, RiskPolicy } from './policy.js';
import { normalizeEntryQty } from './quantity.js';
import { exposureNotionalLimit, markedExposure } from './exposure.js';
import { strategyQualification } from '../lab/evidence.js';
import { evaluateEvidenceIntegrity } from '../ditas/evidenceIntegrity.js';
import { accountState, openPositions, PAPER_ACCOUNT, type AccountState } from '../portfolio/ledger.js';
import { controlAuthority } from '../core/mode.js';
import { market } from '../market/store.js';
import { assessQuality, bookImpact, bookAge, bookFreshForExecution, walkBook, QUALITY_LIMITS } from '../market/quality.js';
import { entrySourceBlockers } from '../fabric/sourceRegistry.js';
import { assessCexAsset } from '../safety/safety.js';
import { correlation } from '../portfolio/correlation.js';
import { all, get } from '../db/db.js';
import { iso } from '../core/util.js';
import { getSetting } from '../core/settings.js';
import { openPositionIncidentForAccount } from '../exec/incidents.js';
import { canonicalActiveStop, unreconciledPaperOrders } from '../exec/recovery.js';
import { runtimeIntegrityStatus } from '../ops/runtimeIntegrity.js';

/** Part 17.9 risk gate contract. Deterministic, fail-closed: any exception ⇒ DENY. */
export type RiskDecisionKind = 'ALLOW' | 'DENY' | 'NEEDS_REVIEW';
export interface RiskProposal { instrumentId: string; strategyId: string; strategyVersion?: string; side: 'buy'; entryPrice: number; stopPrice: number; idempotencyKey: string; traceId: string; account?: string; /** Internal bundle ceiling: may only reduce canonical allocations. */ reduction?: { maxCost: number; maxLoss: number } }
/**
 * `notional` and `estFees` are top-of-book estimates (best ask, both legs). `limitPrice`, `maxEntryFee` and `maxCost`
 * are the conservative execution bounds: the worst entry the slippage policy permits and the most the entry may spend.
 */
export interface Sizing { qty: number; notional: number; maxNotional: number; riskBudget: number; remainingOpenRisk: number; plannedMaxLoss: number; perUnitLoss: number; conservativeStopFill: number; estEntry: number; estFees: number; limitPrice: number; maxEntryFee: number; maxCost: number }
export interface RiskDecision { decision: RiskDecisionKind; reasonCodes: string[]; evaluated: Record<string, number | string | boolean | null>; sizing: Sizing | null; policyVersion: number | null; ts: string; traceId: string }

export function evaluateRisk(p: RiskProposal, nowTs = Date.now()): RiskDecision {
  if (p.account !== undefined && p.account !== PAPER_ACCOUNT) {
    return { decision: 'DENY', reasonCodes: ['ACCOUNT_UNSUPPORTED'], evaluated: {}, sizing: null, policyVersion: null, ts: iso(nowTs), traceId: p.traceId };
  }
  try { return evaluateInner(p, nowTs); }
  catch (e: any) { return { decision: 'DENY', reasonCodes: [`RISK_ENGINE_EXCEPTION: ${String(e?.message ?? e).slice(0, 200)}`], evaluated: {}, sizing: null, policyVersion: currentPolicySafe(), ts: iso(nowTs), traceId: p.traceId }; }
}
const currentPolicySafe = () => { try { return currentPolicy()?.version ?? null; } catch { return null; } };


function evaluateInner(p: RiskProposal, nowTs: number): RiskDecision {
  const deny: string[] = []; const review: string[] = []; const ev: RiskDecision['evaluated'] = {};
  if (p.reduction !== undefined && (!p.reduction ||
      ![p.reduction.maxCost, p.reduction.maxLoss].every(x => Number.isFinite(x) && x > 0))) {
    return { decision: 'DENY', reasonCodes: ['INVALID_BUNDLE_REDUCTION'], evaluated: {}, sizing: null, policyVersion: null, ts: iso(nowTs), traceId: p.traceId };
  }
  const pv = currentPolicy();
  if (!pv) return { decision: 'DENY', reasonCodes: ['POLICY_NOT_ACCEPTED: owner must review and accept a risk policy'], evaluated: {}, sizing: null, policyVersion: null, ts: iso(nowTs), traceId: p.traceId };
  // Stored policies are re-validated on every read: an out-of-bounds row must never size an order.
  const parsed = RiskPolicy.safeParse(pv.policy);
  if (!parsed.success) return { decision: 'DENY', reasonCodes: ['POLICY_INVALID: stored risk policy fails validation'], evaluated: {}, sizing: null, policyVersion: pv.version, ts: iso(nowTs), traceId: p.traceId };
  const pol: RiskPolicy = parsed.data; const account = PAPER_ACCOUNT;
  const authority = controlAuthority(), ctl = authority.control;
  ev.mode = ctl.mode;
  if (ctl.emergency) deny.push('EMERGENCY_STOP_ACTIVE');
  if (ctl.pausedNewOrders) deny.push('NEW_ORDERS_PAUSED');
  if (authority.unavailableMode) deny.push('MODE_NOT_PAPER');
  else if (ctl.mode === 'OBSERVE') deny.push('MODE_READ_ONLY');
  else if (ctl.mode !== 'PAPER' && ctl.mode !== 'APPROVAL') deny.push('MODE_NOT_PAPER');
  if (unreconciledPaperOrders()) deny.push('UNRECONCILED_PAPER_ORDERS');
  // A nearly full volume could reject the fills, settlements and stop updates a new position would need.
  const storage = storageStatus(nowTs); ev.storage = storage.level;
  if (storageBlocksEntries(storage)) deny.push(`STORAGE_${storage.level}: database volume too full to accept new exposure safely`);
  // Owner-approved: no new exposure while the closed-trade evidence the learning loop relies on is broken (settlement
  // mismatch, linker failing, altered records). Computed here, not read from a background status, so it cannot be stale.
  const integrity = evaluateEvidenceIntegrity(nowTs);
  if (!integrity.ok) deny.push(`EVIDENCE_INTEGRITY_FAILED: ${integrity.reasons.join('; ')}`);
  // Database, audit/memory chain, ledger and protective-stop checks re-run by the background lane after takeover.
  const runtime = runtimeIntegrityStatus(nowTs);
  if (!runtime.ok) deny.push(...runtime.reasons);
  if (ctl.disabledStrategies.includes(p.strategyId)) deny.push(`STRATEGY_DISABLED:${p.strategyId}`);
  const suspended = getSetting<string[]>('suspendedStrategies', []);
  if (suspended.includes(p.strategyId)) deny.push(`STRATEGY_SUSPENDED:${p.strategyId}`);
  // Part 18 lifecycle: only strategies the owner promoted (after reviewing a backtest) may trade.
  const st = get<{ status: string; version: string }>('SELECT status,version FROM strategies WHERE id=?', p.strategyId);
  if (!st) deny.push(`STRATEGY_NOT_REGISTERED:${p.strategyId}`);
  else if (!['PAPER', 'LIVE_CANDIDATE'].includes(st.status)) deny.push(`STRATEGY_NOT_PROMOTED:${p.strategyId} is ${st.status} (promote to PAPER in Strategy Lab)`);
  else if (p.strategyVersion !== undefined && p.strategyVersion !== st.version) deny.push('STRATEGY_VERSION_MISMATCH');
  else {
    // Owner-approved: a PAPER strategy trades only while its out-of-sample evidence still qualifies (deflated Sharpe,
    // significant post-cost expectancy, current fill model). A strategy that stops qualifying stops opening positions;
    // its open positions keep their protection, which never passes through this gate.
    const q = strategyQualification(p.strategyId);
    if (q.verdict !== 'QUALIFIED') deny.push(`STRATEGY_NOT_QUALIFIED: ${q.reasons.join(', ')}`);
  }

  const inst = market.instruments.get(p.instrumentId);
  if (!inst) { deny.push('INSTRUMENT_UNKNOWN'); return out(); }
  // Unverified protection on any open position makes aggregate account risk unknowable.
  const incident = openPositionIncidentForAccount(account);
  if (incident) deny.push(`PROTECTION_INCIDENT_OPEN:${incident.id}`);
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

  const open = openPositions(account);
  // Missing stops produce no order row to quarantine. Detect them synchronously, before the
  // next monitor pass can persist an incident; retain genuine risk-reducing exit authority.
  const unprotected = open.filter(p => !canonicalActiveStop(p.id));
  if (unprotected.length) deny.push(`POSITION_PROTECTION_INVALID:${unprotected.map(p => p.id).join(',')}`);
  const acct: AccountState = accountState(account, nowTs, pol);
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
  if (acct.consecutiveLosses >= pol.maxConsecutiveLosses) {
    const last = all<{ closed_at: number }>("SELECT closed_at FROM positions WHERE account=? AND status='CLOSED' ORDER BY closed_at DESC LIMIT 1", account)[0];
    const until = (last?.closed_at ?? 0) + pol.cooldownMinutesAfterLossStreak * 60_000;
    if (nowTs < until) deny.push(`LOSS_STREAK_COOLDOWN until ${iso(until)}`); else review.push(`LOSS_STREAK_REVIEW (${acct.consecutiveLosses} consecutive losses)`);
  }
  if (open.length >= pol.maxConcurrentPositions) deny.push(`MAX_CONCURRENT_POSITIONS ${open.length}`);
  if (open.some((o) => o.instrument === p.instrumentId)) deny.push('DUPLICATE_INSTRUMENT_POSITION');
  const pending = all("SELECT id FROM orders WHERE account=? AND instrument=? AND status='PENDING_APPROVAL' AND purpose='ENTRY' AND client_order_id<>?", account, p.instrumentId, p.idempotencyKey);
  if (pending.length) deny.push('PENDING_ENTRY_ORDER_EXISTS');
  if (all("SELECT id FROM orders WHERE client_order_id=? AND status<>'PENDING_APPROVAL'", p.idempotencyKey).length) deny.push('DUPLICATE_REQUEST (idempotency key reused)');
  // Derive throttles from persisted positions; no resettable in-memory counter.
  const cooldown = pol.postExitCooldownMs ?? 0;
  const stopCooldown = pol.stopLossCooldownMs ?? 0;
  const window = pol.entryFrequencyWindowMs, cap = pol.maxEntriesPerWindow;
  if (cooldown > 0 || stopCooldown > 0) {
    const previous = get<{ closed_at: number; exit_reason: string | null }>(
      "SELECT closed_at,exit_reason FROM positions WHERE account=? AND instrument=? AND status='CLOSED' ORDER BY closed_at DESC,id DESC LIMIT 1", account, p.instrumentId);
    if (previous) {
      if (!Number.isSafeInteger(previous.closed_at) || previous.closed_at <= 0 || previous.closed_at > nowTs) deny.push('INVALID_EXIT_HISTORY');
      else {
        const isStop = previous.exit_reason === 'STOP' || previous.exit_reason === 'TRAIL_STOP';
        const until = previous.closed_at + (isStop ? Math.max(cooldown, stopCooldown) : cooldown);
        ev.assetCooldownUntilMs = until;
        if (nowTs < until) deny.push('ASSET_POST_EXIT_COOLDOWN');
      }
    }
  }
  if (window !== undefined && cap !== undefined) {
    const count = get<{ n: number }>("SELECT COUNT(*) n FROM positions WHERE account=? AND opened_at>? AND opened_at<=?", account, nowTs-window, nowTs)!.n;
    ev.recentFilledEntries = count;
    if (get("SELECT 1 FROM positions WHERE account=? AND opened_at>? LIMIT 1", account, nowTs)) deny.push('INVALID_ENTRY_HISTORY');
    if (count >= cap) deny.push('ENTRY_FREQUENCY_CAP');
  }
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
  const perUnitLoss = worstPermittedEntry - conservativeStopFill + pol.feeRate * (worstPermittedEntry + conservativeStopFill);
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
  const remainingOpenRisk = acct.equity * (pol.maxOpenRiskPct / 100) - acct.openRiskUsd;
  // NaN compares false against every limit, so a non-finite input would otherwise slip through as ALLOW.
  if (![acct.equity, acct.cash, acct.dailyPnlPct, acct.weeklyPnlPct, acct.drawdownPct, estEntry, perUnitLoss, qty, notional, maxNotional, riskBudget, remainingOpenRisk, plannedMaxLoss].every(Number.isFinite)) deny.push('NON_FINITE_INPUT (risk cannot be computed)');
  if (plannedMaxLoss > remainingOpenRisk + 1e-9) deny.push(`AGGREGATE_OPEN_RISK ${(((acct.openRiskUsd + plannedMaxLoss) / acct.equity) * 100).toFixed(2)}% > ${pol.maxOpenRiskPct}%`);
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
