import { PAPER_STOP_TYPE, VENUE } from '../src/exec/paperOrders.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RiskDecision } from '../src/risk/gate.js';

// The scan-level tests replace QCI and the decision step so the test controls the risk outcome; everything else in
// scanOnce (market data, regime, safety, dedupe, restart guard) is the real code.
const decideMock = vi.hoisted(() => vi.fn());
vi.mock('../src/qci/coordinator.js', () => ({ runConsensus: vi.fn(async () => ({ consensus_id: 'c', state: 'SUPPORTED', reason_codes: [] })) }));
vi.mock('../src/decision/engine.js', () => ({ decide: decideMock }));

import { freshDb, seedInstrument } from './helpers.js';
import { all, run, tx, J } from '../src/db/db.js';
import { market } from '../src/market/store.js';
import { config } from '../src/config.js';
import { BRAINOS_SESSION_ID } from '../src/ops/paperSpotEntry.js';
import { STRATEGIES } from '../src/lab/strategies.js';
import { runConsensus } from '../src/qci/coordinator.js';
import { scanOnce, waitingCandidates, _scanTest } from '../src/market/scanner.js';
import { ScanLedger, isCapacityOnlyDenial, storedDecisionsEndKey, MAX_WAITING, MAX_REEVALUATIONS_PER_SCAN } from '../src/market/scanLedger.js';
import { paperSettlementCursor, recordPaperFill } from '../src/exec/fillEvents.js';
import { evaluateRisk } from '../src/risk/gate.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { ledger as postLedger } from '../src/portfolio/ledger.js';
import { PAPER_ACCOUNT } from '../src/portfolio/ledger.js';

const risk = (decision: RiskDecision['decision'], reasonCodes: string[]): RiskDecision =>
  ({ decision, reasonCodes, evaluated: {}, sizing: null, policyVersion: 1, ts: '', traceId: 't' });
const meta = { instrumentId: 'crypto:binance:AUSDT', strategyId: 's1' };
const recordFill = (id: string, side: 'BUY' | 'SELL', closed: boolean) => recordPaperFill({
  fillId: `fill-${id}`, orderId: `order-${id}`, positionId: `position-${id}`, instrumentId: meta.instrumentId,
  decisionId: null, side, qty: 1, price: 100, fee: 0, impactBps: 0, at: 10_000, closed,
  strategy: meta.strategyId, netPnlAfterFill: 0,
});
const settle = (id: string) => tx(() => recordFill(id, 'SELL', true));

