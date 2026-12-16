import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audit, auditRecord, verifyAuditChain } from '../src/core/audit.js';
import { spawnSync } from 'node:child_process';
import { config, REPO_ROOT } from '../src/config.js';
import { all, closeDb, run, tx } from '../src/db/db.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import { acquireOrRenewLease, releaseLease } from '../src/ops/lease.js';
import { authorizePaperSpotSession, openPaperSpotSession, requestPaperSpotClose } from '../src/ops/durableSession.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { recordPaperSoakObservation } from '../src/ops/paperSoak.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { ledger, PAPER_ACCOUNT, openPositions } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { evaluatePaperSoak, parseObservation, PAPER_SOAK_ACTION, PAPER_SOAK_ACTOR, PAPER_SOAK_MS, PAPER_SOAK_MAX_GAP_MS,
  type PaperSoakObservation, type PaperSoakAuditRow } from '../src/qa/paperSoakEvidence.js';
import { payloadHash, validateEvent, type FabricEvent } from '../src/fabric/contracts.js';
import { setSetting } from '../src/core/settings.js';
import { getControl } from '../src/core/mode.js';
import { seedProtectionCheckpoint, seedInstrument, freshDb } from './helpers.js';
import { submitFixtureEntry } from './entryFixtures.js';
import { market } from '../src/market/store.js';
import { executeExit } from '../src/exec/oms.js';
import { linkClosedTrades } from '../src/ditas/tradeOutcomes.js';
import type { DecisionReport } from '../src/decision/engine.js';

const START = Date.UTC(2026, 0, 1);
const SHA = 'a'.repeat(40);
const INTERVAL = 30 * 60_000;
const END = START + PAPER_SOAK_MS;
const EXPIRES = END + 24 * 60 * 60_000;
const observations = (): { ts: number; detail: PaperSoakObservation }[] =>
  Array.from({ length: PAPER_SOAK_MS / INTERVAL + 1 }, (_, i) => {
    const ts = START + i * INTERVAL;
    return { ts, detail: { revision: SHA, sessionVersion: 1, sessionStartedAt: START, mandateExpiresAt: EXPIRES,
      leaseEpoch: 1, integrityCheckedAt: ts, protectionAttempt: i + 1, protectionFinishedAt: ts, protectionMaxAgeMs: 45_000,
      healthy: true } };
  });
function chain(samples = observations()): PaperSoakAuditRow[] {
  let last: string | null = null;
  return samples.map((sample, i) => {
    const record = auditRecord(last, sample.ts, PAPER_SOAK_ACTOR, PAPER_SOAK_ACTION, sample.detail);
    last = record.hash;
    return { id: i + 1, ...record };
  });
}

