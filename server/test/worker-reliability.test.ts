import { submitFixtureEntry } from './entryFixtures.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { freshDb, seedInstrument, setBook } from './helpers.js';
import { market } from '../src/market/store.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { setSetting } from '../src/core/settings.js';
import { ledger, PAPER_ACCOUNT, openPositions } from '../src/portfolio/ledger.js';
import { executeExit } from '../src/exec/oms.js';
import { linkClosedTrades } from '../src/ditas/tradeOutcomes.js';
import { workerReliability, refreshSupportDiscounts } from '../src/workers/reliability.js';
import { storedSupportDiscounts, SUPPORT_DISCOUNT_KEY } from '../src/qci/supportDiscount.js';
import { WORKERS } from '../src/workers/registry.js';
import { run, J, get } from '../src/db/db.js';
import type { DecisionReport } from '../src/decision/engine.js';

const predictive = WORKERS.filter((w) => w.policy.allowedEvidenceClasses.includes('PREDICTIVE'));
const constant = WORKERS.find((w) => w.capability === 'CONSTANT_RULE')!;
/** A dependency group with at least three predictive members for the majority vote fixture. */
const groupName = [...new Set(predictive.map((w) => w.dependencyGroup))].find((g) => predictive.filter((w) => w.dependencyGroup === g).length >= 3)!;
const group = predictive.filter((w) => w.dependencyGroup === groupName).slice(0, 3);
const loner = predictive.find((w) => w.dependencyGroup !== groupName)!;

function report(id: string, last: number, consensusId: string): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return { id: `dec_${cid}`, createdAt: new Date().toISOString(), candidateId: cid, traceId: 'tr', asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: consensusId, state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport;
}

const packet = (w: { id: string; dependencyGroup: string; version: string }, stance: string, version = w.version) => ({ worker_id: w.id, worker_version: version, stance, dependency_group: w.dependencyGroup });

