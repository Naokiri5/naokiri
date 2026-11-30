import { storageBlocksEntries, storageStatus } from './storage.js';
import { all, get, isDbOpen, readSnapshot } from '../db/db.js';
import { SCHEMA_VERSION } from '../db/migrations.js';
import { providers } from '../providers/http.js';
import { currentPolicy } from '../risk/policy.js';
import { notify } from '../notify/notify.js';
import { journal } from '../journal/journal.js';
import { config } from '../config.js';
import { canonicalActiveStop, unreconciledPaperOrders } from '../exec/recovery.js';
import { openPositionIncidentForAccount } from '../exec/incidents.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { isShuttingDown } from './shutdown.js';
import { currentLease } from './lease.js';
import { ownsFenceAt } from './leaseContract.js';
import { laneCheckpoint } from './laneCheckpoint.js';
import { currentProtectionCheckpoint, currentProtectionHeartbeat, protectionCheckpointMatchesMonitor, protectionMaxAgeMs } from './protectionHealth.js';
import { runtimeIntegrityStatus } from './runtimeIntegrity.js';

export { protectionIntervalMs } from './protectionHealth.js';
export const READINESS_PATHS = ['/api/ready', '/api/health/ready'] as const;

/**
 * Readiness for an always-on paper server (Phase 1). `ready` answers one question for a supervisor or load balancer:
 * "is this process healthy enough to keep running?" Each check is pass / fail / skip / info; only `fail` makes the
 * process not ready. The response is unauthenticated, so it carries states and ages only — never error text, symbols,
 * balances or provider messages.
 */
export type CheckStatus = 'pass' | 'fail' | 'skip' | 'info';
export interface Check { name: string; status: CheckStatus; detail: string }
export interface EngineView { running: boolean; role: 'STOPPED' | 'LEADER' | 'STANDBY'; startedAt: number; lastTickerAt: number; lastScanAt: number; lastMonitorAt: number; monitorFailing: boolean; instanceId?: string }

/** A lane is stale after three of its intervals. */
export const staleAfter = () => ({ tickerMs: config.tickerIntervalMs * 3, scanMs: config.scanIntervalMs * 3, monitorMs: protectionMaxAgeMs() });
const secs = (ms: number) => `${Math.round(ms / 1000)}s`;

function laneCheck(name: string, lastAt: number, limitMs: number, e: EngineView, nowTs: number): Check {
  if (!Number.isSafeInteger(nowTs) || nowTs <= 0 || !Number.isSafeInteger(lastAt) ||
      lastAt < 0 || lastAt > nowTs) return { name, status: 'fail', detail: 'invalid lane timestamp' };
  if (lastAt > 0) {
    const age = nowTs - lastAt;
    return age <= limitMs ? { name, status: 'pass', detail: `last run ${secs(age)} ago` } : { name, status: 'fail', detail: `stale: last run ${secs(age)} ago (limit ${secs(limitMs)})` };
  }
  if (!Number.isSafeInteger(e.startedAt) || e.startedAt <= 0 || e.startedAt > nowTs)
    return { name, status: 'fail', detail: 'invalid startup timestamp' };
  return nowTs - e.startedAt <= limitMs ? { name, status: 'pass', detail: 'starting (within grace period)' } : { name, status: 'fail', detail: `no run since start ${secs(nowTs - e.startedAt)} ago` };
}

