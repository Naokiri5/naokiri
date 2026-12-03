import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { commitConsensus } from '../src/qci/committedEvidence.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupOwner } from '../src/api/auth.js';
import { config } from '../src/config.js';
import { verifyAuditChain } from '../src/core/audit.js';
import { updateControl } from '../src/core/mode.js';
import { all, closeDb, get, openDb, inTransaction, run } from '../src/db/db.js';
import { decide, type DecisionReport } from '../src/decision/engine.js';
import { paperChoiceOutcomes } from '../src/ditas/execution.js';
import { memoryEvents, recordOpportunity } from '../src/ditas/memory.js';
import { freezeWorkerContext } from '../src/market/workerContext.js';
import { setCrashHook } from '../src/exec/crashpoint.js';
import { bus } from '../src/core/bus.js';
import { toUnits } from '../src/portfolio/money.js';
import { paperFillEvents, paperSettlementCursor } from '../src/exec/fillEvents.js';
import { monitorPositions, submitEntry, submitPaperBundle } from '../src/exec/oms.js';
import { ScanLedger, type ScanDecisionCheckpoint } from '../src/market/scanLedger.js';
import { buildContext } from '../src/market/scanner.js';
import { market } from '../src/market/store.js';
import { finishDurableClose, openPaperSpotSession, requestPaperSpotClose } from '../src/ops/durableSession.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { EngineView } from '../src/ops/readiness.js';
import { PostgresPaperReconciliation } from '../src/portfolio/postgresReconciliation.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { reconcile, fillEvidenceMismatches } from '../src/portfolio/calendar.js';
import { cashBalance, ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { runConsensus } from '../src/qci/coordinator.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import type { Candidate } from '../src/workers/types.js';
import { PGlite } from '@electric-sql/pglite';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot } from '../src/ops/postgresMigration.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint, setBook } from './helpers.js';

// Fixture setup only: on a file-backed WAL database one fsync can exceed the 250 ms QCI commit
// budget on a loaded CI runner. Production then discards that evidence and the next pass commits
// fresh evidence; model that with a new id. The budget itself is asserted in qci.test.ts.
function commitFixtureConsensus(consensus: Parameters<typeof commitConsensus>[0]) {
  for (let attempt = 1; ; attempt++) {
    try {
      return commitConsensus(attempt === 1 ? consensus : { ...consensus, consensus_id: `${consensus.consensus_id}_retry${attempt}` }, []);
    } catch (error) {
      const late = (error as Error).message === 'QCI_EVIDENCE_NOT_DURABLY_COMMITTED' &&
        ((error as Error).cause as Error | undefined)?.message === 'QCI_COMMIT_BUDGET_EXCEEDED';
      if (!late || attempt >= 3) throw error;
    }
  }
}

async function eligibleDecision(instrument: ReturnType<typeof seedInstrument>, checkpoint?: ScanDecisionCheckpoint, source?: DecisionReport['source']) {
  const { inst, last } = instrument;
  const candidate: Candidate = {
    id: `paper-flow-${inst.symbol}`, traceId: `paper-flow-trace-${inst.symbol}`, eventId: `paper-flow-event-${inst.symbol}`,
    instrumentId: inst.id, symbol: inst.symbol, base: inst.base, market: 'crypto', venue: 'binance',
    strategyId: 'trend_pullback', strategyVersion: '1.0.0', interval: '1h', regime: 'TREND_UP', createdAt: Date.now(),
    signal: {
      direction: 'long', entryRef: last, stop: last * 0.95, targets: [{ r: 2, fraction: 1 }],
      maxHoldBars: 48, trailAfterR: 1, trigger: 'fixture entry', invalidation: 'stop hit', reasons: ['fixture signal'],
    },
  };
  const captured = buildContext(candidate);
  const proposal = recordOpportunity({ kind: 'PROPOSAL', instrumentId: inst.id, strategyId: candidate.strategyId,
    dedupeKey: 'proposal:' + candidate.id, reason: 'synthetic fixture proposal', candidate, ctx: captured });
  const context = freezeWorkerContext({ ...captured, memorySnapshotId: proposal.snapshotId! });
  const observed = await runConsensus(context);
  const favorable = {
    ...observed,
    state: 'STRONG_CONSENSUS' as const,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    weighted_opposition: 0,
    domains: observed.domains.map(domain => ({ ...domain, score: 1, support: 1, oppose: 0, abstain: 0 })),
    consensus_id: observed.consensus_id + '_fixture',
  };
  favorable.commit_receipt = commitFixtureConsensus(favorable);
  const report = decide(candidate, context, favorable, { trades: 100, expectancyR: 0.2 }, 0, source, checkpoint);
  expect(report).toMatchObject({ decision: 'PAPER_TRADE', risk: { decision: 'ALLOW' } });
  return report;
}

