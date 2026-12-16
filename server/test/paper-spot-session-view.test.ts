import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSession, setupOwner } from '../src/api/auth.js';
import { config } from '../src/config.js';
import { updateControl } from '../src/core/mode.js';
import { all, closeDb, getDb, isDbOpen, run } from '../src/db/db.js';
import { PAPER_STOP_TYPE, VENUE } from '../src/exec/paperOrders.js';
import { buildApp } from '../src/index.js';
import { market } from '../src/market/store.js';
import { QUALITY_LIMITS } from '../src/market/quality.js';
import { authorizePaperSpotSession, finishDurableClose, recoverDurableSessionAfterTakeover, requestPaperSpotClose } from '../src/ops/durableSession.js';
import { acquireOrRenewLease, releaseLease } from '../src/ops/lease.js';
import { claimLaneCheckpoint, finishLaneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { paperSpotSessionView } from '../src/ops/paperSpotSessionView.js';
import { protectionMaxAgeMs } from '../src/ops/protectionHealth.js';
import type { EngineView } from '../src/ops/readiness.js';
import { RUNTIME_INTEGRITY_MAX_AGE_MS, storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { sessionCookie } from '../src/security/authSession.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';

const NOW = Date.UTC(2026, 11, 5, 12);
const HOST = 'fixture-engine';
const MANDATE = { capitalCeiling: 1_000, durationHours: 1, authorizedBy: 'owner:passphrase' };
const engine = (startedAt = NOW - 1_000, lastMonitorAt = NOW): EngineView => ({
  running: true, role: 'LEADER', instanceId: HOST, startedAt, lastTickerAt: NOW, lastScanAt: NOW, lastMonitorAt, monitorFailing: false,
});
const auditState = () => ['brainos_sessions', 'brainos_session_events', 'brainos_lane_checkpoints', 'orders', 'fills', 'positions', 'ledger_entries', 'audit_log']
  .map(table => all(`SELECT * FROM ${table}`));

describe('owner spot PAPER session observation', () => {
  const offline = config.offline;
  beforeEach(() => {
    freshDb(false);
    market.reset();
    config.offline = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW - 1_000);
    setupOwner('paper observation fixture');
    acceptPolicy('owner', DEFAULT_POLICY);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 5_000);
    updateControl('owner', { mode: 'PAPER' });
  });
  afterEach(() => { config.offline = offline; vi.useRealTimers(); closeDb(); });

  function openFixture(leaseTtl = 120_000) {
    const fence = acquireOrRenewLease('engine', HOST, leaseTtl)!;
    vi.setSystemTime(NOW);
    seedProtectionCheckpoint(fence);
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', NOW, fence);
    const session = authorizePaperSpotSession(engine(), fence, MANDATE);
    return { fence, session };
  }

  it('reads a coherent authorized snapshot without writing to the account or runtime', () => {
    const { fence, session } = openFixture();
    const before = auditState();
    const view = paperSpotSessionView(engine(), NOW);
    expect(view).toMatchObject({ state: 'RUNNING', canRun: false, canClose: true, snapshot: {
      environment: 'PAPER', marketScope: 'BINANCE_SPOT', observedAt: NOW,
      session: { id: session.session_id, version: session.version, openedVersion: session.version,
        fenceEpoch: session.fence_epoch, startedAt: NOW, state: 'RUNNING' },
      runtimeGeneration: { epoch: fence.epoch, acquiredAt: fence.acquired_at },
      entry: { status: 'SESSION_GATE_CLEAR' }, protection: { status: 'CURRENT', lastCompletedAt: NOW },
      reconciliation: { status: 'RECONCILED' }, lifecycle: [{ id: `${session.session_id}:${session.version}`,
        at: NOW, version: session.version, kind: 'OWNER_OPEN_SPOT_PAPER_SESSION', fromState: 'CLOSED', toState: 'RUNNING' }],
    } });
    expect(auditState()).toEqual(before);
    expect(getDb().prepare('PRAGMA query_only').get()).toEqual({ query_only: 0 });
  });

  it('does not reopen a closed database to answer an owner observation', async () => {
    const app = await buildApp();
    try {
      const token = createSession('fixture', 'passphrase');
      const cookie = sessionCookie(token, false).split(';')[0];
      closeDb();
      expect(() => paperSpotSessionView(engine(), NOW)).toThrow(/observation unavailable/i);
      const response = await app.inject({ url: '/api/session/paper-spot', headers: { cookie } });
      expect(response.statusCode).toBe(503);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(isDbOpen()).toBe(false);
    } finally { await app.close(); }
  });

  it('separates replacement-generation protection from the recovered session and excludes an earlier authorization', () => {
    const { fence, session } = openFixture();
    expect(releaseLease('engine', HOST, fence.acquired_at, fence.epoch)).toBe(true);
    const successor = acquireOrRenewLease('engine', HOST, 120_000, fence.acquired_at)!;
    expect(successor.acquired_at).toBe(fence.acquired_at);
    expect(successor.epoch).not.toBe(fence.epoch);
    recoverDurableSessionAfterTakeover(successor);
    const ongoing = paperSpotSessionView(engine(), NOW).snapshot;
    expect(ongoing).toMatchObject({ entry: { status: 'BLOCKED' }, runtimeGeneration: { epoch: successor.epoch },
      protection: { status: 'UNVERIFIED', lastCompletedAt: null, expiresAt: null },
      session: { openedVersion: session.version, state: 'ENTRY_SUSPENDED_RISK_HALT' } });
    expect(ongoing.lifecycle.map(event => event.kind)).toEqual(['BOOT_RECOVERY_LOCKED', 'BOOT_RECOVERY_STARTED', 'OWNER_OPEN_SPOT_PAPER_SESSION']);
    seedProtectionCheckpoint(successor);
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', NOW, successor);
    expect(paperSpotSessionView(engine(), NOW).snapshot).toMatchObject({ entry: { status: 'BLOCKED' }, protection: { status: 'CURRENT' } });
    const draining = requestPaperSpotClose()!;
    expect(requestPaperSpotClose()?.version).toBe(draining.version);
    finishDurableClose(NOW, successor);
    const closed = paperSpotSessionView(engine(), NOW).snapshot;
    expect(closed).toMatchObject({ session: { openedVersion: session.version, state: 'CLOSED' }, lifecycle: [{ kind: 'DRAIN_COMPLETE' },
      { kind: 'OWNER_CLOSE_REQUESTED' }, { kind: 'BOOT_RECOVERY_LOCKED' }, { kind: 'BOOT_RECOVERY_STARTED' }, { kind: 'OWNER_OPEN_SPOT_PAPER_SESSION' }] });
    const reopened = authorizePaperSpotSession(engine(), successor, MANDATE);
    const current = paperSpotSessionView(engine(), NOW).snapshot;
    expect(current.session).toMatchObject({ openedVersion: reopened.version, startedAt: NOW, fenceEpoch: reopened.fence_epoch });
    expect(current.lifecycle.map(event => event.version)).toEqual([reopened.version]);
  });

  it('bounds a late protection completion by its start and the inclusive lease expiry', () => {
    const { fence } = openFixture(2 * protectionMaxAgeMs() + 1_000);
    vi.setSystemTime(NOW + 10);
    const claim = claimLaneCheckpoint('protection', fence)!;
    vi.setSystemTime(NOW + 100);
    expect(finishLaneCheckpoint(claim, 'COMPLETED')).toBe(true);
    const ownerEngine = engine(NOW - 1_000, NOW + 100);
    const deadline = NOW + 10 + protectionMaxAgeMs() + 1;
    expect(paperSpotSessionView(ownerEngine, deadline - 1).snapshot.protection).toMatchObject({
      status: 'CURRENT', lastCompletedAt: NOW + 100, expiresAt: deadline,
    });
    expect(paperSpotSessionView(ownerEngine, deadline).snapshot.protection).toMatchObject({
      status: 'UNVERIFIED', lastCompletedAt: NOW + 100, expiresAt: null,
    });
    expect(paperSpotSessionView(ownerEngine, fence.expires_at).snapshot.runtimeGeneration).toMatchObject({ epoch: fence.epoch });
    expect(paperSpotSessionView(ownerEngine, fence.expires_at + 1).snapshot).toMatchObject({
      runtimeGeneration: null, protection: { status: 'UNAVAILABLE', lastCompletedAt: null },
    });
    run("UPDATE runtime_leases SET epoch=0 WHERE name='engine'");
    run("UPDATE brainos_lane_checkpoints SET lease_epoch=0 WHERE lane='protection'");
    expect(paperSpotSessionView(ownerEngine, NOW + 100).snapshot).toMatchObject({
      runtimeGeneration: null, protection: { status: 'UNAVAILABLE', lastCompletedAt: null },
    });
  });

  it('expires verified protection at the executable book deadline and rejects a future quote', () => {
    openFixture();
    const { inst, last } = seedInstrument('BTCUSDT', { nowTs: NOW });
    run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,planned_risk)
      VALUES (?,?,?,'crypto','LONG','trend_pullback',1,?,?,?,'{}','OPEN',?,0)`, 'view-position', PAPER_ACCOUNT, inst.id, last, last - 1, last - 1, NOW);
    run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,stop_price,status,purpose,position_id,created_at,updated_at)
      VALUES (?,?,?,?,?,'SELL',?,1,?,'ACTIVE','PROTECTIVE_STOP',?,?,?)`, 'view-stop', 'stop-view-position', PAPER_ACCOUNT, VENUE, inst.id,
      PAPER_STOP_TYPE, last - 1, 'view-position', NOW, NOW);
    const book = market.deep.get(inst.id)!.book!;
    const duration = Math.min(1_000, Math.floor(protectionMaxAgeMs() / 2));
    book.ts = NOW - QUALITY_LIMITS.maxExecBookAgeMs + duration;
    const deadline = NOW + duration + 1;
    expect(paperSpotSessionView(engine(), NOW).snapshot.protection).toMatchObject({ status: 'CURRENT', expiresAt: deadline });
    expect(paperSpotSessionView(engine(), deadline).snapshot.protection).toMatchObject({ status: 'BLOCKED', expiresAt: null });
    book.ts = NOW;
    market.tickers.get(inst.id)!.receivedAt = NOW + 1;
    expect(paperSpotSessionView(engine(), NOW).snapshot.protection).toMatchObject({ status: 'BLOCKED', expiresAt: null });
    market.tickers.get(inst.id)!.receivedAt = NOW;
    run(`INSERT INTO protection_incidents(id,position_id,instrument,status,reason,opened_at,last_seen_at,last_notified_at,occurrences)
      VALUES ('view-incident','view-position',?,'OPEN','observation fixture',?,?,?,1)`, inst.id, NOW, NOW, NOW);
    expect(paperSpotSessionView(engine(), NOW)).toMatchObject({ canRun: false, canClose: true,
      checks: expect.arrayContaining([expect.objectContaining({ id: 'position-protection', status: 'BLOCKED' })]),
      snapshot: { entry: { status: 'BLOCKED' }, protection: { status: 'BLOCKED', expiresAt: null } } });
  });

  it('bounds a positive APPROVAL observation by integrity expiry and preserves approval semantics', () => {
    const integrityAt = NOW - RUNTIME_INTEGRITY_MAX_AGE_MS + 1_000;
    vi.setSystemTime(integrityAt);
    updateControl('owner', { mode: 'APPROVAL' });
    const fence = acquireOrRenewLease('engine', HOST, RUNTIME_INTEGRITY_MAX_AGE_MS + 120_000)!;
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', integrityAt, fence);
    vi.setSystemTime(NOW);
    seedProtectionCheckpoint(fence);
    authorizePaperSpotSession(engine(), fence, MANDATE);
    const expiresAt = integrityAt + RUNTIME_INTEGRITY_MAX_AGE_MS + 1;
    expect(paperSpotSessionView(engine(), NOW).snapshot).toMatchObject({ readinessExpiresAt: expiresAt, expiresAt: NOW + protectionMaxAgeMs(), entry: {
      status: 'SESSION_GATE_CLEAR', reason: expect.stringContaining('require owner approval'),
    } });
    expect(paperSpotSessionView(engine(), expiresAt)).toMatchObject({ canClose: true,
      snapshot: { readinessExpiresAt: null, entry: { status: 'BLOCKED' }, protection: { status: 'CURRENT' } } });
    requestPaperSpotClose();
    finishDurableClose(NOW, fence);
    expect(paperSpotSessionView(engine(), NOW)).toMatchObject({ state: 'CLOSED', canRun: true,
      snapshot: { readinessExpiresAt: expiresAt, entry: { status: 'BLOCKED' }, protection: { status: 'CURRENT' } } });
    expect(paperSpotSessionView(engine(), expiresAt)).toMatchObject({ state: 'CLOSED', canRun: false });
  });

  it('withholds unknown or foreign lifecycle evidence and reports actual reconciliation disagreement', () => {
    const { session } = openFixture();
    requestPaperSpotClose();
    run('UPDATE brainos_session_events SET kind=? WHERE version=?', 'unreviewed event', session.version + 1);
    expect(paperSpotSessionView(engine(), NOW).snapshot).toMatchObject({ session: { openedVersion: null }, lifecycle: [] });
    run('UPDATE brainos_session_events SET kind=? WHERE version=?', 'MANDATE_EXPIRED', session.version + 1);
    expect(paperSpotSessionView(engine(), NOW).snapshot).toMatchObject({ session: { openedVersion: null }, lifecycle: [] });
    run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at)
      VALUES (?,?,?,?,?,'BUY','MARKET',1,'SUBMITTED','ENTRY',?,?)`, 'ambiguous', 'entry-ambiguous', PAPER_ACCOUNT, VENUE, 'crypto:binance:BTCUSDT', NOW, NOW);
    expect(paperSpotSessionView(engine(), NOW).snapshot.reconciliation).toMatchObject({ status: 'MISMATCH', reason: expect.stringMatching(/order requires/) });
    run("UPDATE brainos_sessions SET environment='LIVE', mind='DEEP', market_scope='FUTURES'");
    expect(paperSpotSessionView(engine(), NOW)).toMatchObject({ state: 'UNAVAILABLE', mandate: null, canRun: false, canClose: false,
      snapshot: { session: null, lifecycle: [], entry: { status: 'UNAVAILABLE' } } });
  });
});
