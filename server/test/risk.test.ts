import { describe, it, expect, beforeEach } from 'vitest';
import { freshDb, seedInstrument } from './helpers.js';
import { market } from '../src/market/store.js';
import { evaluateRisk } from '../src/risk/gate.js';
import { acceptPolicy, currentPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, PAPER_ACCOUNT, accountState, checkpointPortfolioMarks } from '../src/portfolio/ledger.js';
import { setSetting } from '../src/core/settings.js';
import { run } from '../src/db/db.js';
import { isCapacityOnlyDenial } from '../src/market/scanLedger.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import { PAPER_STOP_TYPE, VENUE } from '../src/exec/paperOrders.js';
import { FeatureEngine } from '../src/features/indicators.js';

const prop = (id: string, last: number, extra: any = {}) => ({ instrumentId: id, strategyId: 'trend_pullback', side: 'buy' as const, entryPrice: last, stopPrice: last * 0.97, idempotencyKey: `k${Math.random()}`, traceId: 't', ...extra });
describe('Risk gate (Part 17)', () => {
  let id = ''; let last = 0;
  beforeEach(() => {
    freshDb(); market.reset(); seedInstrument('BTCUSDT'); ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
  });
  it('denies when no policy is accepted', () => { expect(evaluateRisk(prop(id, last)).reasonCodes[0]).toMatch(/POLICY_NOT_ACCEPTED/); });
  it('denies in read-only mode and when unfunded', () => {
    acceptPolicy('owner', DEFAULT_POLICY);
    const r = evaluateRisk(prop(id, last)); expect(r.decision).toBe('DENY'); expect(r.reasonCodes).toContain('MODE_READ_ONLY');
    expect(r.reasonCodes.join()).toMatch(/NO_EQUITY/);
  });
  it('allows a valid paper trade and sizes conservatively', () => {
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const r = evaluateRisk(prop(id, last));
    expect(r.decision).toBe('ALLOW');
    const s = r.sizing!;
    expect(s.riskBudget).toBeCloseTo(50, 5);              // 0.5% of 10k
    expect(s.plannedMaxLoss).toBeLessThanOrEqual(50.0001); // never exceeds budget
    expect(s.conservativeStopFill).toBeLessThan(last * 0.97); // stop assumed to fill worse than trigger
    expect(s.notional).toBeLessThanOrEqual(2500.01);        // 25% max notional
    expect(r.policyVersion).toBe(1); expect(r.traceId).toBe('t');
  });
  it('preserves legacy sizing and clamps an explicitly accepted combined reserve including fees', () => {
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const legacy = evaluateRisk(prop(id, last));
    expect(legacy.decision).toBe('ALLOW');
    expect(legacy.evaluated.cashReserveFloorUsd).toBeUndefined();
    acceptPolicy('owner', { ...DEFAULT_POLICY, minUnallocatedReservePct: 94, minSettlementReservePct: 5 });
    const capped = evaluateRisk(prop(id, last));
    expect(capped.decision).toBe('ALLOW');
    expect(capped.evaluated).toMatchObject({ cashReserveFloorUsd: 9900, cashReserveHeadroomUsd: 100 });
    expect(capped.sizing!.maxNotional * (1 + DEFAULT_POLICY.feeRate)).toBeLessThanOrEqual(100 + 1e-8);
    expect(capped.sizing!.qty).toBeLessThan(legacy.sizing!.qty);
  });
  it('denies at the reserve floor and rejects invalid or unauthorized reserve policy changes', () => {
    acceptPolicy('owner', { ...DEFAULT_POLICY, minUnallocatedReservePct: 95, minSettlementReservePct: 5 });
    updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const denied = evaluateRisk(prop(id, last));
    expect(denied.decision).toBe('DENY');
    expect(denied.reasonCodes).toContain('CASH_RESERVE_FLOOR_REACHED');
    for (const invalid of [
      { minUnallocatedReservePct: 96, minSettlementReservePct: 5 },
      { minUnallocatedReservePct: -1 },
      { minSettlementReservePct: Infinity },
      { minSettlementReservePct: NaN },
    ]) expect(() => acceptPolicy('owner', { ...DEFAULT_POLICY, ...invalid })).toThrow();
    expect(() => acceptPolicy('bot', { ...DEFAULT_POLICY, minUnallocatedReservePct: 50, minSettlementReservePct: 5 })).toThrow(/owner/);
  });
  function heldExposure(value: number, entryFraction = 1, stopFraction = 0.999) {
    const instrument = 'crypto:binance:BTCUSDT';
    const mark = market.price(instrument)!.price;
    const qty = value / mark;
    const deep = market.deep.get(instrument)!;
    deep.engines['1h'] = new FeatureEngine(); // Correlation stays unknown while executable bids remain available.
    deep.book = { bids: [[mark, qty * 2]], asks: [[mark * 1.0001, qty * 2]], ts: market.tickers.get(instrument)!.receivedAt };
    // Seed an existing marked holding with small open stop risk and matching cash usage.
    ledger(PAPER_ACCOUNT, 'BUY', -value * entryFraction, 'held-fixture');
    run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,realized_pnl,fees,planned_risk)
      VALUES ('held-exposure',? ,?,'crypto','LONG','trend_pullback',?,?,?,?,'[]','OPEN',?,0,0,1)`, PAPER_ACCOUNT, instrument, qty, mark * entryFraction, mark * stopFraction, mark * stopFraction, Date.now()-1000);
    run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,stop_price,status,purpose,position_id,created_at,updated_at)
      VALUES ('held-stop','stop-held-exposure',?,?,?,'SELL',?,?,?,'ACTIVE','PROTECTIVE_STOP','held-exposure',?,?)`,
      PAPER_ACCOUNT, VENUE, instrument, PAPER_STOP_TYPE, qty, mark * stopFraction, Date.now(), Date.now());
    return instrument;
  }

  it('caps total and conservatively unknown correlated exposure against the worst entry and fees', () => {
    const { maxAggregateNotionalPct: _aggregate, maxCorrelatedNotionalPct: _correlated, ...legacy } = DEFAULT_POLICY;
    expect([_aggregate,_correlated]).toEqual([80,40]);
    acceptPolicy('owner', legacy);
    updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    heldExposure(3000);
    const uncapped = evaluateRisk(prop(id,last));
    expect(uncapped.decision).toBe('ALLOW');
    expect(uncapped.evaluated.aggregateNotionalHeadroomUsd).toBeUndefined();
    acceptPolicy('owner', { ...legacy, maxAggregateNotionalPct: 35, maxCorrelatedNotionalPct: 31 });
    const capped = evaluateRisk(prop(id,last));
    expect(capped.decision).toBe('ALLOW');
    expect(capped.evaluated).toMatchObject({ openNotionalUsd: 3000, correlatedNotionalUsd: 3000, aggregateNotionalHeadroomUsd: 500, correlatedNotionalHeadroomUsd: 100 });
    expect(capped.sizing!.maxCost).toBeLessThanOrEqual(100 + 1e-8);
    expect(capped.sizing!.qty).toBeLessThan(uncapped.sizing!.qty);
  });

  it('classifies only an existing exposure constraint that consumes tradable headroom as capacity', () => {
    acceptPolicy('owner', { ...DEFAULT_POLICY, maxAggregateNotionalPct: 80, maxCorrelatedNotionalPct: 40 });
    updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const held = heldExposure(4000);
    const exhausted = evaluateRisk(prop(id,last));
    expect(exhausted.reasonCodes).toContain('CORRELATED_NOTIONAL_CAPACITY');
    expect(isCapacityOnlyDenial(exhausted)).toBe(true);
    // A stale mark is a data defect, not capacity. No signal may be replayed because of it.
    market.tickers.get(held)!.providerTs = Date.now()-120_000;
    const stale = evaluateRisk(prop(id,last));
    expect(stale.reasonCodes).toContain(`EXPOSURE_MARKS_INVALID:${held}`);
    expect(stale.decision).toBe('DENY'); expect(isCapacityOnlyDenial(stale)).toBe(false);
  });

  it('does not treat an intrinsically below-minimum allocation as retryable capacity', () => {
    acceptPolicy('owner', { ...DEFAULT_POLICY, maxAggregateNotionalPct: 1, maxCorrelatedNotionalPct: 1 });
    updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 100);
    const denied = evaluateRisk(prop(id,last));
    expect(denied.decision).toBe('DENY');
    expect(denied.reasonCodes.some(c=>c.startsWith('SIZE_BELOW_VENUE_MINIMUM'))).toBe(true);
    expect(isCapacityOnlyDenial(denied)).toBe(false);
  });

  it('rejects invalid account exposure policy and untrusted actors', () => {
    for (const invalid of [{maxAggregateNotionalPct: 0},{maxAggregateNotionalPct: Infinity},{maxCorrelatedNotionalPct:101},{maxCorrelatedNotionalPct:NaN}])
      expect(()=>acceptPolicy('owner',{...DEFAULT_POLICY,...invalid})).toThrow();
    expect(()=>acceptPolicy('bot',{...DEFAULT_POLICY,maxAggregateNotionalPct:50})).toThrow(/owner/);
  });

  it('enforces daily loss breaker, stop direction, duplicates, pause and emergency', () => {
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const day = new Date().toISOString().slice(0, 10);
    const week = (() => { const d = new Date(); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); })();
    setSetting(`marks2:${PAPER_ACCOUNT}`, { day, sodPerf: 500, week, sowPerf: 0, hwmPerf: 500 }); // was +$500 at day start → now −4.8%
    expect(evaluateRisk(prop(id, last)).reasonCodes.join()).toMatch(/DAILY_LOSS_BREAKER/);
    setSetting(`marks2:${PAPER_ACCOUNT}`, { day, sodPerf: 0, week, sowPerf: 0, hwmPerf: 0 });
    expect(evaluateRisk(prop(id, last, { stopPrice: last * 1.01 })).reasonCodes.join()).toMatch(/STOP_DIRECTION_INVALID/);
    expect(evaluateRisk(prop(id, last, { entryPrice: last * 1.05 })).reasonCodes.join()).toMatch(/PRICE_DEVIATION/);
    updateControl('owner', { pausedNewOrders: true }); expect(evaluateRisk(prop(id, last)).reasonCodes).toContain('NEW_ORDERS_PAUSED');
    updateControl('owner', { pausedNewOrders: false, emergency: true }); expect(evaluateRisk(prop(id, last)).reasonCodes).toContain('EMERGENCY_STOP_ACTIVE');
  });
  it('excludes funding from PnL and retains a breached breaker across a large top-up', () => {
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' });
    const lease = acquireOrRenewLease('engine', 'risk-fixture', 60_000)!;
    checkpointPortfolioMarks(lease); // establishes the baseline while unfunded
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const a = accountState(); expect(a.startOfDayEquity).toBe(10_000); expect(a.dailyPnlPct).toBe(0); expect(a.drawdownPct).toBe(0);
    ledger(PAPER_ACCOUNT, 'FEE', -300); // simulate a $300 loss
    expect(accountState().dailyPnlPct).toBeCloseTo(-3, 6);
    expect(evaluateRisk(prop(id, last)).reasonCodes.join()).toMatch(/DAILY_LOSS_BREAKER/);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 100_000); // topping up cannot dilute the historical loss
    expect(accountState().dailyPnlPct).toBeCloseTo(-3, 6);
    expect(evaluateRisk(prop(id, last)).reasonCodes.join()).toMatch(/DAILY_LOSS_BREAKER/);
    checkpointPortfolioMarks(lease);
    expect(accountState().startOfDayEquity).toBe(10_000);
    ledger(PAPER_ACCOUNT, 'WITHDRAW', -50_000);
    expect(accountState().dailyPnlPct).toBeCloseTo(-3, 6);
  });
  it('clamps prospective trade loss to the remaining daily capacity', () => {
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'risk-headroom', 60_000)!;
    checkpointPortfolioMarks(lease);
    ledger(PAPER_ACCOUNT, 'FEE', -190);
    const r = evaluateRisk(prop(id, last));
    expect(r.decision).toBe('ALLOW');
    expect(r.evaluated.remainingLossBudgetUsd).toBeCloseTo(10);
    expect(r.sizing!.riskBudget).toBeCloseTo(10);
    expect(r.sizing!.qty * r.sizing!.perUnitLoss).toBeLessThanOrEqual(10 + 1e-8);
    ledger(PAPER_ACCOUNT, 'FEE', -10);
    const denied = evaluateRisk(prop(id, last));
    expect(denied.decision).toBe('DENY');
    expect(denied.reasonCodes).toContain('LOSS_BUDGET_EXHAUSTED');
    expect(denied.sizing).toBeNull();
  });
  it('clamps prospective loss at the weekly and lifetime drawdown boundaries independently', () => {
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
    const monday = new Date(now); monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const week = monday.toISOString().slice(0, 10);
    ledger(PAPER_ACCOUNT, 'FEE', -390);
    setSetting('marks2:' + PAPER_ACCOUNT, { day, week, sodPerf: -390, sowPerf: 0, hwmPerf: 0,
      sodEquity: 9610, sowEquity: 10000, hwmEquity: 10000 });
    const weekly = evaluateRisk(prop(id, last), now);
    expect(weekly.decision).toBe('ALLOW');
    expect(weekly.evaluated.weeklyLossHeadroomUsd).toBeCloseTo(10);
    expect(weekly.sizing!.riskBudget).toBeCloseTo(10);
    ledger(PAPER_ACCOUNT, 'FEE', -400);
    setSetting('marks2:' + PAPER_ACCOUNT, { day, week, sodPerf: -790, sowPerf: -790, hwmPerf: 0,
      sodEquity: 9210, sowEquity: 9210, hwmEquity: 10000 });
    const drawdown = evaluateRisk(prop(id, last), now);
    expect(drawdown.decision).toBe('NEEDS_REVIEW');
    expect(drawdown.evaluated.drawdownLossHeadroomUsd).toBeCloseTo(10);
    expect(drawdown.sizing!.riskBudget).toBeCloseTo(10);
  });
  it('counts profitable open holdings’ incremental stop downside even when entry-basis risk is zero', () => {
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'risk-stress', 60_000)!;
    checkpointPortfolioMarks(lease);
    heldExposure(3000, 0.90, 0.93); // position marked $300 above its cost
    const r = evaluateRisk(prop(id, last));
    expect(accountState().openRiskUsd).toBe(0);
    expect(r.evaluated.openStressLossUsd).toBeGreaterThan(200);
    expect(r.decision).toBe('DENY');
    expect(r.reasonCodes).toContain('LOSS_BUDGET_EXHAUSTED');
  });
  it('uses persisted positions for cooldown and rolling entry limits', () => {
    acceptPolicy('owner', { ...DEFAULT_POLICY, postExitCooldownMs: 10000, stopLossCooldownMs: 30000, entryFrequencyWindowMs: 60000, maxEntriesPerWindow: 1 });
    updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10000);
    const now = Date.now();
    run("INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,closed_at,realized_pnl,fees,planned_risk,exit_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      'fixture-position', PAPER_ACCOUNT, id, 'crypto', 'LONG', 'trend_pullback', 0, last, last * 0.97, last * 0.97, '{}', 'CLOSED', now - 20000, now - 5000, -1, 0, 10, 'STOP');
    const denied = evaluateRisk(prop(id, last), now);
    expect(denied.reasonCodes).toContain('ASSET_POST_EXIT_COOLDOWN');
    expect(denied.reasonCodes).toContain('ENTRY_FREQUENCY_CAP');
    expect(denied.evaluated.assetCooldownUntilMs).toBe(now + 25000);
    const later = evaluateRisk(prop(id, last), now + 60000);
    expect(later.reasonCodes).not.toContain('ASSET_POST_EXIT_COOLDOWN');
    expect(later.reasonCodes).not.toContain('ENTRY_FREQUENCY_CAP');
  });
  describe('entry-history throttles at the gate (shared contract)', () => {
    const throttleCodes = /^(LOSS_STREAK|PENDING_ENTRY|DUPLICATE_REQUEST|INVALID_EXIT|ASSET_POST_EXIT|INVALID_ENTRY|ENTRY_FREQUENCY)/;
    const throttles = (r: { reasonCodes: string[] }) => r.reasonCodes.filter(c => throttleCodes.test(c));
    function closed(pid: string, inst: string, openedAt: number, closedAt: unknown, exitReason: string) {
      run("INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,closed_at,realized_pnl,fees,planned_risk,exit_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        pid, PAPER_ACCOUNT, inst, 'crypto', 'LONG', 'trend_pullback', 0, last, last * 0.97, last * 0.97, '{}', 'CLOSED', openedAt, closedAt, -1, 0, 10, exitReason);
    }
    const throttled = { ...DEFAULT_POLICY, postExitCooldownMs: 10000, stopLossCooldownMs: 30000, entryFrequencyWindowMs: 60000, maxEntriesPerWindow: 5 };
    beforeEach(() => { updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10000); });

    it.each(['0x10', 'abc', '12abc'])('denies INVALID_EXIT_HISTORY for a non-integer closed_at (%s), never reads it as a number', (bad) => {
      acceptPolicy('owner', throttled);
      const now = Date.now();
      closed('corrupt-exit', id, now - 120000, bad, 'TP');
      const r = evaluateRisk(prop(id, last), now);
      expect(throttles(r)).toEqual(['INVALID_EXIT_HISTORY']);
      expect(r.evaluated.assetCooldownUntilMs).toBeUndefined();
    });
    it('denies INVALID_EXIT_HISTORY for a missing close time and INVALID_ENTRY_HISTORY for a future entry, in order', () => {
      acceptPolicy('owner', throttled);
      const now = Date.now();
      closed('null-exit', id, now - 120000, null, 'TP');
      closed('future-entry', 'crypto:binance:OTHERUSDT', now + 5000, now + 6000, 'TP');
      const r = evaluateRisk(prop(id, last), now);
      expect(throttles(r)).toEqual(['INVALID_EXIT_HISTORY', 'INVALID_ENTRY_HISTORY']);
      expect(r.evaluated.recentFilledEntries).toBe(0);
    });
    it('applies only the stop-loss cooldown to stops and none to ordinary exits when no post-exit cooldown is set', () => {
      acceptPolicy('owner', { ...DEFAULT_POLICY, stopLossCooldownMs: 30000 });
      const now = Date.now();
      closed('tp-exit', id, now - 20000, now - 5000, 'TP');
      const tp = evaluateRisk(prop(id, last), now);
      expect(throttles(tp)).toEqual([]);
      expect(tp.evaluated.assetCooldownUntilMs).toBe(now - 5000);
      expect(tp.evaluated).not.toHaveProperty('recentFilledEntries');
      closed('stop-exit', id, now - 20000, now - 4000, 'TRAIL_STOP');
      expect(throttles(evaluateRisk(prop(id, last), now))).toEqual(['ASSET_POST_EXIT_COOLDOWN']);
    });
    it('records no throttle fields and runs no throttle when the policy configures none', () => {
      acceptPolicy('owner', DEFAULT_POLICY);
      const now = Date.now();
      closed('corrupt-exit', id, now + 5000, 'abc', 'STOP');
      const r = evaluateRisk(prop(id, last), now);
      expect(throttles(r)).toEqual([]);
      expect(r.evaluated).not.toHaveProperty('assetCooldownUntilMs');
      expect(r.evaluated).not.toHaveProperty('recentFilledEntries');
    });
    it('orders the loss-streak cooldown before the pending, duplicate and asset checks', () => {
      acceptPolicy('owner', throttled);
      const now = Date.now();
      for (let i = 0; i < DEFAULT_POLICY.maxConsecutiveLosses; i++) {
        closed(`loss-${i}`, id, now - 30000 + i * 1000, now - 20000 + i * 1000, 'STOP');
      }
      run("INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at) VALUES ('o-pend','other-key',?,?,?,?,?,?,?,?,?,?)",
        PAPER_ACCOUNT, VENUE, id, 'BUY', 'MARKET', 1, 'PENDING_APPROVAL', 'ENTRY', now, now);
      run("INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at) VALUES ('o-used','used-key',?,?,?,?,?,?,?,?,?,?)",
        PAPER_ACCOUNT, VENUE, id, 'BUY', 'MARKET', 1, 'FILLED', 'ENTRY', now, now);
      const r = evaluateRisk(prop(id, last, { idempotencyKey: 'used-key' }), now);
      expect(r.evaluated.consecutiveLosses).toBeGreaterThanOrEqual(DEFAULT_POLICY.maxConsecutiveLosses);
      expect(throttles(r)).toEqual([expect.stringMatching(/^LOSS_STREAK_COOLDOWN until /), 'PENDING_ENTRY_ORDER_EXISTS', 'DUPLICATE_REQUEST (idempotency key reused)', 'ASSET_POST_EXIT_COOLDOWN']);
    });
  });
  describe('strategy admission at the gate (shared contract)', () => {
    const admissionCodes = (r: { reasonCodes: string[] }) => r.reasonCodes.filter(c => /^STRATEGY_(?!DISABLED)/.test(c));
    beforeEach(() => { acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000); });
    it('raises no admission code for a promoted, qualified, unsuspended strategy', () => {
      expect(admissionCodes(evaluateRisk(prop(id, last)))).toEqual([]);
    });
    it('denies a suspended strategy', () => {
      setSetting('suspendedStrategies', ['other', 'trend_pullback']);
      expect(admissionCodes(evaluateRisk(prop(id, last)))).toEqual(['STRATEGY_SUSPENDED:trend_pullback']);
    });
    it('denies an unknown strategy', () => {
      const r = evaluateRisk(prop(id, last, { strategyId: 'no_such_strategy' }));
      expect(r.decision).toBe('DENY');
      expect(admissionCodes(r)).toEqual(['STRATEGY_NOT_REGISTERED:no_such_strategy']);
    });
    it('denies a status that is not admissible, after the suspension code, without a qualification verdict', () => {
      run("UPDATE strategies SET status='DRAFT' WHERE id='trend_pullback'");
      setSetting('suspendedStrategies', ['trend_pullback']);
      expect(admissionCodes(evaluateRisk(prop(id, last)))).toEqual([
        'STRATEGY_SUSPENDED:trend_pullback', 'STRATEGY_NOT_PROMOTED:trend_pullback is DRAFT (promote to PAPER in Strategy Lab)']);
    });
    it('denies a version mismatch and skips the qualification verdict', () => {
      expect(admissionCodes(evaluateRisk(prop(id, last, { strategyVersion: '0.0.0-stale' })))).toEqual(['STRATEGY_VERSION_MISMATCH']);
    });
    it('fails closed with a single engine exception on a corrupt suspension setting', () => {
      run("INSERT INTO settings(key,value,updated_at) VALUES ('suspendedStrategies','{not json',1)");
      let message = ''; try { JSON.parse('{not json'); } catch (e: any) { message = String(e.message).slice(0, 200); }
      const r = evaluateRisk(prop(id, last));
      expect(r.decision).toBe('DENY');
      expect(r.reasonCodes).toEqual([`RISK_ENGINE_EXCEPTION: ${message}`]);
      expect(r.sizing).toBeNull();
    });
    it('fails closed when the suspension setting is not a list', () => {
      run("INSERT INTO settings(key,value,updated_at) VALUES ('suspendedStrategies','\"trend_pullback\"',1)");
      expect(evaluateRisk(prop(id, last)).reasonCodes).toEqual(['RISK_ENGINE_EXCEPTION: SUSPENDED_STRATEGIES_INVALID']);
    });
  });
  it('reduces sizing on drawdown and preserves hard breakers', () => {
    acceptPolicy('owner', { ...DEFAULT_POLICY, adaptiveDrawdownSizing: true });
    updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10000);
    const now = Date.now(); const initial = evaluateRisk(prop(id, last), now);
    expect(initial.evaluated.adaptiveAllocationMultiplier).toBe(1);
    const day = new Date(now).toISOString().slice(0, 10);
    const monday = new Date(now); monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    setSetting('marks2:' + PAPER_ACCOUNT, { day, week: monday.toISOString().slice(0, 10), sodPerf: 0, sowPerf: 0, hwmPerf: 300 });
    const reduced = evaluateRisk(prop(id, last), now);
    expect(reduced.evaluated.adaptiveAllocationMultiplier).toBe(0.65);
    expect(reduced.sizing!.riskBudget).toBeCloseTo(initial.sizing!.riskBudget * 0.65);
    expect(reduced.sizing!.qty).toBeLessThan(initial.sizing!.qty);
    setSetting('marks2:' + PAPER_ACCOUNT, { day, week: monday.toISOString().slice(0, 10), sodPerf: 0, sowPerf: 0, hwmPerf: 1000 });
    const halted = evaluateRisk(prop(id, last), now);
    expect(halted.decision).toBe('DENY');
    expect(halted.reasonCodes).toContain('ADAPTIVE_DRAWDOWN_HALT');
    expect(halted.reasonCodes.join()).toContain('DRAWDOWN_CAPITAL_PRESERVATION');
  });
  it('refuses entry while another open position lacks fresh executable depth', () => {
    acceptPolicy('owner', { ...DEFAULT_POLICY, adaptiveDrawdownSizing: true });
    updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10000);
    const btc = 'crypto:binance:BTCUSDT'; const now = Date.now();
    run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,realized_pnl,fees,planned_risk)
      VALUES ('held','paper-bot',?,'crypto','LONG','trend_pullback',0.001,?,?,?,'[]','OPEN',?,0,0,1)`, btc, 100, 90, 90, now - 60_000);
    expect(evaluateRisk(prop(id, last), now).reasonCodes.join()).not.toMatch(/ADAPTIVE_SIZING_MARKS_STALE/);
    market.tickers.get(btc)!.receivedAt = now - 10 * 60_000;
    const deep = market.deep.get(btc); if (deep?.book) deep.book.ts = now - 10 * 60_000;
    const r = evaluateRisk(prop(id, last), now);
    expect(r.decision).toBe('DENY');
    expect(r.reasonCodes).toContain(`ADAPTIVE_SIZING_MARKS_STALE:${btc}`);
    acceptPolicy('owner', DEFAULT_POLICY);
    const withoutAdaptiveSizing = evaluateRisk(prop(id, last), now);
    expect(withoutAdaptiveSizing.decision).toBe('DENY');
    expect(withoutAdaptiveSizing.reasonCodes).toContain(`POSITION_MARKS_MISSING:${btc}`);
  });
  it('halts new exposure on a crossed stop ahead of the next protection pass', () => {
    acceptPolicy('owner', DEFAULT_POLICY);
    updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const btc = heldExposure(1000);
    const book = market.deep.get(btc)!.book!;
    book.bids[0][0] *= 0.98; // The ticker is still above the stop.
    const denied = evaluateRisk(prop(id, last));
    expect(denied.reasonCodes).toContain(`POSITION_STOP_CROSSED:${btc}`);
    expect(denied).toMatchObject({ decision: 'DENY', sizing: null });
  });
  it('rolls back a risk policy version when audit persistence fails', () => {
    const prior = acceptPolicy('owner', DEFAULT_POLICY);
    run("CREATE TEMP TRIGGER fixture_reject_policy_audit BEFORE INSERT ON audit_log WHEN NEW.action='risk.policy.accept' BEGIN SELECT RAISE(ABORT, 'fixture policy audit failure'); END");
    try {
      expect(() => acceptPolicy('owner', { ...DEFAULT_POLICY, postExitCooldownMs: 10000 })).toThrow('fixture policy audit failure');
      expect(currentPolicy()).toEqual(prior);
    } finally { run('DROP TRIGGER fixture_reject_policy_audit'); }
  });
  it('rejects incomplete frequency policy and invalid anti-churn configuration', () => {
    expect(() => acceptPolicy('owner', { ...DEFAULT_POLICY, maxEntriesPerWindow: 2 })).toThrow();
    expect(() => acceptPolicy('owner', { ...DEFAULT_POLICY, postExitCooldownMs: -1 })).toThrow();
    expect(() => acceptPolicy('owner', { ...DEFAULT_POLICY, adaptiveDrawdownSizing: 'true' })).toThrow();
  });
  it('denies strategies not promoted to PAPER', () => {
    freshDb(false); market.reset(); seedInstrument('BTCUSDT'); ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    expect(evaluateRisk(prop(id, last)).reasonCodes.join()).toMatch(/STRATEGY_NOT_PROMOTED/);
  });
  it('fails closed on internal errors and unknown instruments', () => {
    acceptPolicy('owner', DEFAULT_POLICY);
    expect(evaluateRisk(prop('crypto:binance:NOPEUSDT', 1)).decision).toBe('DENY');
    const bad: any = { ...prop(id, last), stopPrice: undefined };
    expect(evaluateRisk(bad).decision).toBe('DENY');
  });
  it('only the owner can change limits; hard bounds cannot be exceeded', () => {
    expect(() => acceptPolicy('trader-joe', DEFAULT_POLICY)).toThrow(/owner/);
    expect(() => acceptPolicy('owner', { ...DEFAULT_POLICY, leverage: 3 })).toThrow();
    expect(() => acceptPolicy('owner', { ...DEFAULT_POLICY, riskPerTradePct: 5 })).toThrow();
    expect(() => acceptPolicy('owner', { ...DEFAULT_POLICY, drawdownHaltPct: 2, drawdownWarnPct: 5 })).toThrow();
  });
  it('automated supervisors can only reduce risk', () => {
    expect(() => updateControl('supervisor', { mode: 'PAPER' })).toThrow();
    updateControl('supervisor', { pausedNewOrders: true });
    expect(() => updateControl('supervisor', { pausedNewOrders: false })).toThrow();
  });
});
