import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditRecord, verifyAuditChain } from '../src/core/audit.js';
import { spawnSync } from 'node:child_process';
import { config, REPO_ROOT } from '../src/config.js';
import { all, closeDb, openDb, run } from '../src/db/db.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import { acquireOrRenewLease, releaseLease } from '../src/ops/lease.js';
import { authorizePaperSpotSession } from '../src/ops/durableSession.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { recordPaperSoakObservation } from '../src/ops/paperSoak.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { evaluatePaperSoak, PAPER_SOAK_ACTION, PAPER_SOAK_ACTOR, PAPER_SOAK_MS, PAPER_SOAK_MAX_GAP_MS,
  type PaperSoakObservation, type PaperSoakAuditRow } from '../src/qa/paperSoakEvidence.js';
import { seedProtectionCheckpoint } from './helpers.js';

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
    closeDb(); dir = mkdtempSync(join(tmpdir(), 'mia-soak-')); openDb(join(dir, 'mia.db'));
    config.offline = false; vi.stubEnv('MIA_PAPER_SOAK_REVISION', SHA);
    setupOwner('isolated test owner'); acceptPolicy('owner', DEFAULT_POLICY);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    updateControl('owner', { mode: 'PAPER' });
  });
  afterEach(() => {
    vi.unstubAllEnvs(); config.offline = offline; vi.useRealTimers(); closeDb(); rmSync(dir, { recursive: true, force: true });
  });
  function start() {
    const fence = acquireOrRenewLease('engine', 'soak-leader', 60_000)!;
    vi.setSystemTime(START); seedProtectionCheckpoint(fence);
    authorizePaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 360, authorizedBy: 'owner' });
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
  it('audits a staged encrypted backup without opening or modifying the active database', () => {
    const fence = start();
    expect(recordPaperSoakObservation(fence, engine)).toBe(true);
    const key = Buffer.alloc(32, 7), evidence = Buffer.alloc(32, 8);
    const backup = createBackup({ dir, key });
    config.offline = true;
    const staged = join(dir, 'staged');
    stageBackupRestore(join(dir, backup.file), staged, key, evidence);
    const before = readFileSync(join(staged, 'mia.db'));
    const result = spawnSync(process.execPath, ['--import','tsx','server/src/qa/verify-paper-soak.ts',staged,SHA,'1'],
      { cwd:REPO_ROOT, encoding:'utf8', env:{PATH:process.env.PATH, MIA_OFFLINE:'1', MIA_AUTH_MODE:'passphrase'}, timeout:15_000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({observationWindowComplete:false, certified:false, liveAllowed:false, samples:1});
    expect(readFileSync(join(staged, 'mia.db'))).toEqual(before);
    expect(samples()).toHaveLength(1);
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