export function readiness(e: EngineView, nowTs = Date.now()) {
  const checks: Check[] = [];
  // A shutting-down process must not reopen SQLite merely to answer readiness.
  if (isShuttingDown()) return { ready: false, at: nowTs, schema: SCHEMA_VERSION,
    role: config.offline ? 'OFFLINE' : e.role,
    checks: [{ name: 'lifecycle', status: 'fail', detail: 'process draining' } satisfies Check] };
  // A probe is not allowed to create/reopen a lost database or repair state.
  if (!isDbOpen()) return { ready: false, at: nowTs, schema: SCHEMA_VERSION, role: config.offline ? 'OFFLINE' : e.role,
    checks: [{ name: 'database', status: 'fail', detail: 'database unavailable' } satisfies Check] };
  try {
    const v = get<{ v: number | null }>('SELECT MAX(version) v FROM schema_migrations')?.v ?? 0;
    checks.push(v === SCHEMA_VERSION ? { name: 'database', status: 'pass', detail: `schema v${v}` } : { name: 'database', status: 'fail', detail: `schema v${v}, expected v${SCHEMA_VERSION}` });
  } catch { checks.push({ name: 'database', status: 'fail', detail: 'database unavailable' }); }

  try {
    readSnapshot(() => {
      checks.push(unreconciledPaperOrders()
        ? { name: 'paper recovery', status: 'fail', detail: 'paper orders require reconciliation' }
        : { name: 'paper recovery', status: 'pass', detail: 'no unresolved paper orders' });
      const open = all<{ id: string }>("SELECT id FROM positions WHERE account=? AND status='OPEN'", PAPER_ACCOUNT);
      if (openPositionIncidentForAccount(PAPER_ACCOUNT) || open.some(p => !canonicalActiveStop(p.id))) {
        checks.push({ name: 'position protection', status: 'fail', detail: 'open paper positions have unverified protection' });
      }
    });
  } catch { checks.push({ name: 'paper recovery', status: 'fail', detail: 'paper recovery state unavailable' }); }

  const lim = staleAfter();
  if (config.offline) {
    checks.push({ name: 'engine', status: 'skip', detail: 'offline mode: market polling disabled' });
  } else if (!e.running || e.role === 'STOPPED') {
    checks.push({ name: 'engine', status: 'fail', detail: 'engine not running' });
  } else {
    // Check the persisted fence and protection result together, not the cached role.
    // A standby may be healthy only with a genuinely current other leader.
    try {
      const { lease, checkpoint } = readSnapshot(() => ({ lease: currentLease('engine'), checkpoint: laneCheckpoint('protection') }));
      const ownerMatches = typeof e.instanceId === 'string' && e.instanceId.length > 0 && lease &&
        (e.role === 'LEADER' ? lease.holder === e.instanceId : lease.holder !== e.instanceId);
      const fenced = !!lease && ownerMatches && ownsFenceAt(lease, lease, nowTs);
      checks.push(fenced
        ? { name: 'engine', status: e.role === 'LEADER' ? 'pass' : 'info', detail: e.role === 'LEADER' ? 'leader' : 'standby: another instance holds the engine lease' }
        : { name: 'engine', status: 'fail', detail: 'engine lease unavailable or not current' });
      const durable = fenced && !!lease && currentProtectionCheckpoint(checkpoint, lease, nowTs);
      const local = currentProtectionHeartbeat(e.lastMonitorAt, e.monitorFailing, nowTs);
      const localMatches = local && protectionCheckpointMatchesMonitor(checkpoint, e.lastMonitorAt);
      if (e.role === 'LEADER') {
        checks.push(laneCheck('tickers', e.lastTickerAt, lim.tickerMs, e, nowTs));
        checks.push(e.monitorFailing ? { name: 'monitor', status: 'fail', detail: 'last position-monitor pass failed' }
          : durable && localMatches ? laneCheck('monitor', e.lastMonitorAt, lim.monitorMs, e, nowTs)
            : { name: 'monitor', status: 'fail', detail: 'no current-generation completed protection pass' });
        checks.push(laneCheck('scanner', e.lastScanAt, lim.scanMs, e, nowTs));
      } else {
        checks.push(durable ? { name: 'monitor', status: 'pass', detail: 'active leader has a current protection checkpoint' }
          : { name: 'monitor', status: 'fail', detail: 'active leader protection checkpoint unavailable' });
      }
    } catch {
      checks.push({ name: 'engine', status: 'fail', detail: 'engine lease or protection checkpoint unavailable' });
    }
    // Use the incumbent periodic integrity latch; never run a full historical scan per public probe.
    try {
      const integrity = runtimeIntegrityStatus(nowTs);
      if (!integrity.ok) checks.push({ name: 'runtime integrity', status: 'fail', detail: 'stored integrity evidence failed or expired' });
      else checks.push({ name: 'runtime integrity', status: integrity.record ? 'pass' : 'info',
        detail: integrity.record ? 'last integrity verification passed' : 'integrity verification not recorded' });
    } catch { checks.push({ name: 'runtime integrity', status: 'fail', detail: 'integrity evidence unavailable' }); }
  }
  const ps = providers().filter((p) => p.status !== 'DISABLED');
  checks.push({ name: 'providers', status: 'info', detail: `${ps.filter((p) => p.status === 'LIVE').length}/${ps.length} live` });
  try {
    checks.push({ name: 'risk policy', status: 'info', detail: currentPolicy() ? 'accepted' : 'not accepted (no paper entries until accepted)' });
  } catch { checks.push({ name: 'risk policy', status: 'fail', detail: 'risk policy unavailable' }); }
  const storage = storageStatus(nowTs);
  if (storage.level !== 'NOT_APPLICABLE') {
    const pct = storage.freeBytes !== null && storage.totalBytes ? `${Math.round((storage.freeBytes / storage.totalBytes) * 100)}% free` : 'free space unknown';
    checks.push({ name: 'storage', status: storage.level === 'OK' ? 'pass' : storage.level === 'LOW' ? 'info' : 'fail',
      detail: storage.level === 'OK' ? pct : `${storage.level.toLowerCase()}: ${pct}; new entries ${storageBlocksEntries(storage) ? 'blocked' : 'allowed'}` });
  }
  return { ready: !checks.some((c) => c.status === 'fail'), at: nowTs, schema: SCHEMA_VERSION, role: config.offline ? 'OFFLINE' : e.role, checks };
}

/**
 * Scan-stall watchdog: the leader alerts once (CRITICAL) when the scanner stops completing, and once more when it
 * recovers. A stall never opens positions or relaxes risk: it only tells the owner the engine is not scanning.
 */
let stalled = false;
export function checkScanStall(e: EngineView, nowTs = Date.now()): 'OK' | 'STALLED' | 'RECOVERED' | 'IDLE' {
  if (config.offline || !e.running || e.role !== 'LEADER') return 'IDLE';
  const c = laneCheck('scanner', e.lastScanAt, staleAfter().scanMs, e, nowTs);
  if (c.status === 'fail' && !stalled) { stalled = true; notify('CRITICAL', 'Scanner stalled', `The market scanner has not completed: ${c.detail}. No new paper entries are being evaluated.`, 'watchdog'); journal('SYSTEM', `Watchdog: scanner stalled (${c.detail})`); return 'STALLED'; }
  if (c.status === 'pass' && stalled) { stalled = false; notify('INFO', 'Scanner recovered', 'The market scanner is completing cycles again.', 'watchdog'); journal('SYSTEM', 'Watchdog: scanner recovered'); return 'RECOVERED'; }
  return stalled ? 'STALLED' : 'OK';
}
export const _resetWatchdog = () => { stalled = false; };