describe('worker reliability from verified outcomes', () => {
  let id = ''; let last = 0;
  beforeEach(() => {
    freshDb(); market.reset(); ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
  });

  /** One paper round trip whose decision carries the given QCI packets (or none); `win` moves price +/-1% before exit. */
  function trade(win: boolean, packets: object[] | null) {
    setBook(id, last);
    const consensusId = `qci_${Math.random().toString(36).slice(2)}`;
    const decision = report(id, last, consensusId);
    run('INSERT INTO consensus_records(id,candidate_id,instrument,state,created_at,expires_at,record) VALUES (?,?,?,?,?,?,?)',
      consensusId, decision.candidateId, id, 'STRONG_CONSENSUS', Date.now(), Date.now() + 60_000, J(packets ? { consensus_id: consensusId, packets } : { consensus_id: consensusId, packetsCompactedAt: 1 }));
    run('INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      decision.id, decision.candidateId, id, 'crypto', 'LONG', decision.strategy.id, decision.decision, 70, 'ALLOW', consensusId, Date.now(), J(decision));
    const r = submitFixtureEntry(decision, 'bot');
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
    const p = openPositions()[0];
    setBook(id, last * (win ? 1.01 : 0.99));
    executeExit(p.id, p.qty, 'TEST');
    // Historical corruption/compaction is observed after a valid entry.
    if (!packets) run("UPDATE consensus_records SET record=json_set(json_remove(record,'$.packets'),'$.packetsCompactedAt',1) WHERE id=?", consensusId);
  }

  it('accounts for exactly the 100 registered workers across the 11 evidence domains', () => {
    const r = workerReliability();
    expect(r.workers).toHaveLength(100);
    expect(new Set(r.workers.map((w) => w.id)).size).toBe(100);
    const byDomain = Object.fromEntries([...new Set(WORKERS.map((w) => w.domain))].map((d) => [d, WORKERS.filter((w) => w.domain === d).length]));
    expect(byDomain).toEqual({ trend: 12, momentum: 10, volatility: 8, flow: 10, liquidity: 10, structure: 10, regime: 8, news: 8, onchain: 6, risk: 10, execution: 8 });
    expect(r.summary).toMatchObject({ registered: 100, measured: 0, policyConfirmations: 18, providerBlocked: 11 });
    expect(r).toMatchObject({ automaticWeightChange: false, tradingAuthority: false });
  });

  it('scores stances against net outcomes, keeps constant rules out of predictive evidence, and counts each dependency group once per trade', () => {
    // Alternate wins and losses so the loss-streak breaker never trips. The "always support" worker is right on wins;
    // the "always oppose" worker is right on losses; the group votes 2:1 SUPPORT, so its majority is SUPPORT.
    for (let i = 0; i < 30; i++) {
      trade(i % 2 === 0, [packet(loner, 'OPPOSE'), packet(constant, 'SUPPORT'), packet(group[0], 'SUPPORT'), packet(group[1], 'SUPPORT'), packet(group[2], 'OPPOSE'), packet(predictive.find((w) => w !== loner && !group.includes(w))!, 'ABSTAIN')]);
    }
    trade(true, null); // decision whose packets were compacted: counted, never guessed
    linkClosedTrades(Date.now() + 1);
    const r = workerReliability();
    expect(r.sample).toMatchObject({ verifiedTradesWithEvidence: 30, verifiedTradesWithoutEvidence: 1 });
    expect(r.sample.baseWinRate!.rate).toBeCloseTo(0.5, 12);

    const opposer = r.workers.find((w) => w.id === loner.id)!;
    expect(opposer).toMatchObject({ status: 'MEASURED', votes: 30, supports: 0, opposes: 30, role: 'PREDICTIVE_EVIDENCE', winRateWhenSupporting: null });
    expect(opposer.stanceAccuracy!.rate).toBeCloseTo(0.5, 12);

    const supporter = r.workers.find((w) => w.id === group[0].id)!;
    expect(supporter.winRateWhenSupporting!.rate).toBeCloseTo(0.5, 12);

    // A constant rule is never measured as a predictor, however many votes it casts.
    expect(r.workers.find((w) => w.id === constant.id)).toMatchObject({ role: 'POLICY_CONFIRMATION', status: 'NEEDS_EVIDENCE', votes: 30, stanceAccuracy: null });

    // The three-member group contributes 30 votes (one per trade), not 90.
    const g = r.dependencyGroups.find((x) => x.dependencyGroup === groupName)!;
    expect(g).toMatchObject({ votes: 30, status: 'MEASURED' });
    expect(g.stanceAccuracy!.rate).toBeCloseTo(0.5, 12);
  });

  it('keeps policy and veto observations out of predictive accuracy, dependency majorities and refreshed discounts', () => {
    const policyOnly = WORKERS.find(w => w.id === 'W-EXE-02')!;
    const policyInMixedGroup = WORKERS.find(w => w.id === 'W-EXE-07')!;
    const predictorInMixedGroup = WORKERS.find(w => w.id === 'W-LIQ-08')!;
    const vetoingPredictor = predictive.find(w => w.policy.allowedEvidenceClasses.includes('SAFETY_VETO'))!;
    for (let i = 0; i < 60; i++) {
      const win = i % 2 === 0;
      const policyStance = win ? 'OPPOSE' : 'SUPPORT';
      trade(win, [
        { ...packet(policyOnly, policyStance), evidence_class: 'POLICY' },
        { ...packet(policyInMixedGroup, policyStance), evidence_class: 'POLICY' },
        { ...packet(predictorInMixedGroup, win ? 'SUPPORT' : 'OPPOSE'), evidence_class: 'PREDICTIVE' },
        { ...packet(vetoingPredictor, 'OPPOSE'), evidence_class: 'SAFETY_VETO', veto: true },
      ]);
    }
    linkClosedTrades(Date.now() + 1, { batch: 100 });
    const olderDiscount = { computedAt: 4, workers: [{
      workerId: policyOnly.id, workerVersion: policyOnly.version, supports: 30, winRateUpper: 0.15, baseWinRateLower: 0.37,
    }] };
    setSetting(SUPPORT_DISCOUNT_KEY, olderDiscount);

    const r = workerReliability();
    expect(r.sample).toMatchObject({ verifiedTradesWithEvidence: 60 });
    for (const worker of [policyOnly, policyInMixedGroup]) {
      expect(r.workers.find(w => w.id === worker.id)).toMatchObject({
        capability: 'DATA_DRIVEN', role: 'POLICY_CONFIRMATION', status: 'NEEDS_EVIDENCE',
        votes: 60, supports: 30, opposes: 30, stanceAccuracy: null, winRateWhenSupporting: null, supportDiscounted: false,
        predictiveVotes: 0, predictiveSupports: 0,
      });
    }
    expect(r.workers.find(w => w.id === predictorInMixedGroup.id)).toMatchObject({
      role: 'PREDICTIVE_EVIDENCE', status: 'MEASURED', votes: 60, predictiveVotes: 60, predictiveSupports: 30, stanceAccuracy: { rate: 1 },
    });
    expect(r.workers.find(w => w.id === vetoingPredictor.id)).toMatchObject({
      role: 'PREDICTIVE_EVIDENCE', status: 'NEEDS_EVIDENCE', votes: 60, predictiveVotes: 0, stanceAccuracy: null,
    });
    expect(r.dependencyGroups.find(g => g.dependencyGroup === policyOnly.dependencyGroup)).toMatchObject({
      role: 'POLICY_CONFIRMATION', status: 'NEEDS_EVIDENCE', votes: 0, stanceAccuracy: null,
    });
    expect(r.dependencyGroups.find(g => g.dependencyGroup === policyInMixedGroup.dependencyGroup)).toMatchObject({
      role: 'PREDICTIVE_EVIDENCE', status: 'MEASURED', votes: 60, stanceAccuracy: { rate: 1 },
    });
    expect(storedSupportDiscounts()).toEqual(olderDiscount);
    expect(refreshSupportDiscounts(5)).toEqual({ computedAt: 5, workers: [] });
    expect(storedSupportDiscounts()).toEqual({ computedAt: 5, workers: [] });
  });

  it('excludes altered consensus packets and duplicate worker votes from automatic reliability evidence', () => {
    trade(true, [packet(loner, 'SUPPORT')]);
    trade(false, [packet(loner, 'SUPPORT'), packet(loner, 'OPPOSE')]);
    trade(true, [packet(loner, 'SUPPORT')]);
    linkClosedTrades(Date.now() + 1);
    const first = get<{ id: string }>("SELECT id FROM consensus_records WHERE json_array_length(record,'$.packets')=1 LIMIT 1")!.id;
    run("UPDATE consensus_records SET record=json_set(record,'$.packets[0].stance','OPPOSE') WHERE id=?", first);
    const r = workerReliability();
    expect(r.sample).toMatchObject({ verifiedTradesWithEvidence: 1, verifiedTradesWithoutEvidence: 2 });
    expect(r.workers.find(w => w.id === loner.id)!.votes).toBe(1);
  });

  it('stays NEEDS_EVIDENCE below the minimum sample', () => {
    for (let i = 0; i < 4; i++) trade(i % 2 === 0, [packet(loner, 'SUPPORT')]);
    linkClosedTrades(Date.now() + 1);
    expect(workerReliability().workers.find((w) => w.id === loner.id)).toMatchObject({ status: 'NEEDS_EVIDENCE', votes: 4, stanceAccuracy: null });
  });
  it('discounts the SUPPORT of a worker whose supported trades lose significantly more than the base, and no other', () => {
    // 60 alternating trades (base win rate 0.5): `bad` supports only the losers, `steady` supports every trade.
    const bad = loner, steady = group[0], mandatory = predictive.find(w => w.mandatory)!;
    for (let i = 0; i < 60; i++) { const win = i % 2 === 0; trade(win, [packet(bad, win ? 'OPPOSE' : 'SUPPORT'), packet(steady, 'SUPPORT'), packet(mandatory, win ? 'OPPOSE' : 'SUPPORT')]); }
    linkClosedTrades(Date.now() + 1, { batch: 100 });
    const r = workerReliability();
    const measured = r.workers.find((w) => w.id === bad.id)!;
    expect(measured).toMatchObject({ status: 'MEASURED', supports: 30, supportDiscounted: true });
    expect(measured.winRateWhenSupporting!.upper).toBeLessThan(r.sample.baseWinRate!.lower);
    expect(r.workers.find((w) => w.id === steady.id)!.supportDiscounted).toBe(false);
    const mandatoryReliability = r.workers.find(w => w.id === mandatory.id)!;
    expect(mandatoryReliability).toMatchObject({ status: 'MEASURED', supports: 30, supportDiscounted: false });
    expect(mandatoryReliability.winRateWhenSupporting!.upper).toBeLessThan(r.sample.baseWinRate!.lower);
    expect(r.workers.filter((w) => w.supportDiscounted).map((w) => w.id)).toEqual([bad.id]);
    expect(refreshSupportDiscounts(5).workers).toEqual([expect.objectContaining({ workerId: bad.id, workerVersion: bad.version, supports: 30 })]);
    expect(storedSupportDiscounts()).toMatchObject({ computedAt: 5, workers: [{ workerId: bad.id }] });
    expect(() => refreshSupportDiscounts(6, { name: 'engine', holder: 'not-the-leader', acquired_at: 1 } as any)).toThrow();
    expect(storedSupportDiscounts()!.computedAt).toBe(5);
  });

  it('counts only votes of the current worker version and only hash-intact records', () => {
    for (let i = 0; i < 30; i++) trade(i % 2 === 0, [packet(loner, 'OPPOSE', '0.0.0-old')]);
    trade(true, [packet(group[0], 'SUPPORT')]);
    linkClosedTrades(Date.now() + 1);
    const current = workerReliability();
    expect(current.workers.find((w) => w.id === loner.id)).toMatchObject({ status: 'NEEDS_EVIDENCE', votes: 0 });
    expect(current.dependencyGroups.find((g) => g.dependencyGroup === loner.dependencyGroup)).toMatchObject({ status: 'NEEDS_EVIDENCE', votes: 0 });
    const last = get<{ position_id: string }>('SELECT position_id FROM ditas_trade_outcomes ORDER BY closed_at DESC, position_id DESC LIMIT 1')!.position_id;
    run('DROP TRIGGER ditas_trade_outcomes_no_update');
    run('UPDATE ditas_trade_outcomes SET net_pnl=net_pnl+1 WHERE position_id=?', last);
    const r = workerReliability();
    expect(r.sample.verifiedTradesWithEvidence).toBe(30);
    expect(r.workers.find((w) => w.id === group[0].id)!.votes).toBe(0);
  });
});
