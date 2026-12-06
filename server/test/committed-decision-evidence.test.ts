import { seedFixtureApprovalEvidence, seedFixtureEntryEvidence } from './entryFixtures.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { freshDb, seedInstrument, setBook } from './helpers.js';
import { market } from '../src/market/store.js';
import { updateControl } from '../src/core/mode.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { ledger, PAPER_ACCOUNT, openPositions } from '../src/portfolio/ledger.js';
import { submitEntry, queueForApproval, decideApproval, monitorPositions } from '../src/exec/oms.js';
import { all, get, run } from '../src/db/db.js';
import { setCrashHook } from '../src/exec/crashpoint.js';
import type { DecisionReport } from '../src/decision/engine.js';

let instrumentId: string, last: number;
function report(decision: DecisionReport['decision'] = 'PAPER_TRADE'): DecisionReport {
  return { id: 'dec_test', candidateId: 'cand_test', traceId: 'trace_test', createdAt: new Date().toISOString(),
    instrumentId, asset: 'ETHUSDT', market: 'crypto', venue: 'binance', direction: 'LONG',
    strategy: { id: 'trend_pullback', version: '1.0.0' }, entryRef: last, stopLoss: last * 0.97,
    takeProfit: [{ price: last * 1.045, fraction: 1, r: 1.5 }], decision,
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.8, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    opportunity: { score: 80 } } as DecisionReport;
}
describe('durable QCI evidence at canonical OMS boundary', () => {
  beforeEach(() => {
    freshDb(); market.reset(); seedInstrument('BTCUSDT');
    const seeded = seedInstrument('ETHUSDT', { seed: 2 }); instrumentId = seeded.inst.id; last = seeded.last;
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
  });
  it('rejects an uncommitted report, including offline executions, without new orders or fills', () => {
    expect(submitEntry(report(), 'bot')).toEqual({ ok: false, reason: 'QCI_COMMITTED_EVIDENCE_UNVERIFIED' });
    expect(all('SELECT * FROM orders')).toHaveLength(0);
    expect(all('SELECT * FROM fills')).toHaveLength(0);
    expect(openPositions()).toHaveLength(0);
    expect(queueForApproval(report('APPROVED_FOR_USER_CONFIRMATION'))).toBeNull();
  });
  it.each(['missing consensus', 'changed consensus', 'changed decision', 'altered input'] as const)('denies %s before allocating capital', kind => {
    const rep = seedFixtureEntryEvidence(report());
    if (kind === 'missing consensus') run('DELETE FROM consensus_records WHERE id=?', rep.consensus.id);
    if (kind === 'changed consensus') run("UPDATE consensus_records SET record=json_set(record,'$.weighted_support',0.99) WHERE id=?", rep.consensus.id);
    if (kind === 'changed decision') run("UPDATE decisions SET report=json_set(report,'$.stopLoss',1) WHERE id=?", rep.id);
    if (kind === 'altered input') rep.stopLoss *= 0.999;
    expect(submitEntry(rep, 'bot')).toMatchObject({ ok: false, reason: /COMMITTED_EVIDENCE_UNVERIFIED/ });
    expect(all('SELECT * FROM orders')).toHaveLength(0);
    expect(all('SELECT * FROM fills')).toHaveLength(0);
  });
  it('revalidates evidence on approval and does not alter the pending order when unavailable', () => {
    updateControl('owner', { mode: 'APPROVAL' });
    const rep = seedFixtureApprovalEvidence(report('APPROVED_FOR_USER_CONFIRMATION'));
    const id = queueForApproval(rep)!; expect(id).toBeTruthy();
    run('DELETE FROM consensus_records WHERE id=?', rep.consensus.id);
    expect(decideApproval(id, true)).toEqual({ ok: false, reason: 'QCI_COMMITTED_EVIDENCE_UNVERIFIED' });
    expect(get('SELECT status FROM orders WHERE id=?', id)).toEqual({ status: 'PENDING_APPROVAL' });
    expect(all('SELECT * FROM fills')).toHaveLength(0);
  });
  it('rejects an altered persisted approval even when the owner reads that same altered report', () => {
    updateControl('owner', { mode: 'APPROVAL' });
    const rep = seedFixtureApprovalEvidence(report('APPROVED_FOR_USER_CONFIRMATION'));
    const id = queueForApproval(rep)!; expect(id).toBeTruthy();
    run("UPDATE decisions SET report=json_set(report,'$.stopLoss',1) WHERE id=?", rep.id);
    expect(decideApproval(id, true)).toEqual({ ok: false, reason: 'DECISION_COMMITTED_EVIDENCE_UNVERIFIED' });
    expect(all('SELECT * FROM fills')).toHaveLength(0);
  });
  it('rejects a committed legacy approval without sizing and lets its owner cancel it', () => {
    updateControl('owner', { mode: 'APPROVAL' });
    const rep = seedFixtureEntryEvidence(report('APPROVED_FOR_USER_CONFIRMATION'));
    expect(queueForApproval(rep)).toBeNull();
    run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,stop_price,status,purpose,decision_id,created_at,updated_at)
      VALUES ('legacy-approval',?,?,'binance-paper',?,'BUY','MARKET',0,?,'PENDING_APPROVAL','ENTRY',?,?,?)`,
      `entry-${rep.candidateId}`, PAPER_ACCOUNT, instrumentId, rep.stopLoss, rep.id, Date.now(), Date.now());
    expect(decideApproval('legacy-approval', true)).toMatchObject({ ok: false, reason: expect.stringMatching(/^APPROVAL_BOUNDS_UNVERIFIED/) });
    expect(all('SELECT id FROM fills')).toHaveLength(0);
    expect(decideApproval('legacy-approval', false)).toEqual({ ok: true });
  });
  it('rechecks the committed approval after taking the OMS writer lock', () => {
    updateControl('owner', { mode: 'APPROVAL' });
    const rep = seedFixtureApprovalEvidence(report('APPROVED_FOR_USER_CONFIRMATION'));
    const id = queueForApproval(rep)!;
    setCrashHook(point => {
      if (point === 'entry.preTx') run("UPDATE decisions SET report=json_set(report,'$.risk.sizing.maxCost',10000) WHERE id=?", rep.id);
    });
    try {
      expect(decideApproval(id, true)).toEqual({ ok: false, reason: 'DECISION_COMMITTED_EVIDENCE_UNVERIFIED' });
    } finally {
      setCrashHook(null);
    }
    expect(all('SELECT id FROM fills')).toHaveLength(0);
    expect(get('SELECT status FROM orders WHERE id=?', id)).toEqual({ status: 'PENDING_APPROVAL' });
  });
  it('does not require entry evidence to settle an existing protective exit', () => {
    const rep = seedFixtureEntryEvidence(report());
    expect(submitEntry(rep, 'bot').ok).toBe(true);
    run('DELETE FROM consensus_records WHERE id=?', rep.consensus.id);
    setBook(instrumentId, last * 0.96);
    monitorPositions();
    expect(openPositions()).toHaveLength(0);
    expect(all('SELECT * FROM fills')).toHaveLength(2);
  });
});