let dbDir: string | undefined;
afterEach(() => {
  vi.useRealTimers();
  closeDb();
  market.reset();
  if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  dbDir = undefined;
});

describe('BrainOS spot paper evidence flow', () => {
  it('persists the automated scan checkpoint in the real decision and immutable memory report, but never on manual analysis', async () => {
    const start = Date.UTC(2026, 10, 24, 1);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    freshDb();
    market.reset();
    seedInstrument('BTCUSDT');
    const asset = seedInstrument('ETHUSDT');
    const manualAsset = seedInstrument('SOLUSDT');
    acceptPolicy('owner', DEFAULT_POLICY);
    updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const candleT = market.deep.get(asset.inst.id)!.engines['1h'].last!.t;
    const checkpoint = new ScanLedger().checkpoint(`${asset.inst.id}:trend_pullback:${candleT}`, paperSettlementCursor(), candleT + 7_200_000);
    const automated = await eligibleDecision(asset, checkpoint);
    expect(automated.scanCheckpoint).toEqual(checkpoint);
    expect(JSON.parse(get<{report: string}>('SELECT report FROM decisions WHERE id=?', automated.id)!.report).scanCheckpoint).toEqual(checkpoint);
    expect(memoryEvents().find(event => event.decisionId === automated.id)?.payload).toMatchObject({ report: { scanCheckpoint: checkpoint } });

    const manual = await eligibleDecision(manualAsset, checkpoint, 'MANUAL');
    expect(manual.source).toBe('MANUAL');
    expect(manual.scanCheckpoint).toBeUndefined();
    const stored = JSON.parse(get<{report: string}>('SELECT report FROM decisions WHERE id=?', manual.id)!.report);
    expect(stored.source).toBe('MANUAL');
    expect(stored.scanCheckpoint).toBeUndefined();
  });

  it.each(['memory', 'wal-reopen'])('reconciles a fenced decision through its entry and protective exit while a close drains (%s)', async storage => {
    const start = Date.UTC(2026, 10, 24, 1);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start - 1_000);
    if (storage === 'wal-reopen') dbDir = mkdtempSync(join(tmpdir(), 'mia-paper-flow-'));
    const file = dbDir ? join(dbDir, 'mia.sqlite') : ':memory:';
    freshDb(true, file);
    market.reset();
    seedInstrument('BTCUSDT');
    const asset = seedInstrument('ETHUSDT');
    const nextAsset = seedInstrument('SOLUSDT');
    const initialCash = 10_000;
    setupOwner('paper flow fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY);
    updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', initialCash);
    const fence = acquireOrRenewLease('engine', 'paper-flow-fixture', 60_000)!;
    const engine: EngineView = {
      running: true, role: 'LEADER', startedAt: start - 1_000,
      lastTickerAt: start, lastScanAt: start, lastMonitorAt: start, monitorFailing: false,
    };

    vi.setSystemTime(start);
    seedProtectionCheckpoint(fence);
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', Date.now(), fence);
    const offline = config.offline;
    let session: ReturnType<typeof openPaperSpotSession>;
    try {
      // Exercise the production opener without calling network services or changing the test sign-in mode.
      config.offline = false;
      session = openPaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 24 }, start);
      expect(session).toMatchObject({ state: 'RUNNING', environment: 'PAPER', mind: 'SPOT_PAPER' });
    } finally {
      config.offline = offline;
    }

    vi.setSystemTime(start + 1_000);
    const decision = await eligibleDecision(asset);
    const nextDecision = await eligibleDecision(nextAsset);
    expect(get('SELECT decision, candidate_id FROM decisions WHERE id=?', decision.id))
      .toEqual({ decision: 'PAPER_TRADE', candidate_id: decision.candidateId });
    const snapshotId = memoryEvents().find(event => event.decisionId === decision.id)?.snapshotId;
    expect(snapshotId).toMatch(/^snap_[a-f0-9]{64}$/);

    const entry = submitEntry(decision, 'bot', undefined, fence);
    expect(entry).toMatchObject({ ok: true, orderId: expect.any(String), positionId: expect.any(String) });
    const position = openPositions()[0];
    expect(position).toMatchObject({ id: entry.positionId, decision_id: decision.id, stop_price: decision.stopLoss });
    expect(get('SELECT status, stop_price FROM orders WHERE position_id=? AND purpose=?', position.id, 'PROTECTIVE_STOP'))
      .toEqual({ status: 'ACTIVE', stop_price: decision.stopLoss });

    if (storage === 'wal-reopen') {
      const cashAfterEntry = cashBalance();
      closeDb();
      openDb(file);
      expect(cashBalance()).toBe(cashAfterEntry);
      expect(openPositions()).toMatchObject([{ id: position.id, stop_price: decision.stopLoss }]);
      expect(get('SELECT status FROM orders WHERE position_id=? AND purpose=?', position.id, 'PROTECTIVE_STOP'))
        .toEqual({ status: 'ACTIVE' });
    }

    vi.setSystemTime(start + 2_000);
    expect(requestPaperSpotClose()).toMatchObject({ state: 'CLOSING_DRAINING_ENTRIES' });
    expect(submitEntry(nextDecision, 'bot', undefined, fence)).toMatchObject({ ok: false, reason: 'SESSION_NOT_RUNNING' });
    expect(get('SELECT id FROM orders WHERE decision_id=?', nextDecision.id)).toBeUndefined();
    expect(() => finishDurableClose(undefined, fence)).toThrow('SESSION_DRAIN_RECONCILIATION_INCOMPLETE');

    vi.setSystemTime(start + 3_000);
    setBook(asset.inst.id, asset.last * 0.94);
    monitorPositions(undefined, fence);
    expect(openPositions()).toHaveLength(0);
    // Cash and closed PnL still reconcile, but incomplete fill evidence cannot certify a drain.
    run('UPDATE fills SET fee=fee+1 WHERE order_id=?', entry.orderId!);
    expect(reconcile().ok).toBe(true);
    expect(() => finishDurableClose(undefined, fence)).toThrow('SESSION_DRAIN_RECONCILIATION_INCOMPLETE');
    run('UPDATE fills SET fee=fee-1 WHERE order_id=?', entry.orderId!);
    expect(finishDurableClose(undefined, fence)).toMatchObject({ state: 'CLOSED', closed_at: start + 3_000 });
    expect(get('SELECT status FROM orders WHERE position_id=? AND purpose=?', position.id, 'PROTECTIVE_STOP'))
      .toEqual({ status: 'CANCELLED' });

    const fills = all<{ id: string; order_id: string; qty: number; price: number; fee: number; purpose: string }>(
      'SELECT f.*, o.purpose FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=? ORDER BY f.ts', position.id,
    );
    expect(fills).toMatchObject([{ order_id: entry.orderId, purpose: 'ENTRY' }, { purpose: 'EXIT_STOP' }]);
    const [buy, sell] = fills;
    expect(sell.qty).toBe(buy.qty);
    const netPnl = sell.price * sell.qty - buy.price * buy.qty - buy.fee - sell.fee;
    expect(reconcile()).toMatchObject({ ok: true, closedPositions: 1 });
    // Cash is exact 1e-8 units rounded per ledger row, so it differs from the unrounded float by up to a few units.
    expect(cashBalance()).toBeCloseTo(initialCash + netPnl, 7);
    const outcomes = paperChoiceOutcomes([decision.id, nextDecision.id]);
    expect(outcomes).toMatchObject([{ decisionId: decision.id, positionId: position.id, status: 'CLOSED' }]);
    expect(outcomes[0].netPnl).toBeCloseTo(netPnl, 8);

    const sharedEvidence = {
      eventType: 'fill.recorded.v1', traceId: decision.traceId, correlationId: position.id,
      snapshotId, accountId: PAPER_ACCOUNT, environment: 'PAPER',
    };
    const buyEvent = paperFillEvents(0, 1);
    const sellEvent = paperFillEvents(buyEvent.nextAfter, 1);
    expect(buyEvent.events).toMatchObject([{ ...sharedEvidence, eventId: buy.id, causationId: buy.order_id,
      payload: { side: 'BUY', decisionId: decision.id, orderId: buy.order_id, closed: false,
        sessionEvidence: { sessionId: session.session_id, sessionVersion: session.version, fencingEpoch: session.fence_epoch } } }]);
    expect(sellEvent.events).toMatchObject([{ ...sharedEvidence, eventId: sell.id, causationId: sell.order_id,
      payload: { side: 'SELL', decisionId: decision.id, orderId: sell.order_id, closed: true } }]);
    expect(paperFillEvents(sellEvent.nextAfter, 1).events).toHaveLength(0);
    expect(verifyAuditChain().ok).toBe(true);
    if (storage === 'wal-reopen') {
      const finalCash = cashBalance();
      closeDb();
      openDb(file);
      expect(openPositions()).toHaveLength(0);
      monitorPositions(undefined, fence);
      expect(cashBalance()).toBe(finalCash);
      expect(all('SELECT f.id FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=?', position.id)).toHaveLength(2);
      expect(verifyAuditChain().ok).toBe(true);
    }
  });
});