describe('prospective PAPER soak evidence', () => {
  it('recognizes a complete sampled 14-day window without certifying or enabling LIVE', () => {
    const result = evaluatePaperSoak(chain(), SHA, 1, END);
    expect(result).toMatchObject({ observationWindowComplete: true, certified: false, liveAllowed: false,
      elapsedMs: PAPER_SOAK_MS, samples: 673 });
    expect(evaluatePaperSoak(chain(observations().slice(0, -1)), SHA, 1, END))
      .toMatchObject({ observationWindowComplete: false, certified: false, liveAllowed: false });
  });
  it('rejects missing, future, tampered and wrong-session evidence', () => {
    expect(evaluatePaperSoak([], SHA, 1, END).observationWindowComplete).toBe(false);
    expect(evaluatePaperSoak(chain(), SHA, 2, END).observationWindowComplete).toBe(false);
    expect(evaluatePaperSoak(chain(), SHA, 1, END - 1).observationWindowComplete).toBe(false);
    const rows = chain(); rows[10].detail = '{}';
    expect(evaluatePaperSoak(rows, SHA, 1, END).reason).toBe('audit chain mismatch');
    expect(evaluatePaperSoak(chain(), 'b'.repeat(40), 1, END).observationWindowComplete).toBe(false);
  });
  it.each([
    ['gap', (s: ReturnType<typeof observations>) => { s.splice(5, 1); }],
    ['late start', (s: ReturnType<typeof observations>) => { s.splice(0, 2); }],
    ['unhealthy', (s: ReturnType<typeof observations>) => { s[5].detail.healthy = false; }],
    ['stale protection', (s: ReturnType<typeof observations>) => { s[5].detail.protectionFinishedAt = s[5].ts - 45_001; }],
    ['inflated protection budget', (s: ReturnType<typeof observations>) => { s[5].detail.protectionMaxAgeMs = 100_000; }],
    ['stale audit', (s: ReturnType<typeof observations>) => { s[5].detail.integrityCheckedAt -= 60_001; }],
    ['future protection', (s: ReturnType<typeof observations>) => { s[5].detail.protectionFinishedAt = s[5].ts + 1; }],
    ['reused attempt', (s: ReturnType<typeof observations>) => { s[5].detail.protectionAttempt = s[4].detail.protectionAttempt; }],
    ['duplicate record', (s: ReturnType<typeof observations>) => { s.splice(5, 0, structuredClone(s[5])); }],
    ['changed revision', (s: ReturnType<typeof observations>) => { s[5].detail.revision = 'b'.repeat(40); }],
    ['changed epoch', (s: ReturnType<typeof observations>) => { s[5].detail.leaseEpoch++; }],
    ['changed expiry', (s: ReturnType<typeof observations>) => { s[5].detail.mandateExpiresAt++; }],
    ['unknown observation field', (s: ReturnType<typeof observations>) => { Object.assign(s[5].detail, { claimedUptime: 100 }); }],
  ] as const)('does not accept %s even with a recomputed audit chain', (_label, mutate) => {
    const samples = observations(); mutate(samples);
    expect(evaluatePaperSoak(chain(samples), SHA, 1, END)).toMatchObject({
      observationWindowComplete: false, certified: false, liveAllowed: false });
  });
  it('uses an actual sampled window, not caller-supplied elapsed time', () => {
    const short = observations().slice(0, 2);
    expect(evaluatePaperSoak(chain(short), SHA, 1, END + PAPER_SOAK_MS).observationWindowComplete).toBe(false);
    expect(PAPER_SOAK_MAX_GAP_MS).toBeGreaterThan(INTERVAL);
  });
  it('rejects duplicate JSON keys instead of accepting the last value', () => {
    const raw = JSON.stringify(observations()[0].detail);
    expect(() => parseObservation(raw.replace('"healthy":true', '"healthy":false,"healthy":true'))).toThrow(/invalid observation/);
  });
});

