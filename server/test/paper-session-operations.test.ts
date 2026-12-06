import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupOwner } from '../src/api/auth.js';
import { config } from '../src/config.js';
import { audit } from '../src/core/audit.js';
import { auditRecord } from '../src/core/auditRecord.js';
import { updateControl } from '../src/core/mode.js';
import * as db from '../src/db/db.js';
import { all, closeDb, get, getDb, J, run } from '../src/db/db.js';
import { decisionEvidenceHash } from '../src/decision/commitment.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { executeExit } from '../src/exec/oms.js';
import { PAPER_FILL_TOPIC } from '../src/exec/fillEvents.js';
import { payloadHash } from '../src/fabric/contracts.js';
import { market } from '../src/market/store.js';
import { authorizePaperSpotSession, finishDurableClose, requestPaperSpotClose } from '../src/ops/durableSession.js';
import { claimLaneCheckpoint, finishLaneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { acquireOrRenewLease, releaseLease, type LeaseFence } from '../src/ops/lease.js';
import { paperSpotSessionView } from '../src/ops/paperSpotSessionView.js';
import { staleAfter, type EngineView } from '../src/ops/readiness.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { fetchProvider, provider, registerProvider } from '../src/providers/http.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { submitFixtureEntry } from './entryFixtures.js';

const NOW = Date.UTC(2026, 11, 6, 1);
const HOST = 'operations-fixture';
const engine: EngineView = { running: true, role: 'LEADER', instanceId: HOST, startedAt: NOW - 1_000,
  lastTickerAt: NOW, lastScanAt: NOW, lastMonitorAt: NOW, monitorFailing: false };
const accountTables = ['brainos_sessions', 'brainos_session_events', 'brainos_lane_checkpoints', 'orders',
  'fills', 'positions', 'ledger_entries', 'audit_log'];
const accountState = () => accountTables.map(table => all(`SELECT * FROM ${table}`));

describe('PAPER dashboard operating evidence', () => {
  const offline = config.offline;
  beforeEach(() => {
    freshDb();
    market.reset();
    config.offline = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW - 1_000);
    setupOwner('operating evidence fixture');
    acceptPolicy('owner', DEFAULT_POLICY);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 5_000);
    updateControl('owner', { mode: 'PAPER' });
    registerProvider({ id: 'binance', name: 'Binance', sourceClass: 'cex', markets: ['crypto'],
      license: 'test fixture', realtime: 'REALTIME', requiresCredentials: false });
  });
  afterEach(() => { config.offline = offline; vi.restoreAllMocks(); vi.useRealTimers(); closeDb(); market.reset(); });

  function fixture() {
    const fence = acquireOrRenewLease('engine', HOST, 1_800_000)!;
    vi.setSystemTime(NOW);
    seedProtectionCheckpoint(fence);
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', NOW, fence);
    const session = authorizePaperSpotSession(engine, fence,
      { capitalCeiling: 1_000, durationHours: 1, authorizedBy: 'owner:passphrase' });
    return { fence, session };
  }

  function trade(fence: LeaseFence, name = 'one') {
    seedInstrument('BTCUSDT', { nowTs: Date.now() });
    const { inst, last } = seedInstrument('ETHUSDT', { nowTs: Date.now() });
    const report: DecisionReport = { id: `decision-${name}`, candidateId: `candidate-${name}`, traceId: `trace-${name}`,
      createdAt: new Date().toISOString(), instrumentId: inst.id, asset: inst.symbol, market: 'crypto', venue: 'binance',
      direction: 'LONG', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
      reason: 'Synthetic test evidence', supportingEvidence: [], opposingEvidence: [],
      entryCondition: 'Synthetic fixture', invalidation: 'Fixture stop', entryRef: last, stopLoss: last * 0.97,
      positionSize: null, expectedCosts: { feesUsd: null, spreadBps: null, slippageBps: null, costR: null, funding: 'N/A (spot)' },
      riskAssessment: [], missingInformation: [],
      dataFreshness: { quoteAgeMs: 0, candleAgeMs: 0, bookAgeMs: 0, status: 'OK' },
      takeProfit: [{ price: last * 1.045, fraction: 1, r: 1.5 }],
      consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1,
        expiresAt: new Date(Date.now() + 60_000).toISOString() },
      decision: 'PAPER_TRADE', finalDecision: 'ENTER', opportunity: { score: 70, version: 'fixture', factors: [], missing: [] },
      risk: null, steps: [], indicators: [], disclaimer: 'Synthetic test fixture; not market evidence.',
    };
    const entry = submitFixtureEntry(report, 'bot', undefined, fence);
    expect(entry).toMatchObject({ ok: true });
    return { report, entry, position: openPositions().find(position => position.id === entry.positionId)! };
  }

  function rewriteLatestFill(mutate: (event: Record<string, unknown>) => void) {
    const row = get<{ id: number; ts: number; prev_hash: string | null; detail: string }>(
      'SELECT id,ts,prev_hash,detail FROM audit_log WHERE action=? ORDER BY id DESC LIMIT 1', PAPER_FILL_TOPIC)!;
    const event = JSON.parse(row.detail) as Record<string, unknown>;
    mutate(event);
    const next = auditRecord(row.prev_hash, row.ts, 'oms', PAPER_FILL_TOPIC, event);
    run('UPDATE audit_log SET detail=?,hash=? WHERE id=?', next.detail, next.hash, row.id);
    // Make any following rows retain valid local predecessor links; this isolates the event-level defect.
    let previous = next.hash;
    for (const later of all<{ id: number; ts: number; actor: string; action: string; detail: string | null }>(
      'SELECT id,ts,actor,action,detail FROM audit_log WHERE id>? ORDER BY id', row.id)) {
      const rewritten = auditRecord(previous, later.ts, later.actor, later.action,
        later.detail === null ? undefined : JSON.parse(later.detail));
      run('UPDATE audit_log SET prev_hash=?,hash=? WHERE id=?', rewritten.prev_hash, rewritten.hash, later.id);
      previous = rewritten.hash;
    }
  }

  it('returns current operating evidence with explicit scopes and no financial or runtime writes', () => {
    fixture();
    const before = accountState();
    expect(paperSpotSessionView(engine, NOW).snapshot).toMatchObject({ operations: {
      schemaVersion: 'mia.paper-session.operations.v1', observedAt: NOW,
      source: { scope: 'THIS_PROCESS_HTTP', status: 'UNAVAILABLE', lastResponseAt: null },
      scanner: { scope: 'CURRENT_ENGINE_GENERATION', status: 'UNVERIFIED', completedAt: null },
      latestDecision: { scope: 'RECENT_RECORDED_DECISION', status: 'UNAVAILABLE', record: null },
      execution: { scope: 'CURRENT_AUTHORIZATION', status: 'NO_MATCHING_RECORD', records: [],
        window: { maxRows: 256, recordLimit: 12 } },
    } });
    expect(accountState()).toEqual(before);
    expect(getDb().prepare('PRAGMA query_only').get()).toEqual({ query_only: 0 });
  });

  it('distinguishes a completed persisted scan from a stalled or failed attempt', () => {
    const { fence } = fixture();
    const claim = claimLaneCheckpoint('scan', fence)!;
    expect(paperSpotSessionView(engine, NOW).snapshot).toMatchObject({ operations: {
      scanner: { status: 'RUNNING', attempt: 1, startedAt: NOW, completedAt: null },
    } });
    vi.setSystemTime(NOW + 10);
    finishLaneCheckpoint(claim, 'COMPLETED');
    expect(paperSpotSessionView(engine, NOW + 10).snapshot).toMatchObject({ operations: {
      scanner: { status: 'COMPLETED', completedAt: NOW + 10, expiresAt: NOW + staleAfter().scanMs + 1 },
    } });
    expect(paperSpotSessionView(engine, NOW + staleAfter().scanMs + 1).snapshot).toMatchObject({ operations: {
      scanner: { status: 'STALE', completedAt: NOW + 10 },
    } });
    const retry = claimLaneCheckpoint('scan', fence)!;
    finishLaneCheckpoint(retry, 'FAILED');
    expect(paperSpotSessionView(engine, NOW + 10).snapshot).toMatchObject({ operations: {
      scanner: { status: 'FAILED', attempt: 2, completedAt: null },
    } });
  });

  it('expires source observations and never treats an HTTP success as market or execution qualification', () => {
    fixture();
    const source = provider('binance')!;
    Object.assign(source, { status: 'LIVE', lastOkAt: NOW, okCount: 1 });
    const observed = paperSpotSessionView(engine, NOW).snapshot.operations!.source;
    expect(observed).toMatchObject({ status: 'OBSERVED', scope: 'THIS_PROCESS_HTTP', lastResponseAt: NOW,
      expiresAt: NOW + staleAfter().tickerMs + 1 });
    expect(observed.reason).toContain('checked separately');
    expect(paperSpotSessionView(engine, observed.expiresAt!).snapshot.operations!.source.status).toBe('STALE');
    source.lastErrorAt = NOW + 1;
    source.status = 'DEGRADED';
    expect(paperSpotSessionView(engine, NOW + 1).snapshot.operations!.source.status).toBe('FAILED');
    source.status = 'LIVE'; source.lastErrorAt = null; source.lastOkAt = NOW + 1;
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.source.status).toBe('UNAVAILABLE');
    config.offline = true;
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.source.status).toBe('DISABLED');
  });

  it('describes a reachable 404 as a transport response, not a successful market-data request', async () => {
    fixture();
    const source = provider('binance')!;
    Object.assign(source, { status: 'LIVE', lastOkAt: NOW - 10, okCount: 1, hosts: ['api.binance.com'] });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
    await expect(fetchProvider('binance', 'https://api.binance.com/fixture-missing')).rejects.toThrow('HTTP 404');
    expect(source.okCount).toBe(1);
    const observed = paperSpotSessionView(engine, NOW).snapshot.operations!.source;
    expect(observed).toMatchObject({ status: 'OBSERVED', lastResponseAt: NOW });
    expect(observed.reason).toContain('resource-level miss');
    expect(observed.reason).not.toContain('success');
  });

  it('refuses predecessor or future-dated scanner checkpoints despite a healthy local heartbeat', () => {
    const { fence } = fixture();
    const claim = claimLaneCheckpoint('scan', fence)!;
    finishLaneCheckpoint(claim, 'COMPLETED');
    run("UPDATE brainos_lane_checkpoints SET finished_at=? WHERE lane='scan'", NOW + 1);
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.scanner.status).toBe('UNVERIFIED');
    run("UPDATE brainos_lane_checkpoints SET finished_at=? WHERE lane='scan'", NOW);
    releaseLease('engine', HOST, fence.acquired_at, fence.epoch);
    acquireOrRenewLease('engine', HOST, 120_000, fence.acquired_at);
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.scanner.status).toBe('UNVERIFIED');
  });

  it('reads actual OMS entry and exit receipts after Close advances the session version', () => {
    const { fence, session } = fixture();
    const { entry, report, position } = trade(fence);
    const first = paperSpotSessionView(engine, NOW).snapshot.operations!;
    expect(first.latestDecision).toMatchObject({ status: 'RECORDED', record: { id: report.id, origin: 'UNSPECIFIED' } });
    expect(first.execution).toMatchObject({ status: 'RECORDED', records: [{ side: 'BUY', positionId: entry.positionId,
      orderId: entry.orderId, decisionId: report.id, closed: false }] });
    vi.setSystemTime(NOW + 100);
    requestPaperSpotClose();
    executeExit(position.id, position.qty, 'TEST');
    finishDurableClose(NOW + 100, fence);
    const closed = paperSpotSessionView(engine, NOW + 100).snapshot;
    expect(closed.session).toMatchObject({ openedVersion: session.version, version: session.version + 2, state: 'CLOSED' });
    expect(closed.operations!.execution).toMatchObject({ status: 'RECORDED', records: [
      { side: 'SELL', positionId: position.id, decisionId: report.id, closed: true },
      { side: 'BUY', positionId: position.id, closed: false },
    ] });
    expect(closed.operations!.execution.records).toHaveLength(2);
    expect(closed.operations!.execution.records[0]).not.toHaveProperty('netPnl');
    const before = accountState();
    paperSpotSessionView(engine, NOW + 100);
    expect(accountState()).toEqual(before);
  });

  it('does not attach earlier fills to a newly opened authorization at the same clock', () => {
    const { fence } = fixture();
    const { position } = trade(fence);
    requestPaperSpotClose();
    executeExit(position.id, position.qty, 'TEST');
    finishDurableClose(NOW, fence);
    seedProtectionCheckpoint(fence);
    authorizePaperSpotSession(engine, fence, { capitalCeiling: 1_000, durationHours: 1, authorizedBy: 'owner:passphrase' });
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.execution).toMatchObject({
      status: 'NO_MATCHING_RECORD', records: [],
    });
  });

  it.each(['sessionVersion', 'fencingEpoch'])('requires the exact recorded BUY %s even when all hashes are valid', field => {
    const { fence } = fixture();
    trade(fence);
    rewriteLatestFill(event => {
      const payload = event.payload as { sessionEvidence: Record<string, number> };
      payload.sessionEvidence[field] += 1;
      event.payloadHash = payloadHash(payload);
    });
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.execution).toMatchObject({ status: 'NO_MATCHING_RECORD', records: [] });
  });

  it('caps displayed receipts while retaining the authorization of partial exits in the bounded window', () => {
    const { fence } = fixture();
    const { position } = trade(fence);
    for (let index = 0; index < 13; index++) {
      vi.setSystemTime(NOW + index + 1);
      expect(executeExit(position.id, position.qty / 20, 'TEST')).toMatchObject({ closed: false });
    }
    const result = paperSpotSessionView(engine, Date.now()).snapshot.operations!.execution;
    expect(result.status).toBe('RECORDED');
    expect(result.records).toHaveLength(12);
    expect(result.records.every(record => record.side === 'SELL' && record.positionId === position.id)).toBe(true);
    expect(result.window).toMatchObject({ recordLimit: 12, truncated: true });
  });

  it.each(['qty', 'fee', 'ledger', 'order-account', 'position-decision', 'missing-decision'])('withholds a receipt on a canonical %s mismatch', defect => {
    const { fence } = fixture();
    const { entry } = trade(fence);
    if (defect === 'qty') run('UPDATE fills SET qty=qty+1 WHERE order_id=?', entry.orderId!);
    if (defect === 'fee') run('UPDATE fills SET fee=fee+1 WHERE order_id=?', entry.orderId!);
    if (defect === 'ledger') run("UPDATE ledger_entries SET amount_units=amount_units+1 WHERE ref=? AND kind='BUY'", entry.orderId!);
    if (defect === 'order-account') run('UPDATE orders SET account=? WHERE id=?', 'foreign-account', entry.orderId!);
    if (defect === 'position-decision') run('UPDATE positions SET decision_id=? WHERE id=?', 'other-decision', entry.positionId!);
    if (defect === 'missing-decision') run('DELETE FROM decisions');
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.execution).toMatchObject({ status: 'UNVERIFIED', records: [] });
  });

  it.each(['invalid-json', 'oversize', 'future-time', 'duplicate', 'broken-link'])('does not turn %s audit evidence into an empty or verified session', defect => {
    const { fence } = fixture();
    trade(fence);
    if (defect === 'invalid-json') run('UPDATE audit_log SET detail=? WHERE action=?', '{', PAPER_FILL_TOPIC);
    if (defect === 'oversize') run('UPDATE audit_log SET detail=? WHERE action=?', 'x'.repeat(16_385), PAPER_FILL_TOPIC);
    if (defect === 'future-time') rewriteLatestFill(event => { event.recordedAt = new Date(NOW + 1).toISOString(); });
    if (defect === 'broken-link') run('UPDATE audit_log SET prev_hash=? WHERE id=(SELECT MAX(id) FROM audit_log)', 'broken');
    if (defect === 'duplicate') {
      const row = get<{ detail: string }>('SELECT detail FROM audit_log WHERE action=?', PAPER_FILL_TOPIC)!;
      audit('oms', PAPER_FILL_TOPIC, JSON.parse(row.detail));
    }
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.execution).toMatchObject({ status: 'UNVERIFIED', records: [] });
  });

  it('bounds audit work and declines to attribute an exit when its entry is outside the inspected window', () => {
    const { fence } = fixture();
    const { position } = trade(fence);
    for (let index = 0; index < 260; index++) audit('test', 'fixture.noise', { index });
    executeExit(position.id, position.qty, 'TEST');
    const result = paperSpotSessionView(engine, NOW).snapshot.operations!.execution;
    expect(result).toMatchObject({ status: 'NO_MATCHING_RECORD', records: [],
      window: { maxRows: 256, inspectedRows: 256, truncated: true } });
    expect(result.reason).toContain('not a total trade count');
    expect(result.window.throughAuditId - result.window.afterAuditId).toBe(256);
  });

  it('does not replace an altered or future latest decision with an older valid one', () => {
    const { fence } = fixture();
    const { report } = trade(fence);
    const altered = { ...report, reason: 'Changed after commitment' };
    run('UPDATE decisions SET report=? WHERE id=?', J(altered), report.id);
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.latestDecision).toMatchObject({ status: 'UNVERIFIED', record: null });
    run('UPDATE decisions SET report=?,created_at=? WHERE id=?', J(report), NOW + 1, report.id);
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.latestDecision).toMatchObject({ status: 'UNVERIFIED', record: null });
    report.reason = '';
    report.evidenceHash = decisionEvidenceHash(report);
    run('UPDATE decisions SET report=?,created_at=? WHERE id=?', J(report), NOW, report.id);
    expect(paperSpotSessionView(engine, NOW).snapshot.operations!.latestDecision).toMatchObject({ status: 'RECORDED',
      record: { reason: 'No explanation was recorded with this decision.' } });
  });

  it('retains the canonical session and Close observation when an optional diagnostic read fails', () => {
    fixture();
    const original = db.get;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db, 'get').mockImplementation((sql, ...params) => {
      if (sql.includes('FROM decisions ORDER BY')) throw new Error('fixture read unavailable');
      return original(sql, ...params);
    });
    expect(paperSpotSessionView(engine, NOW)).toMatchObject({ canClose: true, state: 'RUNNING', snapshot: { operations: null } });
    expect(console.error).toHaveBeenCalledWith('PAPER operating evidence could not be read; canonical session observation retained.');
  });
});
