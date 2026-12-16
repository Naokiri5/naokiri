import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { audit } from '../src/core/audit.js';
import { config } from '../src/config.js';
import { all, closeDb, run, tx } from '../src/db/db.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { authorizePaperSpotSession } from '../src/ops/durableSession.js';
import { acquireOrRenewLease, releaseLease } from '../src/ops/lease.js';
import { recordPaperSoakObservation } from '../src/ops/paperSoak.js';
import { paperSoakTelemetry } from '../src/ops/paperSoakTelemetry.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { PAPER_SOAK_ACTION, PAPER_SOAK_MAX_GAP_MS } from '../src/qa/paperSoakEvidence.js';
import { freshDb, seedProtectionCheckpoint } from './helpers.js';

const START = Date.UTC(2026, 0, 1);
const REVISION = 'b'.repeat(40);
const originalOffline = config.offline;
const engine = { running: true, role: 'LEADER' as const, instanceId: 'telemetry-fixture-leader', startedAt: START - 1,
  lastTickerAt: START, lastScanAt: START, lastMonitorAt: START, monitorFailing: false };

describe('PAPER soak bounded status telemetry', () => {
  let dir: string;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START - 1);
    dir = mkdtempSync(join(tmpdir(), 'mia-soak-telemetry-'));
    freshDb(true, join(dir, 'mia.db'));
    config.offline = false; vi.stubEnv('MIA_PAPER_SOAK_REVISION', REVISION);
    setupOwner('isolated test owner'); acceptPolicy('owner', DEFAULT_POLICY);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000); updateControl('owner', { mode: 'PAPER' });
  });
  afterEach(() => {
    vi.unstubAllEnvs(); config.offline = originalOffline; vi.useRealTimers(); closeDb(); rmSync(dir, { recursive: true, force: true });
  });
  function start(durationHours = 360) {
    const fence = acquireOrRenewLease('engine', engine.instanceId, 2 * PAPER_SOAK_MAX_GAP_MS)!;
    vi.setSystemTime(START); seedProtectionCheckpoint(fence);
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', START, fence);
    authorizePaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours, authorizedBy: 'owner' });
    storeIntegrityResult({ ok: true, checks: [] }, 'runtime', START, fence);
    return fence;
  }

  it('reports an actual persisted sample without writing state or claiming operating-time or settlement qualification', () => {
    const fence = start();
    expect(recordPaperSoakObservation(fence, engine)).toBe(true);
    const before = all('SELECT * FROM audit_log ORDER BY id');
    const capital = all('SELECT * FROM ledger_entries');
    expect(paperSoakTelemetry(START)).toMatchObject({ status: 'RECORDED_SAMPLE', latestObservationAt: START,
      recordedSampleHealthy: true, sessionAgeAtObservationMs: 0, continuousOperatingHours: null,
      verifiedClosedTradeCount: null, independentWatchdogUptimeBps: null, zeroDriftVerified: null,
      targetObservationHours: 336, targetVerifiedClosedTrades: 50, certified: false, liveAllowed: false });
    expect(all('SELECT * FROM audit_log ORDER BY id')).toEqual(before);
    expect(all('SELECT * FROM ledger_entries')).toEqual(capital);
  });

  it('does not invent progress for disabled recording, no session, a short mandate or missing samples', () => {
    expect(paperSoakTelemetry(START).status).toBe('NO_ACTIVE_SESSION');
    start(24);
    expect(paperSoakTelemetry(START).status).toBe('MANDATE_TOO_SHORT');
    vi.stubEnv('MIA_PAPER_SOAK_REVISION', '');
    expect(paperSoakTelemetry(START).status).toBe('DISABLED');
    vi.stubEnv('MIA_PAPER_SOAK_REVISION', REVISION);
    run('UPDATE brainos_sessions SET expires_at=?', START + 360 * 3_600_000);
    expect(paperSoakTelemetry(START)).toMatchObject({ status: 'NO_RECENT_SAMPLE', latestObservationAt: null,
      sessionAgeAtObservationMs: null, verifiedClosedTradeCount: null, certified: false, liveAllowed: false });
  });

  it('refuses a mandate that expires exactly at the earliest possible complete observation', () => {
    const fence = start(336);
    expect(paperSoakTelemetry(START)).toMatchObject({ status: 'MANDATE_TOO_SHORT', latestObservationAt: null,
      targetObservationHours: 336, certified: false, liveAllowed: false });
    expect(recordPaperSoakObservation(fence, engine)).toBe(false);
    expect(all('SELECT id FROM audit_log WHERE action=?', PAPER_SOAK_ACTION)).toHaveLength(0);
  });

  it('distinguishes stale and unhealthy samples from recent healthy observations', () => {
    const fence = start();
    expect(recordPaperSoakObservation(fence, engine)).toBe(true);
    expect(paperSoakTelemetry(START + PAPER_SOAK_MAX_GAP_MS + 1)).toMatchObject({ status: 'STALE_SAMPLE', recordedSampleHealthy: true });
    const observation = JSON.parse(all<{ detail: string }>('SELECT detail FROM audit_log WHERE action=?', PAPER_SOAK_ACTION)[0].detail);
    audit('engine', PAPER_SOAK_ACTION, { ...observation, healthy: false, protectionAttempt: null, protectionFinishedAt: null }, START);
    expect(paperSoakTelemetry(START)).toMatchObject({ status: 'UNHEALTHY_SAMPLE', recordedSampleHealthy: false,
      certified: false, liveAllowed: false });
  });

  it('denies samples from a different revision, future clock, lost lease or altered persisted JSON bytes', () => {
    const fence = start();
    expect(recordPaperSoakObservation(fence, engine)).toBe(true);
    expect(paperSoakTelemetry(START - 1).status).toBe('UNVERIFIED_SAMPLE');
    vi.stubEnv('MIA_PAPER_SOAK_REVISION', 'c'.repeat(40));
    expect(paperSoakTelemetry(START).status).toBe('UNVERIFIED_SAMPLE');
    vi.stubEnv('MIA_PAPER_SOAK_REVISION', REVISION);
    releaseLease(fence.name, fence.holder, fence.acquired_at, fence.epoch);
    expect(paperSoakTelemetry(START).status).toBe('UNVERIFIED_SAMPLE');
    const next = acquireOrRenewLease('engine', engine.instanceId, 2 * PAPER_SOAK_MAX_GAP_MS)!;
    run('UPDATE brainos_sessions SET lease_epoch=?,lease_acquired_at=?', next.epoch, next.acquired_at);
    expect(paperSoakTelemetry(START).status).toBe('UNVERIFIED_SAMPLE');
    run('UPDATE brainos_sessions SET lease_epoch=?,lease_acquired_at=?', fence.epoch, fence.acquired_at);
    run('UPDATE runtime_leases SET epoch=?,acquired_at=?', fence.epoch, fence.acquired_at);
    expect(paperSoakTelemetry(START).status).toBe('RECORDED_SAMPLE');
    run("UPDATE audit_log SET detail=' '||detail WHERE action=?", PAPER_SOAK_ACTION);
    expect(paperSoakTelemetry(START)).toMatchObject({ status: 'UNVERIFIED_SAMPLE', latestObservationAt: null, recordedSampleHealthy: null });
  });

  it('bounds audit tail lookup rather than claiming the old sample is recent or scanning full history', () => {
    const fence = start();
    expect(recordPaperSoakObservation(fence, engine)).toBe(true);
    tx(() => {
      for (let i = 0; i < 4096; i++) audit('fixture', 'unrelated.observation', { i }, START);
    });
    expect(paperSoakTelemetry(START)).toMatchObject({ status: 'NO_RECENT_SAMPLE', latestObservationAt: null, certified: false });
  });
});