describe('fenced PAPER soak observation writer', () => {
  let dir: string;
  const offline = config.offline;
  const engine = { running: true, role: 'LEADER' as const, startedAt: START - 1,
    lastTickerAt: START, lastScanAt: START, lastMonitorAt: START, monitorFailing: false, instanceId: 'soak-leader' };
  const rows = () => all<PaperSoakAuditRow>('SELECT * FROM audit_log ORDER BY id');
  const samples = () => rows().filter(row => row.action === PAPER_SOAK_ACTION);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(START - 1);
    dir = mkdtempSync(join(tmpdir(), 'mia-soak-')); freshDb(true, join(dir, 'mia.db'));
    config.offline = false; vi.stubEnv('MIA_PAPER_SOAK_REVISION', SHA);
    setupOwner('isolated test owner'); acceptPolicy('owner', DEFAULT_POLICY);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    updateControl('owner', { mode: 'PAPER' });
  });
  afterEach(() => {
    market.reset(); vi.unstubAllEnvs(); config.offline = offline; vi.useRealTimers(); closeDb(); rmSync(dir, { recursive: true, force: true });
  });
  function start(recordAuthorization = true, leaseTtlMs = 60_000) {
    const fence = acquireOrRenewLease('engine', 'soak-leader', leaseTtlMs)!;
    vi.setSystemTime(START); seedProtectionCheckpoint(fence);
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', START, fence);
    (recordAuthorization ? authorizePaperSpotSession : openPaperSpotSession)(
      engine, fence, { capitalCeiling: 5_000, durationHours: 360, authorizedBy: 'owner' });
    storeIntegrityResult({ ok: true, checks: [] }, 'runtime', START, fence);
    return fence;
  }
  it('appends exactly one fenced observation from an actual authorized PAPER session without financial writes', () => {
    const fence = start();
    const ledgerBefore = all('SELECT * FROM ledger_entries');
    expect(recordPaperSoakObservation(fence, engine)).toBe(true);
    expect(recordPaperSoakObservation(fence, engine)).toBe(false);
    expect(samples()).toHaveLength(1);
    expect(JSON.parse(samples()[0].detail!)).toMatchObject({ healthy: true, revision: SHA, leaseEpoch: fence.epoch });
    expect(verifyAuditChain(rows()).ok).toBe(true);
    expect(all('SELECT * FROM ledger_entries')).toEqual(ledgerBefore);
    expect(evaluatePaperSoak(rows(), SHA, 1, START)).toMatchObject({ observationWindowComplete: false, certified: false });
  });
  it('records unhealthy protection rather than fabricating a healthy sample', () => {
    const fence = start();
    run("UPDATE brainos_lane_checkpoints SET state='FAILED' WHERE lane='protection'");
    expect(recordPaperSoakObservation(fence, engine)).toBe(true);
    expect(JSON.parse(samples()[0].detail!).healthy).toBe(false);
    expect(evaluatePaperSoak(rows(), SHA, 1, START).observationWindowComplete).toBe(false);
  });
  it('records an unhealthy observation on the last millisecond inside the mandate', () => {
    const fence = start(true, EXPIRES - START + 60_000);
    const lastAdmittedAt = EXPIRES - 1;
    vi.setSystemTime(lastAdmittedAt);
    storeIntegrityResult({ ok: true, checks: [] }, 'runtime', lastAdmittedAt, fence);
    expect(recordPaperSoakObservation(fence, engine)).toBe(true);
    expect(samples()).toHaveLength(1);
    expect(samples()[0].ts).toBe(lastAdmittedAt);
    expect(parseObservation(samples()[0].detail)).toMatchObject({ mandateExpiresAt: EXPIRES, healthy: false });
  });
  function stage() {
    const key = Buffer.alloc(32, 7), evidence = Buffer.alloc(32, 8);
    const backup = createBackup({ dir, key });
    config.offline = true;
    const staged = join(dir, 'staged');
    stageBackupRestore(join(dir, backup.file), staged, key, evidence);
    return staged;
  }
  function verifyStage(staged: string, smcResearch = false) {
    return spawnSync(process.execPath, ['--import','tsx','server/src/qa/verify-paper-soak.ts',staged,SHA,'1',
      ...(smcResearch ? ['--smc-research'] : [])],
      { cwd:REPO_ROOT, encoding:'utf8', env:{PATH:process.env.PATH, MIA_OFFLINE:'1', MIA_AUTH_MODE:'passphrase'}, timeout:15_000 });
  }
  // These are synthetic time fixtures in a real isolated SQLite database, not an actual 14-day run.
  function seedCompleteFixture(options: { recordAuthorization?: boolean; recordedLeaseEpoch?: number; leaseTtlMs?: number } = {}) {
    const fence = start(options.recordAuthorization, options.leaseTtlMs);
    tx(() => { for (const { ts, detail } of observations())
      audit(PAPER_SOAK_ACTOR, PAPER_SOAK_ACTION, { ...detail, leaseEpoch: options.recordedLeaseEpoch ?? fence.epoch }, ts); });
    vi.setSystemTime(END);
    return fence;
  }
  it('audits a staged encrypted backup without opening or modifying the active database', () => {
    const fence = start();
    expect(recordPaperSoakObservation(fence, engine)).toBe(true);
    const staged = stage();
    const before = readFileSync(join(staged, 'mia.db'));
    const result = verifyStage(staged);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({observationWindowComplete:false, certified:false, liveAllowed:false, samples:1,
      mandateMatched:true, paperControl:true, snapshotIntegrity:{ok:true}, evidenceAccepted:false});
    expect(readFileSync(join(staged, 'mia.db'))).toEqual(before);
    expect(samples()).toHaveLength(1);
    const diagnostic = verifyStage(staged, true);
    expect(diagnostic.status).toBe(result.status);
    expect(diagnostic.stdout).toBe(result.stdout);
    const diagnosticLine = diagnostic.stderr.split('\n').find(line => line.startsWith('{"schema":"mia.smc.research-soak.v1"'));
    expect(diagnosticLine).toBeDefined();
    expect(JSON.parse(diagnosticLine!)).toMatchObject({ baselineMarket: 'BINANCE_SPOT', qualification: 'NEEDS_EVIDENCE',
      smcClosedTrades: null, performance: null, certified: false, liveAllowed: false });
    expect(readFileSync(join(staged, 'mia.db'))).toEqual(before);
  });
  it('emits a bit-for-bit reproducible non-authorizing manifest from the same complete synthetic snapshot', () => {
    seedCompleteFixture();
    const staged = stage(), before = readFileSync(join(staged, 'mia.db'));
    const first = verifyStage(staged), second = verifyStage(staged);
    expect(first.error).toBeUndefined();
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(first.stdout).toBe(second.stdout);
    const research = verifyStage(staged, true);
    expect(research.status).toBe(first.status);
    expect(research.stdout).toBe(first.stdout);
    const researchLine = research.stderr.split('\n').find(line => line.startsWith('{"schema":"mia.smc.research-soak.v1"'));
    expect(researchLine).toBeDefined();
    expect(JSON.parse(researchLine!)).toMatchObject({ canonicalPaperSoak: { sampledWindowComplete: true, certified: false },
      qualification: 'NEEDS_EVIDENCE', smcObservation: null, certified: false, liveAllowed: false });
    const { manifestSha256, ...body } = JSON.parse(first.stdout);
    expect(manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifestSha256).toBe(payloadHash(body));
    expect(body).toMatchObject({observationWindowComplete:true, evidenceAccepted:true, certified:false, liveAllowed:false,
      closedTradeEvidence:{inWindowClosed:0, verifiedClosed:0, sampleThresholdMet:false},
      decisionReplay:'NOT_CERTIFIED', fullRunLatency:'NOT_CERTIFIED', externalFaultDrills:'NOT_CERTIFIED',
      mandateMatched:true, paperControl:true, snapshotIntegrity:{ok:true, unresolvedOrders:0, missingProtection:0}, failureReasons:[]});
    expect(readFileSync(join(staged, 'mia.db'))).toEqual(before);
  });
  it('preserves a completed staged report when the runtime has not drained an expired mandate', () => {
    const fence = seedCompleteFixture({ leaseTtlMs: EXPIRES - START + 60_000 });
    const sampled = samples();
    const written = [EXPIRES, EXPIRES + 1].map(at => {
      vi.setSystemTime(at);
      storeIntegrityResult({ ok: true, checks: [] }, 'runtime', at, fence);
      return recordPaperSoakObservation(fence, engine);
    });
    expect(all('SELECT state FROM brainos_sessions')).toEqual([{ state: 'RUNNING' }]);

    const staged = verifyStage(stage());
    expect(staged.status, staged.stdout).toBe(0);
    expect(written).toEqual([false, false]);
    expect(samples()).toEqual(sampled);
    expect(JSON.parse(staged.stdout)).toMatchObject({ observationWindowComplete: true, evidenceAccepted: true,
      samples: sampled.length, lastAt: END, certified: false, liveAllowed: false });
  });
  function settledSessionTrade(linkOutcome = true) {
    const fence = start();
    // The trade is an explicit synthetic fixture via the real PAPER OMS, not evidence of live providers.
    config.offline = true;
    market.reset();
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 2 });
    const report = {
      id:'dec_soak_fixture', createdAt:new Date(START).toISOString(), candidateId:'cand_soak_fixture',
      traceId:'trace_soak_fixture', asset:inst.symbol, instrumentId:inst.id, market:'crypto', venue:'binance',
      strategy:{id:'trend_pullback', version:'1.0.0'}, regime:'TREND_UP',
      entryRef:last, stopLoss:last*0.97, takeProfit:[{price:last*1.06, fraction:1, r:2}],
      consensus:{id:'q', state:'STRONG_CONSENSUS', support:0.7, opposition:0.1, expiresAt:new Date(START+60_000).toISOString()},
      decision:'PAPER_TRADE', opportunity:{score:70, version:'v', factors:[], missing:[]},
    } as unknown as DecisionReport;
    const entry = submitFixtureEntry(report, 'bot', undefined, fence);
    expect(entry, JSON.stringify(entry)).toMatchObject({ok:true});
    const position = openPositions()[0];
    executeExit(position.id, position.qty/2, 'TAKE_PROFIT');
    executeExit(position.id, openPositions()[0].qty, 'STOP');
    if (linkOutcome) expect(linkClosedTrades(START+1)).toMatchObject({linked:1, verified:1});
    tx(() => { for (const { ts, detail } of observations()) audit(PAPER_SOAK_ACTOR, PAPER_SOAK_ACTION, {...detail, leaseEpoch:fence.epoch}, ts); });
    vi.setSystemTime(END);
    return { position, report };
  }
  it('counts one session-linked closed lifecycle despite multiple partial exit fills and verifies exact settlement', () => {
    settledSessionTrade();
    const result = verifyStage(stage());
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({evidenceAccepted:true, liveAllowed:false,
      closedTradeEvidence:{inWindowClosed:1, sessionLinkedClosed:1, verifiedClosed:1, excluded:0, targetClosedTrades:50, sampleThresholdMet:false}});
    market.reset();
  });
  function rewriteFixtureFillEvidence(side: 'BUY' | 'SELL', change: (event: FabricEvent) => void) {
    // Preserve a valid envelope and audit chain so the test isolates mandate attribution.
    let previousHash: string | null = null;
    let changed = 0;
    tx(() => {
      for (const row of rows()) {
        const detail = JSON.parse(row.detail ?? 'null');
        if (row.action === 'fill.recorded.v1' && detail.payload.side === side) {
          change(detail);
          detail.payloadHash = payloadHash(detail.payload);
          expect(validateEvent(detail).ok).toBe(true);
          changed++;
        }
        const record = auditRecord(previousHash, row.ts, row.actor, row.action, row.detail === null ? undefined : detail);
        if (changed) run('UPDATE audit_log SET detail=?, prev_hash=?, hash=? WHERE id=?', record.detail, record.prev_hash, record.hash, row.id);
        previousHash = record.hash;
      }
    });
    expect(changed).toBe(side === 'BUY' ? 1 : 2);
    expect(verifyAuditChain(rows()).ok).toBe(true);
  }
  it.each<{ mismatch: string; change: (event: FabricEvent) => void }>([
    { mismatch: 'a different policy version', change: event => { event.policyVersion = 999; } },
    { mismatch: 'no policy version', change: event => { delete event.policyVersion; } },
    { mismatch: 'an unapproved strategy version', change: event => { event.strategyVersion = '9.0.0'; } },
    { mismatch: 'no strategy version', change: event => { delete event.strategyVersion; } },
    { mismatch: 'a mismatched strategy ID', change: event => { event.payload.strategy = 'donchian_breakout'; } },
  ])('excludes BUY evidence with $mismatch from the closed-trade cohort', ({ change }) => {
    settledSessionTrade();
    rewriteFixtureFillEvidence('BUY', change);
    const result = verifyStage(stage());
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ evidenceAccepted: true, certified: false, liveAllowed: false,
      closedTradeEvidence: { inWindowClosed: 1, sessionLinkedClosed: 0, verifiedClosed: 0, excluded: 1 } });
  });
  it.each([
    { source: 'stored outcome', mismatch: 'a different strategy version', version: '9.0.0' },
    { source: 'stored outcome', mismatch: 'no strategy version', version: null },
    { source: 'rebuilt decision', mismatch: 'a different strategy version', version: '9.0.0' },
    { source: 'rebuilt decision', mismatch: 'no strategy version', version: null },
  ])('excludes a closed trade when the $source has $mismatch', ({ source, version }) => {
    const { report } = settledSessionTrade(false);
    const setVersion = (value: string | null) => run("UPDATE decisions SET report=json_set(report,'$.strategy.version',?) WHERE id=?", value, report.id);
    // Link from the altered decision only for the stored-outcome cases, leaving the immutable outcome hash intact.
    if (source === 'stored outcome') setVersion(version);
    expect(linkClosedTrades(START + 1)).toMatchObject({ linked: 1, verified: 1 });
    setVersion(source === 'stored outcome' ? report.strategy.version : version);

    const result = verifyStage(stage());
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ evidenceAccepted: true, snapshotIntegrity: { ok: true },
      closedTradeEvidence: { inWindowClosed: 1, sessionLinkedClosed: 1, verifiedClosed: 0, excluded: 1, netPnlUnits: '0' } });
  });
  it('excludes a closed trade when the BUY order points to a different decision', () => {
    const { position } = settledSessionTrade();
    run("UPDATE orders SET decision_id='different-decision' WHERE position_id=? AND side='BUY'", position.id);
    const result = verifyStage(stage());
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ evidenceAccepted: true, snapshotIntegrity: { ok: true },
      closedTradeEvidence: { inWindowClosed: 1, sessionLinkedClosed: 0, verifiedClosed: 0, excluded: 1 } });
  });
  it('counts a valid entry with partial and protective sells whose policy or strategy differs from the opening mandate', () => {
    settledSessionTrade();
    rewriteFixtureFillEvidence('SELL', event => {
      event.policyVersion = 999;
      delete event.strategyVersion;
    });
    // A policy accepted after the sampled window cannot replace its opening policy.
    vi.setSystemTime(END + 1);
    acceptPolicy('owner', DEFAULT_POLICY);
    const result = verifyStage(stage());
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ evidenceAccepted: true, certified: false, liveAllowed: false,
      closedTradeEvidence: { inWindowClosed: 1, sessionLinkedClosed: 1, verifiedClosed: 1, excluded: 0 } });
  });
  it('does not count duplicate fill evidence toward the closed-trade cohort', () => {
    settledSessionTrade();
    const fill = rows().find(row => row.action === 'fill.recorded.v1')!;
    audit('oms', 'fill.recorded.v1', JSON.parse(fill.detail!), END);
    const result = verifyStage(stage());
    expect(result.status).toBe(0); // observation receipt remains separate from trade qualification.
    expect(JSON.parse(result.stdout)).toMatchObject({closedTradeEvidence:{inWindowClosed:1, sessionLinkedClosed:0, verifiedClosed:0, excluded:1}});
    market.reset();
  });
  it('rejects final ledger drift and unresolved orders despite a complete sampled window', () => {
    seedCompleteFixture();
    run("UPDATE ledger_entries SET amount_units=amount_units+100 WHERE account=?", PAPER_ACCOUNT);
    run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at)
      VALUES('unresolved-fixture','unresolved-fixture',?,'binance-paper','fixture','BUY','MARKET',1,'SUBMITTED','ENTRY',?,?)`, PAPER_ACCOUNT, END, END);
    const ledgerBefore = all('SELECT * FROM ledger_entries'), ordersBefore = all('SELECT * FROM orders');
    const staged = stage(), before = readFileSync(join(staged, 'mia.db'));
    const result = verifyStage(staged);
    expect(result.status).toBe(1);
    const { manifestSha256, ...body } = JSON.parse(result.stdout);
    expect(body).toMatchObject({observationWindowComplete:true, evidenceAccepted:false, certified:false, liveAllowed:false,
      snapshotIntegrity:{ok:false, ledgerReconciled:false, unitsDivergence:1, unresolvedOrders:1},
      failureReasons:['staged financial reconciliation failed']});
    expect(manifestSha256).toBe(payloadHash(body));
    expect(readFileSync(join(staged, 'mia.db'))).toEqual(before);
    expect(all('SELECT * FROM ledger_entries')).toEqual(ledgerBefore);
    expect(all('SELECT * FROM orders')).toEqual(ordersBefore);
  });
  it('rejects an open position without matching fill evidence or a canonical protective stop', () => {
    seedCompleteFixture();
    run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,planned_risk)
      VALUES('unprotected-fixture',?,'fixture','crypto','LONG','fixture',1,100,95,95,'[]','OPEN',?,5)`, PAPER_ACCOUNT, END);
    const staged = stage(), before = readFileSync(join(staged, 'mia.db'));
    const result = verifyStage(staged);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({observationWindowComplete:true, evidenceAccepted:false,
      snapshotIntegrity:{ok:false, fillMismatchCount:1, missingProtection:1}, certified:false, liveAllowed:false});
    expect(readFileSync(join(staged, 'mia.db'))).toEqual(before);
  });
  it('rejects a mismatched opening mandate and legacy stored LIVE even with a complete audit chain', () => {
    seedCompleteFixture();
    run("UPDATE brainos_session_events SET mandate_json='{}' WHERE version=1");
    setSetting('control', { ...getControl(), mode: 'BOUNDED_LIVE' });
    const staged = stage();
    const result = verifyStage(staged);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({observationWindowComplete:true, evidenceAccepted:false, certified:false,
      liveAllowed:false, mandateMatched:false, paperControl:false,
      failureReasons:['persisted opening mandate mismatch','staged control is not unpaused PAPER']});
  });
  it('rejects a persisted opening event without its atomic owner authorization audit', () => {
    seedCompleteFixture({ recordAuthorization: false });
    const result = verifyStage(stage());
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ observationWindowComplete: true, evidenceAccepted: false,
      mandateMatched: true, ownerAuthorizationMatched: false, certified: false, liveAllowed: false,
      failureReasons: ['missing or mismatched owner opening authorization audit'] });
  });
  it('rejects a claimed observation epoch contradicting the persisted session lease epoch', () => {
    seedCompleteFixture({ recordedLeaseEpoch: 999 });
    const result = verifyStage(stage());
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ observationWindowComplete: true, evidenceAccepted: false,
      ownerAuthorizationMatched: true, recordedLeaseMatched: false, certified: false, liveAllowed: false,
      failureReasons: ['persisted session contradicts sampled lease scope'] });
  });
  it('rejects a newer session version without its persisted later transition', () => {
    seedCompleteFixture();
    run('UPDATE brainos_sessions SET version=2, updated_at=?', END + 1);
    const result = verifyStage(stage());
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ observationWindowComplete: true, evidenceAccepted: false,
      ownerAuthorizationMatched: true, recordedLeaseMatched: false, certified: false, liveAllowed: false,
      failureReasons: ['persisted session contradicts sampled lease scope'] });
  });
  it('rejects same-version mandate drift despite an intact historical owner audit', () => {
    seedCompleteFixture();
    run('UPDATE brainos_sessions SET capital_ceiling=capital_ceiling+1 WHERE version=1');
    const result = verifyStage(stage());
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ observationWindowComplete: true, evidenceAccepted: false,
      mandateMatched: false, ownerAuthorizationMatched: true, closedTradeEvidence: null,
      certified: false, liveAllowed: false, failureReasons: ['persisted opening mandate mismatch'] });
  });
  it('rejects in-window control changes even when the final PAPER control and sample chain look healthy', () => {
    const fence = start();
    const samples = observations();
    tx(() => {
      for (const { ts, detail } of samples) {
        if (ts === START + INTERVAL) {
          vi.setSystemTime(ts - 2);
          updateControl('owner', { pausedNewOrders: true });
          vi.setSystemTime(ts - 1);
          updateControl('owner', { pausedNewOrders: false });
        }
        audit(PAPER_SOAK_ACTOR, PAPER_SOAK_ACTION, { ...detail, leaseEpoch: fence.epoch }, ts);
      }
    });
    vi.setSystemTime(END);
    const result = verifyStage(stage());
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ observationWindowComplete: true, evidenceAccepted: false,
      ownerAuthorizationMatched: true, controlHistoryIntact: false, paperControl: true, liveAllowed: false,
      failureReasons: ['control or mandate authorization changed during sampled window'] });
  });
  it('rejects a closed or replaced session during the sampled window even when PAPER mode is restored', () => {
    seedCompleteFixture();
    run(`INSERT INTO brainos_session_events(session_id, version, from_state, to_state, kind, fence_epoch, ts)
      SELECT session_id, 2, 'RUNNING', 'CLOSED', 'OWNER_CLOSE', fence_epoch, ? FROM brainos_sessions`, START + PAPER_SOAK_MS / 2);
    const result = verifyStage(stage());
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({observationWindowComplete:true, evidenceAccepted:false,
      sessionHistoryIntact:false, failureReasons:['session changed during sampled window']});
  });
  it('permits a session transition after the completed historical sample, without certifying LIVE', () => {
    seedCompleteFixture();
    vi.setSystemTime(END + 1);
    expect(requestPaperSpotClose(END + 1)).toMatchObject({ version: 2, state: 'CLOSING_DRAINING_ENTRIES' });
    const result = verifyStage(stage());
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({sessionHistoryIntact:true, recordedLeaseMatched:true,
      observationWindowComplete:true, evidenceAccepted:true, liveAllowed:false});
  });
  it('never records an offline, unlabeled, or lost-fence sample', () => {
    const fence = start();
    config.offline = true;
    expect(recordPaperSoakObservation(fence, engine)).toBe(false);
    config.offline = false;
    vi.stubEnv('MIA_PAPER_SOAK_REVISION', 'invalid');
    expect(recordPaperSoakObservation(fence, engine)).toBe(false);
    vi.stubEnv('MIA_PAPER_SOAK_REVISION', SHA);
    releaseLease(fence.name, fence.holder, fence.acquired_at, fence.epoch);
    expect(() => recordPaperSoakObservation(fence, engine)).toThrow(/lease lost/);
    expect(samples()).toHaveLength(0);
  });
});