describe('Atomic PAPER bundle execution through the canonical OMS', () => {
  async function fixture(fenced = false) {
    const now = Date.UTC(2026, 10, 25, 1);
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now);
    dbDir = mkdtempSync(join(tmpdir(), 'mia-bundle-'));
    const file = join(dbDir, 'mia.sqlite');
    freshDb(true, file); market.reset();
    seedInstrument('BTCUSDT');
    const assets = [seedInstrument('ETHUSDT', { seed: 2 }), seedInstrument('SOLUSDT', { seed: 4 })];
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    let fence: ReturnType<typeof acquireOrRenewLease> = null;
    if (fenced) {
      setupOwner('paper bundle fixture passphrase');
      // The owner setup may change control; establish PAPER before opening the session.
      updateControl('owner', { mode: 'PAPER' });
      fence = acquireOrRenewLease('engine', 'bundle-fixture', 60_000)!;
      seedProtectionCheckpoint(fence);
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', Date.now(), fence);
      const engine: EngineView = { running: true, role: 'LEADER', startedAt: now - 1000,
        lastTickerAt: now, lastScanAt: now, lastMonitorAt: now, monitorFailing: false };
      const offline = config.offline;
      try {
        config.offline = false;
        expect(openPaperSpotSession(engine, fence, { capitalCeiling: 5000, durationHours: 24 }, now))
          .toMatchObject({ state: 'RUNNING' });
      } finally { config.offline = offline; }
    }
    const decisions = [];
    for (const asset of assets) {
      const candle = market.deep.get(asset.inst.id)!.engines['1h'].last!.t;
      decisions.push(await eligibleDecision(asset, new ScanLedger().checkpoint(
        `${asset.inst.id}:trend_pullback:${candle}`, paperSettlementCursor(), now + 60_000,
      )));
    }
    const plan = { thesisId: 'fixture-thesis', decisionIds: decisions.map(d => d.id), capitalUnits: toUnits(1800),
      riskUnits: toUnits(1000), expiresAt: now + 30_000 };
    return { now, assets, decisions, plan, file, fence };
  }

  it('atomically settles both legs, never multiplies the per-trade budget, and replays after WAL reopen', async () => {
    const { plan, file, assets, decisions } = await fixture();
    const events: boolean[] = [];
    const observe = () => events.push(inTransaction());
    bus.on('order', observe);
    let result: ReturnType<typeof submitPaperBundle>;
    try { result = submitPaperBundle(plan); } finally { bus.off('order', observe); }
    expect(result).toMatchObject({ ok: true, replayed: false });
    if (!result.ok) throw new Error(result.reason);
    const receipt = result.receipt;
    expect(events).toEqual([false, false]);
    expect(receipt.riskUnits).toBe(toUnits(50));
    expect(receipt.plannedLossUnits).toBeLessThanOrEqual(toUnits(50));
    expect(receipt.costUnits).toBeLessThanOrEqual(plan.capitalUnits);
    expect(toUnits(10000) - toUnits(cashBalance())).toBe(receipt.costUnits);
    expect(openPositions()).toHaveLength(2);
    expect(all("SELECT id FROM orders WHERE purpose='PROTECTIVE_STOP' AND status='ACTIVE'")).toHaveLength(2);
    expect(reconcile().ok).toBe(true);
    expect(verifyAuditChain().ok).toBe(true);
    expect(paperFillEvents(0, 10).events).toHaveLength(2);
    expect(all("SELECT * FROM paper_bundle_legs")).toHaveLength(2);
    closeDb(); openDb(file);
    expect(submitPaperBundle(plan)).toEqual({ ok: true, replayed: true, receipt });
    expect(submitPaperBundle({ ...plan, capitalUnits: plan.capitalUnits - 1 })).toMatchObject({ ok: false, reason: 'BUNDLE_INTENT_CONFLICT' });
    expect(submitPaperBundle({ ...plan, thesisId: 'changed-thesis' })).toMatchObject({ ok: false });
    expect(submitEntry(decisions[0], 'bot')).toMatchObject({ ok: false });
    expect(openPositions()).toHaveLength(2);
    // Bundle receipts never replace existing REFLEX and canonical settlement.
    for (const a of assets) setBook(a.inst.id, a.last * 0.93);
    monitorPositions();
    expect(openPositions()).toHaveLength(0);
    expect(reconcile().ok).toBe(true);
    expect(submitPaperBundle(plan)).toEqual({ ok: true, replayed: true, receipt });
    expect(paperFillEvents(0, 10).events).toHaveLength(4);
  });

  it('rolls back both legs and all fill/receipt/publication evidence when a later leg fails', async () => {
    const { plan, assets } = await fixture();
    let firstWritten = false;
    const events: unknown[] = [];
    const observe = (value: unknown) => events.push(value);
    bus.on('order', observe);
    setCrashHook(point => {
      if (point === 'entry.precommit' && !firstWritten) {
        firstWritten = true;
        const book = market.deep.get(assets[1].inst.id)!.book!;
        book.bids = [[book.bids[0][0], 0.0001]];
      }
    });
    try { expect(submitPaperBundle(plan)).toMatchObject({ ok: false }); }
    finally { setCrashHook(null); bus.off('order', observe); }
    expect(firstWritten).toBe(true);
    expect(events).toHaveLength(0);
    expect(cashBalance()).toBe(10000);
    expect(openPositions()).toHaveLength(0);
    expect(all('SELECT * FROM orders')).toHaveLength(0);
    expect(all('SELECT * FROM paper_bundle_receipts')).toHaveLength(0);
    expect(paperFillEvents(0, 10).events).toHaveLength(0);
    expect(reconcile().ok).toBe(true);
  });

  it('rolls back every financial write on crash before commit, but preserves retry receipt after commit', async () => {
    const { plan } = await fixture();
    let count = 0;
    setCrashHook(point => { if (point === 'entry.fill' && ++count === 2) throw new Error('fixture power loss'); });
    try { expect(() => submitPaperBundle(plan)).toThrow('fixture power loss'); }
    finally { setCrashHook(null); }
    expect(cashBalance()).toBe(10000);
    expect(all('SELECT * FROM orders')).toHaveLength(0);
    expect(all('SELECT * FROM paper_bundle_receipts')).toHaveLength(0);
    setCrashHook(point => { if (point === 'entry.committed') throw new Error('fixture lost acknowledgement'); });
    try { expect(() => submitPaperBundle(plan)).toThrow('fixture lost acknowledgement'); }
    finally { setCrashHook(null); }
    expect(submitPaperBundle(plan)).toMatchObject({ ok: true, replayed: true });
    expect(openPositions()).toHaveLength(2);
    expect(reconcile().ok).toBe(true);
  });

  it('requires the incumbent engine fence and active mandate for online PAPER bundles', async () => {
    const { plan, fence, decisions } = await fixture(true);
    const offline = config.offline;
    try {
      config.offline = false;
      expect(submitPaperBundle(plan)).toMatchObject({ ok: false, reason: 'BUNDLE_PAPER_AUTHORITY_REQUIRED' });
      run("UPDATE brainos_lane_checkpoints SET state='FAILED' WHERE lane='protection'");
      expect(submitEntry(decisions[0], 'bot', undefined, fence!))
        .toMatchObject({ ok: false, reason: 'SESSION_PROTECTION_UNVERIFIED' });
      expect(submitPaperBundle(plan, fence!)).toMatchObject({ ok: false, reason: 'SESSION_PROTECTION_UNVERIFIED' });
      expect(all('SELECT id FROM orders')).toHaveLength(0);
      expect(cashBalance()).toBe(10_000);
      seedProtectionCheckpoint(fence!);
      expect(submitPaperBundle(plan, fence!)).toMatchObject({ ok: true, replayed: false });
    } finally { config.offline = offline; }
    expect(openPositions()).toHaveLength(2);
    expect(reconcile().ok).toBe(true);
  });

  it('fails receipt replay on changed canonical settlement evidence without spending again', async () => {
    const { plan } = await fixture();
    const result = submitPaperBundle(plan);
    if (!result.ok) throw new Error(result.reason);
    const before = cashBalance();
    run('UPDATE fills SET fee=fee+1 WHERE order_id=?', result.receipt.legs[0].orderId);
    expect(() => submitPaperBundle(plan)).toThrow('BUNDLE_RECEIPT_INTEGRITY');
    expect(cashBalance()).toBe(before);
    expect(openPositions()).toHaveLength(2);
  });

  it('preserves actual bundle receipts, exact costs and immutable links in an isolated PostgreSQL rehearsal', async () => {
    const { plan, now } = await fixture();
    const result = submitPaperBundle(plan);
    if (!result.ok) throw new Error(result.reason);
    const key = Buffer.alloc(32, 31), evidence = Buffer.alloc(32, 33);
    const backup = createBackup({ dir: dbDir!, key, nowTs: now });
    const stage = join(dbDir!, 'stage');
    stageBackupRestore(join(dbDir!, backup.file), stage, key, evidence);
    const pg = new PGlite();
    try {
      const query = async (sql: string, params: unknown[] = []) => (await pg.query<Record<string, unknown>>(sql, params)).rows;
      const schema = 'mia_rehearsal_bundle';
      const migrated = await importPostgresSnapshot(stage, schema, query);
      expect(migrated).toMatchObject({ sourceSchema: 18, destinationVerified: true, productionReady: false });
      expect(await query(`SELECT cost_units::text AS cost, planned_loss_units::text AS loss FROM ${schema}.paper_bundle_receipts`))
        .toEqual([{ cost: String(result.receipt.costUnits), loss: String(result.receipt.plannedLossUnits) }]);
      const linked = await query(`SELECT l.order_id AS "orderId",l.position_id AS "positionId"
        FROM ${schema}.paper_bundle_legs l JOIN ${schema}.orders o ON o.id=l.order_id JOIN ${schema}.positions p ON p.id=l.position_id
        WHERE p.id=o.position_id ORDER BY ordinal`);
      expect(linked).toEqual(result.receipt.legs.map(l => ({ orderId: l.orderId, positionId: l.positionId })));
      const reconciliation = new PostgresPaperReconciliation(new PostgresRehearsalSession(query, schema));
      expect(await reconciliation.check()).toMatchObject({ ok: true, ledger: reconcile(), fillEvidenceMismatches: fillEvidenceMismatches() });
      // The canonical active stop is required even when the financial sums reconcile.
      const positionId = result.receipt.legs[0].positionId;
      await query(`UPDATE ${schema}.orders SET status='CANCELLED' WHERE position_id=$1 AND status='ACTIVE'`, [positionId]);
      expect(await reconciliation.check()).toMatchObject({ ok:false, ledger:{ok:true}, fillEvidenceMismatches:0, missingProtection:1 });
      await query(`UPDATE ${schema}.orders SET status='ACTIVE' WHERE position_id=$1 AND purpose='PROTECTIVE_STOP'`, [positionId]);
      await query(`UPDATE ${schema}.orders SET status='SUBMITTED' WHERE position_id=$1 AND status='ACTIVE'`, [positionId]);
      expect(await reconciliation.check()).toMatchObject({ ok:false, ledger:{ok:true}, unresolvedOrders:1, missingProtection:1 });
      await query(`UPDATE ${schema}.orders SET status='ACTIVE' WHERE position_id=$1 AND purpose='PROTECTIVE_STOP'`, [positionId]);
      expect(await reconciliation.check()).toMatchObject({ ok:true, unresolvedOrders:0, missingProtection:0 });
      await query(`UPDATE ${schema}.positions SET qty=qty/2 WHERE id=$1`, [result.receipt.legs[0].positionId]);
      await query(`UPDATE ${schema}.orders SET qty=qty/2 WHERE position_id=$1 AND status='ACTIVE'`, [result.receipt.legs[0].positionId]);
      expect(await reconciliation.check()).toMatchObject({ ok:false, ledger:{ok:true}, fillEvidenceMismatches:1 });
      await query(`UPDATE ${schema}.positions SET qty=qty*2 WHERE id=$1`, [result.receipt.legs[0].positionId]);
      await query(`UPDATE ${schema}.orders SET qty=qty*2 WHERE position_id=$1 AND status='ACTIVE'`, [result.receipt.legs[0].positionId]);
      expect(await reconciliation.check()).toMatchObject({ ok:true, fillEvidenceMismatches:0 });
      await query(`UPDATE ${schema}.ledger_entries SET amount=amount-1,amount_units=amount_units-100000000
        WHERE ref=$1 AND kind='BUY'`, [result.receipt.legs[0].orderId]);
      expect(await reconciliation.check()).toMatchObject({ ok:false, ledger:{ok:true}, fillEvidenceMismatches:1 });
      await query(`UPDATE ${schema}.ledger_entries SET amount=amount+1,amount_units=amount_units+100000000
        WHERE ref=$1 AND kind='BUY'`, [result.receipt.legs[0].orderId]);
      expect(await reconciliation.check()).toMatchObject({ ok:true, fillEvidenceMismatches:0 });
      await query(`UPDATE ${schema}.fills SET fee=fee+1 WHERE order_id=$1`, [result.receipt.legs[0].orderId]);
      expect(await reconciliation.check()).toMatchObject({ ok: false, fillEvidenceMismatches: 1 });
      await query(`UPDATE ${schema}.ledger_entries SET amount_units=amount_units+100 WHERE ref=$1 AND kind='BUY'`, [result.receipt.legs[0].orderId]);
      expect(await reconciliation.check()).toMatchObject({ ok:false, ledger: { ok:false, unitsDivergence:1 } });
      await expect(query(`DELETE FROM ${schema}.paper_bundle_legs`)).rejects.toThrow(/immutable/);
    } finally { await pg.close(); }
  }, 60_000);

  it('refuses to commit if the market or evidence expires while a bundle is being prepared', async () => {
    const { plan, now } = await fixture();
    let advanced = false;
    setCrashHook(point => {
      if (point === 'entry.precommit' && !advanced) {
        advanced = true;
        vi.setSystemTime(now + 31_000);
      }
    });
    try { expect(submitPaperBundle(plan)).toMatchObject({ ok: false }); }
    finally { setCrashHook(null); }
    expect(advanced).toBe(true);
    expect(cashBalance()).toBe(10000);
    expect(all('SELECT * FROM orders')).toHaveLength(0);
  });

  it('rejects expired, replay-mutated, approval-mode and unpersisted intent without spending', async () => {
    const { plan, now, decisions } = await fixture();
    expect(submitPaperBundle({ ...plan, decisionIds: [decisions[0].id, decisions[0].id] })).toMatchObject({ ok: false, reason: 'INVALID_BUNDLE_INTENT' });
    expect(submitPaperBundle({ ...plan, decisionIds: [decisions[0].id, 'missing-id'] })).toMatchObject({ ok: false, reason: 'BUNDLE_DECISION_INVALID_OR_EXPIRED' });
    expect(submitPaperBundle({ ...plan, expiresAt: now })).toMatchObject({ ok: false, reason: 'BUNDLE_EXPIRED' });
    updateControl('owner', { mode: 'APPROVAL' });
    expect(submitPaperBundle(plan)).toMatchObject({ ok: false, reason: 'BUNDLE_PAPER_AUTHORITY_REQUIRED' });
    updateControl('owner', { mode: 'PAPER' });
    const altered = { ...decisions[1], source: 'MANUAL' };
    run("UPDATE decisions SET report=? WHERE id=?", JSON.stringify(altered), altered.id);
    expect(submitPaperBundle(plan)).toMatchObject({ ok: false, reason: 'BUNDLE_DECISION_INVALID_OR_EXPIRED' });
    expect(cashBalance()).toBe(10000);
    expect(all('SELECT * FROM orders')).toHaveLength(0);
  });
});