describe('capacity-only denial classification', () => {
  it('accepts only denials made entirely of capacity codes', () => {
    expect(isCapacityOnlyDenial(risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']))).toBe(true);
    expect(isCapacityOnlyDenial(risk('DENY', ['AGGREGATE_NOTIONAL_CAPACITY']))).toBe(true);
    expect(isCapacityOnlyDenial(risk('DENY', ['CORRELATED_NOTIONAL_CAPACITY: over cap']))).toBe(true);
    expect(isCapacityOnlyDenial(risk('DENY', ['AGGREGATE_NOTIONAL_CAPACITY', 'EXPOSURE_MARKS_INVALID']))).toBe(false);
    expect(isCapacityOnlyDenial(risk('DENY', ['MAX_CONCURRENT_POSITIONS 4', 'CORRELATION_LIMIT 2 correlated open positions', 'INSUFFICIENT_BUYING_POWER: worst-case cost 10 > cash 1', 'CASH_RESERVE_FLOOR_REACHED', 'AGGREGATE_OPEN_RISK 3.00% > 2%']))).toBe(true);
    expect(isCapacityOnlyDenial(risk('DENY', ['MAX_CONCURRENT_POSITIONS 4', 'DAILY_LOSS_BREAKER 3.00%']))).toBe(false);
    expect(isCapacityOnlyDenial(risk('DENY', ['ASSET_POST_EXIT_COOLDOWN']))).toBe(false);
    expect(isCapacityOnlyDenial(risk('DENY', ['MAX_CONCURRENT_POSITIONSX']))).toBe(false);
    expect(isCapacityOnlyDenial(risk('DENY', ['CASH_RESERVE_FLOOR_REACHED', 'SIZE_BELOW_VENUE_MINIMUM qty=0 after rounding to step 0.0001']))).toBe(true);
    expect(isCapacityOnlyDenial(risk('DENY', ['SIZE_BELOW_VENUE_MINIMUM qty=0 after rounding to step 0.0001']))).toBe(false);
    expect(isCapacityOnlyDenial(risk('DENY', ['CASH_RESERVE_FLOOR_REACHED', 'SIZE_ABOVE_VENUE_MAXIMUM qty=9 > maxQty 1']))).toBe(false);
    expect(isCapacityOnlyDenial(risk('DENY', []))).toBe(false);
    expect(isCapacityOnlyDenial(risk('ALLOW', ['MAX_CONCURRENT_POSITIONS 4']))).toBe(false);
    expect(isCapacityOnlyDenial(null)).toBe(false);
  });
});

describe('ScanLedger', () => {
  it('holds a capacity-blocked key until the capacity epoch changes, then lets it be evaluated once more', () => {
    const l = new ScanLedger();
    expect(l.verdict('k', 0, 0)).toBe('EVALUATE');
    expect(l.record('k', meta, risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']), 0, 1000, 0)).toBe(true);
    expect(l.verdict('k', 10, 0)).toBe('WAITING_CAPACITY');
    expect(l.verdict('k', 10, 1)).toBe('EVALUATE');
    expect(l.record('k', meta, risk('ALLOW', []), 1, 1000, 20)).toBe(false);
    expect(l.verdict('k', 30, 2)).toBe('PROCESSED');
    expect(l.waitingList(30)).toEqual([]);
  });
  it('ends the key on any non-capacity denial or a missing risk decision', () => {
    const l = new ScanLedger();
    expect(l.record('a', meta, risk('DENY', ['MAX_CONCURRENT_POSITIONS 4', 'NEW_ORDERS_PAUSED']), 0, 1000, 0)).toBe(false);
    expect(l.record('b', meta, null, 0, 1000, 0)).toBe(false);
    expect(l.verdict('a', 1, 5)).toBe('PROCESSED');
    expect(l.verdict('b', 1, 5)).toBe('PROCESSED');
  });
  it('expires a waiting key when its candle is superseded, even after a settlement', () => {
    const l = new ScanLedger();
    l.record('k', meta, risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']), 0, 1000, 0);
    expect(l.verdict('k', 1000, 1)).toBe('EXPIRED');
    expect(l.verdict('k', 1001, 2)).toBe('PROCESSED');
    expect(l.record('late', meta, risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']), 0, 1000, 1000)).toBe(false);
  });
  it('re-evaluates at most MAX_REEVALUATIONS_PER_SCAN waiting keys per scan; the rest stay due for the next scan', () => {
    const l = new ScanLedger();
    const n = MAX_REEVALUATIONS_PER_SCAN + 5;
    for (let i = 0; i < n; i++) l.record(`k${i}`, meta, risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']), 0, 1000, 0);
    l.beginScan();
    const first = Array.from({ length: n }, (_, i) => l.verdict(`k${i}`, 1, 1));
    expect(first.filter((v) => v === 'EVALUATE')).toHaveLength(MAX_REEVALUATIONS_PER_SCAN);
    l.beginScan();
    const second = Array.from({ length: n }, (_, i) => l.verdict(`k${i}`, 2, 1));
    expect(second.filter((v) => v === 'EVALUATE')).toHaveLength(MAX_REEVALUATIONS_PER_SCAN); // none were re-recorded
  });
  it('caps the waiting queue; overflow is treated as terminal rather than growing without bound', () => {
    const l = new ScanLedger();
    for (let i = 0; i < MAX_WAITING; i++) expect(l.record(`k${i}`, meta, risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']), 0, 1000, 0)).toBe(true);
    expect(l.record('overflow', meta, risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']), 0, 1000, 0)).toBe(false);
    expect(l.record('k0', meta, risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']), 1, 1000, 1)).toBe(true);
    expect(l.waitingList(1).find((w) => w.key === 'k0')?.evaluations).toBe(2);
  });
});

describe('restart guard and capacity epoch', () => {
  beforeEach(() => freshDb());
  const storeDecision = (riskDecision: string | null, report: unknown, at = 5000) =>
    run('INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      `d${Math.random()}`, 'c', 'I', 'crypto', 'long', 'S', 'REJECTED', 0, riskDecision, 'q', at, typeof report === 'string' ? report : J(report));

  it('ends a key only when a stored decision after the candle is not a capacity-only denial', () => {
    expect(storedDecisionsEndKey('I', 'S', 1000)).toBe(false);
    storeDecision('DENY', { risk: risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']) });
    expect(storedDecisionsEndKey('I', 'S', 1000)).toBe(false);
    expect(storedDecisionsEndKey('I', 'S', 9000)).toBe(false);
    storeDecision(null, { risk: null });
    expect(storedDecisionsEndKey('I', 'S', 1000)).toBe(true);
  });
  it('finds a terminal decision however many capacity denials are stored for the key', () => {
    for (let i = 0; i < 80; i++) storeDecision('DENY', { risk: risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']) }, 5000 + i);
    expect(storedDecisionsEndKey('I', 'S', 1000)).toBe(false);
    storeDecision('ALLOW', { risk: risk('ALLOW', []) }, 9999);
    expect(storedDecisionsEndKey('I', 'S', 1000)).toBe(true);
  });
  it('treats an unreadable stored report as terminal', () => {
    storeDecision('DENY', '{not json');
    expect(storedDecisionsEndKey('I', 'S', 1000)).toBe(true);
  });
  it('keeps automated evaluation available after on-demand analysis', () => {
    storeDecision(null, { source: 'MANUAL' });
    storeDecision('DENY', { source: 'MANUAL', risk: risk('DENY', ['MODE_READ_ONLY']) });
    expect(storedDecisionsEndKey('I', 'S', 1000)).toBe(false);
    storeDecision('ALLOW', { risk: risk('ALLOW', []) });
    expect(storedDecisionsEndKey('I', 'S', 1000)).toBe(true);
  });
  it('advances only for a committed full paper exit', () => {
    const before = paperSettlementCursor();
    tx(() => recordFill('entry', 'BUY', false));
    tx(() => recordFill('partial', 'SELL', false));
    expect(() => tx(() => {
      recordFill('rollback', 'SELL', true);
      throw new Error('rollback fixture');
    })).toThrow('rollback fixture');
    expect(paperSettlementCursor()).toBe(before);
    settle('first');
    const first = paperSettlementCursor();
    expect(first).toBeGreaterThan(before);
    settle('same-execution-time');
    expect(paperSettlementCursor()).toBeGreaterThan(first);
  });
});

describe('scanOnce re-evaluates a capacity-blocked signal after a settlement (CT01-04)', () => {
  const strategy = STRATEGIES[0];
  const originals = STRATEGIES.map((s) => ({ s, generate: s.generate, regimes: s.suitableRegimes }));
  let id = '';
  beforeEach(() => {
    freshDb();
    market.reset();
    id = seedInstrument('CAPUSDT').inst.id;
    _scanTest.reset();
    // Force a deterministic signal from one strategy; all others stay silent.
    for (const s of STRATEGIES) (s as any).generate = () => null;
    (strategy as any).generate = (f: any) => ({ entryRef: f.close, stop: f.close * 0.97, targets: [f.close * 1.05], reasons: ['test signal'] });
    (strategy as any).suitableRegimes = ['TREND_UP', 'TREND_DOWN', 'RANGE', 'HIGH_VOL', 'LOW_VOL', 'CHOP', 'UNKNOWN'];
    decideMock.mockReset();
  });
  afterEach(() => {
    for (const o of originals) { (o.s as any).generate = o.generate; (o.s as any).suitableRegimes = o.regimes; }
  });
  const report = (r: RiskDecision | null) => ({ id: `rep${Math.random()}`, decision: r?.decision === 'ALLOW' ? 'PAPER_TRADE' : 'REJECTED', opportunity: { score: 1 }, risk: r });

  it('waits without re-running the pipeline, then re-evaluates once a position settles and ends on approval', async () => {
    decideMock.mockReturnValueOnce(report(risk('DENY', ['MAX_CONCURRENT_POSITIONS 4'])));
    const seen: string[] = [];
    await scanOnce((r) => seen.push(r.decision));
    expect(decideMock).toHaveBeenCalledTimes(1);
    expect(waitingCandidates().map((w) => w.instrumentId)).toEqual([id]);

    await scanOnce((r) => seen.push(r.decision));
    expect(decideMock).toHaveBeenCalledTimes(1); // no settlement: no re-evaluation, no decision spam

    settle('p-a');
    decideMock.mockReturnValueOnce(report(risk('ALLOW', [])));
    await scanOnce((r) => seen.push(r.decision));
    expect(decideMock).toHaveBeenCalledTimes(2);
    expect(decideMock.mock.calls[1][0].id).not.toBe(decideMock.mock.calls[0][0].id); // fresh candidate, never a reused one
    expect(seen).toEqual(['REJECTED', 'PAPER_TRADE']);
    expect(waitingCandidates()).toEqual([]);

    settle('p-b');
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(2); // approved key is done for this candle
  });

  it('an unconfirmed regime stops the pipeline before any decision (regime transition gate)', async () => {
    const eng = market.deep.get(id)!.engines['1h'];
    eng.history.splice(0, eng.history.length - 1); // one candle of history: regime not yet confirmed
    await scanOnce();
    expect(decideMock).not.toHaveBeenCalled();
  });

  it('keeps the current candle eligible when an online PAPER session starts after a scan', async () => {
    const offline = config.offline;
    config.offline = false;
    try {
      updateControl('owner', { mode: 'PAPER' });
      const dispatch = vi.fn();
      await scanOnce(dispatch);
      expect(decideMock).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();

      const now = Date.now();
      run(`INSERT INTO brainos_sessions(session_id,version,state,environment,mind,fence_epoch,suspend_reason,started_at,updated_at)
        VALUES (?,1,'RUNNING','PAPER','SPOT_PAPER',1,'NONE',?,?)`, BRAINOS_SESSION_ID, now, now);
      decideMock.mockReturnValueOnce(report(risk('ALLOW', [])));
      await scanOnce(dispatch);
      expect(decideMock).toHaveBeenCalledOnce();
      expect(dispatch).toHaveBeenCalledOnce();
    } finally { config.offline = offline; }
  });

  it('does not re-evaluate a signal denied for a non-capacity reason, even after a settlement', async () => {
    decideMock.mockReturnValueOnce(report(risk('DENY', ['MAX_CONCURRENT_POSITIONS 4', 'ASSET_POST_EXIT_COOLDOWN'])));
    await scanOnce();
    settle('p-c');
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(1);
    expect(waitingCandidates()).toEqual([]);
  });

  it('restores a persisted capacity wait and re-evaluates only after a strictly newer committed settlement', async () => {
    decideMock.mockImplementation((cand, _ctx, _qci, _stats, _correlated, _source, checkpoint) => {
      const rep = { ...report(risk('DENY', ['MAX_CONCURRENT_POSITIONS 4'])), scanCheckpoint: checkpoint };
      run('INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        rep.id, cand.id, cand.instrumentId, 'crypto', 'long', cand.strategyId, 'REJECTED', 1, 'DENY', 'q', Date.now(), J(rep));
      return rep;
    });
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(1);
    const first = decideMock.mock.calls[0][6];
    expect(first).toMatchObject({ version: 1, settlementCursor: paperSettlementCursor(), waitEligible: true });
    expect(waitingCandidates()).toMatchObject([{ key: first.key, epoch: first.settlementCursor, expiresAt: first.expiresAt, evaluations: 1 }]);

    _scanTest.reset();
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(1);
    expect(waitingCandidates()).toMatchObject([{ key: first.key, epoch: first.settlementCursor, evaluations: 1 }]);
    settle('restart-capacity');
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(2);
    expect(decideMock.mock.calls[1][0].id).not.toBe(decideMock.mock.calls[0][0].id);
    const second = decideMock.mock.calls[1][6];
    expect(second.settlementCursor).toBeGreaterThan(first.settlementCursor);
    _scanTest.reset();
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(2);
    expect(waitingCandidates()).toMatchObject([{ epoch: second.settlementCursor, evaluations: 2 }]);
  });

  it('captures the post-QCI settlement cursor instead of an outdated scan-start cursor', async () => {
    const start = paperSettlementCursor();
    vi.mocked(runConsensus).mockImplementationOnce(async () => {
      settle('settled-during-consensus');
      return { consensus_id: 'c', state: 'SUPPORTED', reason_codes: [] } as unknown as Awaited<ReturnType<typeof runConsensus>>;
    });
    decideMock.mockReturnValueOnce(report(risk('DENY', ['MAX_CONCURRENT_POSITIONS 4'])));
    const scan = await scanOnce();
    expect(scan.settlementCursor).toBe(start);
    expect(paperSettlementCursor()).toBeGreaterThan(start);
    expect(waitingCandidates()).toMatchObject([{ epoch: paperSettlementCursor() }]);
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(1);
  });

  it('never dispatches a decision for a candle that expires while consensus is running', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const expiresAt = market.deep.get(id)!.engines['1h'].last!.t + 7_200_000;
      vi.mocked(runConsensus).mockImplementationOnce(async () => {
        vi.setSystemTime(expiresAt);
        return { consensus_id: 'c', state: 'SUPPORTED', reason_codes: [] } as unknown as Awaited<ReturnType<typeof runConsensus>>;
      });
      const onDecision = vi.fn();
      await scanOnce(onDecision);
      expect(decideMock).not.toHaveBeenCalled();
      expect(onDecision).not.toHaveBeenCalled();
      expect(waitingCandidates()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('reconciles a committed capacity report if publication failed before in-memory bookkeeping', async () => {
    let interrupted = false;
    decideMock.mockImplementation((cand, _ctx, _qci, _stats, _correlated, _source, checkpoint) => {
      const rep = { ...report(risk('DENY', ['MAX_CONCURRENT_POSITIONS 4'])), scanCheckpoint: checkpoint };
      run('INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        rep.id, cand.id, cand.instrumentId, 'crypto', 'long', cand.strategyId, 'REJECTED', 1, 'DENY', 'q', Date.now(), J(rep));
      if (interrupted) throw new Error('publication interrupted after commit');
      return rep;
    });
    await scanOnce();
    settle('settlement-before-interrupt');
    interrupted = true;
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(2);
    interrupted = false;
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(2);
    expect(waitingCandidates()).toMatchObject([{ epoch: paperSettlementCursor(), evaluations: 2 }]);
  });

  it.each(['future-cursor', 'mismatched-key', 'mismatched-expiry', 'ineligible-wait'] as const)('fails closed on %s persisted capacity context', async fault => {
    decideMock.mockImplementation((cand, _ctx, _qci, _stats, _correlated, _source, checkpoint) => {
      const invalid = { ...checkpoint };
      if (fault === 'future-cursor') invalid.settlementCursor++;
      if (fault === 'mismatched-key') invalid.key += ':different';
      if (fault === 'mismatched-expiry') invalid.expiresAt += 1000;
      if (fault === 'ineligible-wait') invalid.waitEligible = false;
      const rep = { ...report(risk('DENY', ['MAX_CONCURRENT_POSITIONS 4'])), scanCheckpoint: invalid };
      run('INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        rep.id, cand.id, cand.instrumentId, 'crypto', 'long', cand.strategyId, 'REJECTED', 1, 'DENY', 'q', Date.now(), J(rep));
      return rep;
    });
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(1);
    _scanTest.reset();
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(1);
    expect(waitingCandidates()).toEqual([]);
  });

  it('after a restart, a stored capacity-only denial allows one fresh evaluation; a stored terminal decision does not', async () => {
    decideMock.mockImplementation((cand: any) => {
      const rep = report(risk('DENY', ['MAX_CONCURRENT_POSITIONS 4']));
      run('INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        rep.id, cand.id, cand.instrumentId, 'crypto', 'long', cand.strategyId, 'REJECTED', 1, 'DENY', 'q', Date.now(), J(rep));
      return rep;
    });
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(1);
    _scanTest.reset(); // simulated restart: in-memory state lost
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(2);
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(2); // waiting again, no settlement

    run("UPDATE decisions SET risk_decision=NULL");
    _scanTest.reset();
    await scanOnce();
    expect(decideMock).toHaveBeenCalledTimes(2);
    expect(all('SELECT 1 FROM decisions').length).toBe(2);
  });
});

describe('capacity codes match what the real risk gate emits', () => {
  beforeEach(() => { freshDb(); market.reset(); });
  it('a full slot set (with every other check passing) is a capacity-only denial', () => {
    seedInstrument('BTCUSDT');
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 2 });
    acceptPolicy('owner', { ...DEFAULT_POLICY, maxConcurrentPositions: 1 }); updateControl('owner', { mode: 'PAPER' });
    postLedger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const prop = { instrumentId: inst.id, strategyId: 'trend_pullback', side: 'buy' as const, entryPrice: last, stopPrice: last * 0.97, idempotencyKey: 'k-cap', traceId: 't' };
    expect(evaluateRisk(prop).decision).toBe('ALLOW');
    run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,planned_risk)
      VALUES ('open1',?,'crypto:binance:BTCUSDT','crypto','LONG','trend_pullback',0.0001,100,99.9,99.9,'[]','OPEN',1,0.01)`, PAPER_ACCOUNT);
    run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,stop_price,status,purpose,position_id,created_at,updated_at)
      VALUES ('fixture-stop','stop-open1',?,?,'crypto:binance:BTCUSDT','SELL',?,0.0001,99.9,'ACTIVE','PROTECTIVE_STOP','open1',1,1)`,
      PAPER_ACCOUNT, VENUE, PAPER_STOP_TYPE);
    const denied = evaluateRisk({ ...prop, idempotencyKey: 'k-cap-2' });
    expect(denied.decision).toBe('DENY');
    expect(denied.reasonCodes.some((c) => c.startsWith('MAX_CONCURRENT_POSITIONS'))).toBe(true);
    expect(isCapacityOnlyDenial(denied)).toBe(true);
  });
  it('the cash reserve floor and a price that drifted away are classified correctly', () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 2 });
    acceptPolicy('owner', { ...DEFAULT_POLICY, minUnallocatedReservePct: 95, minSettlementReservePct: 5 }); updateControl('owner', { mode: 'PAPER' });
    postLedger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const prop = { instrumentId: inst.id, strategyId: 'trend_pullback', side: 'buy' as const, entryPrice: last, stopPrice: last * 0.97, idempotencyKey: 'k-res', traceId: 't' };
    const floor = evaluateRisk(prop);
    expect(floor.reasonCodes).toContain('CASH_RESERVE_FLOOR_REACHED');
    expect(isCapacityOnlyDenial(floor)).toBe(true);
    // A signal whose reference price has drifted from the market is a terminal (non-capacity) denial.
    const drifted = evaluateRisk({ ...prop, idempotencyKey: 'k-res-2', entryPrice: last * 1.05, stopPrice: last * 1.02 });
    expect(drifted.reasonCodes.some((c) => c.startsWith('PRICE_DEVIATION'))).toBe(true);
    expect(isCapacityOnlyDenial(drifted)).toBe(false);
  });
});
