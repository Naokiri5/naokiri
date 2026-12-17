import { ensureRules, refreshTickers, refreshDeep, refreshBackground, refreshBooks } from '../market/fabric.js';
import { scanOnce } from '../market/scanner.js';
import { evaluateShadowChoices, freezeChoiceEvidence, MAX_SHADOW_CANDIDATES } from '../choice/arbitration.js';
import { runDualResearchPass } from '../choice/dualRuntime.js';
import { recordShadowChoice } from '../ditas/memory.js';
import { uid } from '../core/util.js';
import { monitorPositions, expireApprovals, submitEntry, queueForApproval } from '../exec/oms.js';
import { paperSettlementCursor } from '../exec/fillEvents.js';
import { refreshNews } from '../news/news.js';
import { scanPrints } from '../whales/prints.js';
import { checkStrategyHealth } from '../lab/lab.js';
import { getControl, displayMode } from '../core/mode.js';
import { accountState, checkpointPortfolioMarks, openPositions } from '../portfolio/ledger.js';
import { currentPolicy } from '../risk/policy.js';
import { notify } from '../notify/notify.js';
import { journal } from '../journal/journal.js';
import { refreshBrainSnapshot } from '../knowledge/brain.js';
import { beginLearningCycle, completeLearningCycle, deferLearningCycle, failLearningCycle,
  internalProcessOverview, recordAutonomicObservation, resetInternalProcesses } from '../knowledge/cognitive/internalProcesses.js';
import { recentInternalLearningEvidence, registerDirectionForecast, registerFirstTouchForecast } from '../ditas/service.js';
import { verifyDueForecasts } from '../ditas/forecastVerifier.js';
import { linkClosedTrades } from '../ditas/tradeOutcomes.js';
import { refreshOutcomeHashCheck } from '../ditas/evidenceIntegrity.js';
import { refreshSupportDiscounts } from '../workers/reliability.js';
import { refreshSettingsCapabilitySnapshot } from '../knowledge/settingsCapabilities.js';
import { CAPABILITY_REFRESH_INTERVAL_MS } from '../knowledge/capabilitySnapshot.js';
import { bus } from '../core/bus.js';
import { config } from '../config.js';
import type { DecisionReport } from '../decision/engine.js';
import { acquireOrRenewLease, ownsLease, releaseLease, LeaseLostError, type LeaseFence } from '../ops/lease.js';
import { claimLaneCheckpoint, finishLaneCheckpoint, type LaneClaim } from '../ops/laneCheckpoint.js';
import { checkScanStall, protectionIntervalMs, staleAfter } from '../ops/readiness.js';
import { currentProtectionHeartbeat, hasCurrentProtection, protectionMaxAgeMs } from '../ops/protectionHealth.js';
import { takeoverIntegrity } from '../ops/integrity.js';
import { assertAuthoritativeWriter } from '../ops/financialWriter.js';
import { recordPaperSoakObservation } from '../ops/paperSoak.js';
import { refreshRuntimeIntegrity, runtimeIntegrityDue, runtimeIntegrityStatus, storeIntegrityResult } from '../ops/runtimeIntegrity.js';
import { isShuttingDown } from '../ops/shutdown.js';
import { drainExpiredMandate, durableSessionStatus, finishDurableClose, recoverDurableSessionAfterTakeover } from '../ops/durableSession.js';
import { maybeScheduledBackup } from '../ops/backup.js';
import { storageBlocksEntries, storageStatus } from '../ops/storage.js';
import { compactConsensusEvidence } from '../qci/retention.js';
import { record } from '../core/latency.js';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

/** Part 26 funded (paper) bot runtime + Part 33 hot/background lanes. */
export const botStatus = {
  startedAt: 0, running: false, cycles: 0, lastTickerAt: 0, lastScanAt: 0, lastNewsAt: 0, lastPrintsAt: 0,
  lastError: null as string | null, entriesToday: 0, decisionsTotal: 0,
  /** Last position-monitor pass that completed without an error; monitorFailing is true while the latest pass threw. */
  lastMonitorAt: 0, monitorFailing: false,
  /** Early opportunity scans started because a position settled (continuous multi-trade). */
  settlementRescans: 0, lastSettlementRescanAt: 0,
  /** Bounded mode: lanes run only when an external caller invokes runBoundedTick; no perpetual timers. */
  boundedMode: false, lastBoundedTickAt: 0,
  /** Single-runner lock: only the LEADER (holder of the 'engine' lease) runs the lanes; a STANDBY copy keeps retrying. */
  role: 'STOPPED' as 'STOPPED' | 'LEADER' | 'STANDBY', instanceId: `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`,
};
export const ENGINE_LEASE = 'engine';
/** Lease lifetime: three ticker intervals (minimum 45 s), so one slow tick never hands the engine to another copy. */
export const engineLeaseTtlMs = () => (config.offline && config.engineLeaseTtlMs) || Math.max(45_000, config.tickerIntervalMs * 3);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
let activeLease: LeaseFence | null = null;
let takeoverRefused = false;
let lastScannedSettlementCursor = 0;

// Coalesce evidence invalidations outside the protective call stack. The
// authenticated existing stream carries no balances, positions or authority.
let cognitiveTelemetryQueued = false;
function queueCognitiveTelemetry() {
  if (cognitiveTelemetryQueued) return;
  cognitiveTelemetryQueued = true;
  setImmediate(() => {
    cognitiveTelemetryQueued = false;
    try { bus.publish('cognitive', { kind: 'INTERNAL_PROCESSES_CHANGED' }); }
    catch { console.error('Cognitive telemetry publication failed'); }
  });
}
function clearCognitiveEvidence() {
  resetInternalProcesses();
  queueCognitiveTelemetry();
}
let lastProtectionSample = performance.eventLoopUtilization();
let lastReflectionSample = performance.eventLoopUtilization();
function observeProtection(failed = false, reflection = false) {
  const sample = performance.eventLoopUtilization();
  const busy = performance.eventLoopUtilization(sample, reflection ? lastReflectionSample : lastProtectionSample).utilization;
  if (reflection) lastReflectionSample = sample;
  else lastProtectionSample = sample;
  const t0 = performance.now();
  const observation = recordAutonomicObservation({
    now: Date.now(), monitorAt: botStatus.lastMonitorAt,
    monitorMaxAgeMs: staleAfter().monitorMs, monitorFailing: botStatus.monitorFailing || failed || lanes.protection.error !== null,
    eventLoopUtilization: busy,
  });
  record('bot.cognitive.observation', performance.now() - t0);
  queueCognitiveTelemetry();
  return observation;
}

function setEngineRole(role: 'LEADER' | 'STANDBY') {
  if (isShuttingDown() || !botStatus.running || botStatus.role === role) return;
  const previous = botStatus.role;
  clearCognitiveEvidence();
  botStatus.role = role;
  try {
    journal('SYSTEM', role === 'LEADER' ? `Engine lease acquired by ${botStatus.instanceId}` : `Engine on standby: ${botStatus.instanceId}`);
    if (previous === 'LEADER') notify('CRITICAL', 'Engine lease lost', `${botStatus.instanceId} lost scheduling authority.`, 'engine-lease');
  } catch (error) { botStatus.lastError = `lease reporting: ${errorText(error)}`; }
}

function holdEngine(): LeaseFence | null {
  if (isShuttingDown() || !botStatus.running || takeoverRefused) return null;
  try {
    const lease = acquireOrRenewLease(ENGINE_LEASE, botStatus.instanceId, engineLeaseTtlMs());
    if (lease) {
      // Reacquiring an expired lease starts a new generation even when this process was the previous holder.
      if (activeLease?.acquired_at !== lease.acquired_at || activeLease?.epoch !== lease.epoch) {
        if (!takeoverAllowed(lease)) return null;
        lastScannedSettlementCursor = 0;
        // A new fencing epoch cannot inherit protection or learning evidence
        // from a previous lease, even if the holder and role are unchanged.
        botStatus.lastMonitorAt = 0;
        botStatus.monitorFailing = false;
        lastProtectionSample = performance.eventLoopUtilization();
        lastReflectionSample = lastProtectionSample;
        clearCognitiveEvidence();
      }
      activeLease = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
      setEngineRole('LEADER');
      return activeLease;
    }
  } catch (error) { botStatus.lastError = `lease: ${errorText(error)}`; }
  activeLease = null;
  setEngineRole('STANDBY');
  return null;
}

/** Verify persisted paper state and expire orphaned approvals before the scheduler starts a new generation. */
function takeoverAllowed(lease: LeaseFence): boolean {
  let failed: ReturnType<typeof takeoverIntegrity>['checks'];
  try {
    const result = takeoverIntegrity();
    // Recording the result is bookkeeping: a failed write must not refuse takeover (that would leave open positions
    // unmonitored). The background lane stores a fresh result on its first pass, since a missing record is due.
    try { storeIntegrityResult(result, 'takeover', Date.now(), lease); } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      botStatus.lastError = `runtime-integrity store: ${errorText(error).slice(0, 200)}`;
    }
    failed = result.checks.filter((check) => !check.ok);
    const protectionMayContinue = failed.length > 0 && failed.every((check) => check.entriesOnly === true);
    if (result.ok || protectionMayContinue) {
      expireApprovals(lease);
      try { recoverDurableSessionAfterTakeover(lease); } catch (error) {
        if (error instanceof LeaseLostError) throw error;
        // The previous session cannot authorize this lease generation. Keep paper protection running.
        botStatus.lastError = `session recovery: ${errorText(error).slice(0, 200)}`;
      }
      if (protectionMayContinue) {
        botStatus.lastError = 'integrity: historical fill-price discrepancy blocks new entries';
        try {
          journal('SYSTEM', 'Engine took over with new entries paused', undefined, { checks: failed });
          notify('CRITICAL', 'New entries paused: historical fill evidence', 'Position protection continues while settled fill prices are reconciled.', 'engine-lease');
        } catch { /* the integrity latch still blocks entry */ }
      }
      return true;
    }
  } catch (error) {
    if (error instanceof LeaseLostError) throw error;
    failed = [{ name: 'takeover verification', ok: false, detail: errorText(error).slice(0, 200) }];
  }
  takeoverRefused = true;
  try { releaseLease(lease.name, lease.holder, lease.acquired_at, lease.epoch); } catch { /* lease simply expires */ }
  stopBot(); botStatus.lastError = `integrity: ${failed.map((c) => `${c.name}: ${c.detail}`).join('; ')}`;
  try {
    journal('SYSTEM', `Engine refused takeover: integrity checks failed (${failed.map((c) => c.name).join(', ')})`, undefined, { checks: failed });
    notify('CRITICAL', 'Engine stopped: integrity check failed', `${failed.map((c) => c.name).join(', ')} failed before ${botStatus.instanceId} could take over the engine. Nothing was repaired; open paper positions are not monitored until the owner investigates and restarts.`, 'engine-lease');
  } catch { /* database unusable: lastError still records why */ }
  return false;
}
function stillLeader(lease: LeaseFence): boolean {
  if (isShuttingDown() || !botStatus.running || activeLease?.acquired_at !== lease.acquired_at || activeLease?.epoch !== lease.epoch) return false;
  try { if (ownsLease(lease)) return true; } catch (error) { botStatus.lastError = `lease: ${errorText(error)}`; }
  activeLease = null;
  setEngineRole('STANDBY');
  return false;
}

export function activeEngineFence(): LeaseFence | null {
  return activeLease && stillLeader(activeLease) ? activeLease : null;
}

function laneStatus(priority: 'protective' | 'entry' | 'background') {
  return { priority, inFlight: false, startedAt: 0, completedAt: 0, failedAt: 0, error: null as string | null };
}
const lanes = {
  protection: laneStatus('protective'),
  positionBooks: laneStatus('protective'),
  ticker: laneStatus('entry'),
  scan: laneStatus('entry'),
  background: laneStatus('background'),
  research: { ...laneStatus('background'), deferredAt: 0, deferReason: null as string | null },
};
let timers: NodeJS.Timeout[] = [];

export type LaneName = keyof typeof lanes;
/** What one lane invocation did. FAILED never certifies protection; SKIPPED means the pass did not run. */
export type LaneRun = { status: 'COMPLETED' | 'FAILED' | 'SKIPPED'; reason: string | null };
const skipped = (reason: string): LaneRun => ({ status: 'SKIPPED', reason });

async function runLane(name: LaneName, pass: (lease: LeaseFence) => void | Promise<void>): Promise<LaneRun> {
  const lane = lanes[name];
  if (isShuttingDown()) return skipped('SHUTTING_DOWN');
  if (lane.inFlight) return skipped('IN_FLIGHT');
  if (!botStatus.running) return skipped('NOT_RUNNING');
  const lease = holdEngine();
  if (!lease) return skipped('STANDBY');
  lane.inFlight = true;
  lane.startedAt = Date.now();
  const started = performance.now();
  let claim: LaneClaim | null = null;
  try {
    try {
      claim = claimLaneCheckpoint(name, lease);
      if (!claim && lane.priority !== 'protective') {
        lane.failedAt = Date.now(); lane.error = 'durable lane attempt unresolved';
        botStatus.lastError = `${name}: ${lane.error}`; return { status: 'FAILED', reason: lane.error };
      }
    } catch (error) {
      if (error instanceof LeaseLostError || lane.priority !== 'protective') throw error;
      // The existing live leader must still attempt protective monitoring when only
      // checkpoint bookkeeping fails. This does not certify remote workflow readiness.
      lane.error = 'protective lane checkpoint unavailable'; botStatus.lastError = `${name}: ${lane.error}`;
    }
    if (!stillLeader(lease)) return skipped('LEASE_LOST');
    await pass(lease);
    if (!stillLeader(lease)) return { status: 'FAILED', reason: 'LEASE_LOST' };
    const completedAt = Date.now();
    // Protective exits are never interrupted by this diagnostic deadline.
    // A delayed or clock-regressed pass cannot, however, certify new risk.
    if (name === 'protection' && (!currentProtectionHeartbeat(lane.startedAt, false, completedAt) ||
        performance.now() - started > protectionMaxAgeMs())) throw new Error('protection lane completion exceeded its freshness deadline');
    // Never advertise a successful protection heartbeat if the durable attempt
    // could not be claimed or completed. The actual exit pass above still ran.
    if (!claim || !finishLaneCheckpoint(claim, 'COMPLETED')) throw new Error('lane checkpoint completion unavailable');
    if (name === 'protection' && !hasCurrentProtection(lease, Date.now(), completedAt))
      throw new Error('completed protection checkpoint no longer current');
    lane.completedAt = completedAt; lane.error = null;
    if (name === 'protection') {
      botStatus.lastMonitorAt = completedAt;
      botStatus.monitorFailing = false;
    }
    return { status: 'COMPLETED', reason: null };
  } catch (error) {
    if (error instanceof LeaseLostError) { stillLeader(lease); return { status: 'FAILED', reason: 'LEASE_LOST' }; }
    if (claim && stillLeader(lease)) {
      try { finishLaneCheckpoint(claim, 'FAILED'); } catch { /* unresolved checkpoint remains; do not replay */ }
    }
    lane.failedAt = Date.now();
    if (name === 'protection') botStatus.monitorFailing = true;
    lane.error = errorText(error);
    botStatus.lastError = `${name}: ${lane.error}`;
    return { status: 'FAILED', reason: lane.error };
  } finally {
    lane.inFlight = false;
    record(`bot.${name}`, performance.now() - started);
    if (name === 'protection' && stillLeader(lease)) {
      try { observeProtection(lane.error !== null); }
      catch { console.error('Cognitive protection observation failed'); }
    }
  }
}

function onDecision(r: DecisionReport, lease: LeaseFence | null = activeLease) {
  if (isShuttingDown() || !lease || !stillLeader(lease)) return;
  botStatus.decisionsTotal++;
  const now = Date.now();
  if (!currentProtectionHeartbeat(botStatus.lastMonitorAt, botStatus.monitorFailing, now) ||
      !hasCurrentProtection(lease, now, botStatus.lastMonitorAt)) return;
  try {
    if (r.decision === 'PAPER_TRADE') {
      const result = submitEntry(r, 'bot', undefined, lease);
      if (result.ok) botStatus.entriesToday++;
    } else if (r.decision === 'APPROVED_FOR_USER_CONFIRMATION') queueForApproval(r, lease);
  } catch (error) {
    if (!(error instanceof LeaseLostError)) throw error;
    stillLeader(lease);
  }
}

/**
 * Wake the existing scan lane when a committed settlement is newer than its last completed scan. A settlement
 * during the cooldown remains due unless an ordinary scan catches up first. The scan still applies the full risk gate.
 */
export const SETTLEMENT_RESCAN_MIN_MS = 10_000;
function wakeScanForSettlement(lease: LeaseFence, nowTs = Date.now()) {
  if (isShuttingDown() || !botStatus.lastTickerAt || nowTs - botStatus.lastSettlementRescanAt < SETTLEMENT_RESCAN_MIN_MS ||
      paperSettlementCursor() <= lastScannedSettlementCursor || !stillLeader(lease)) return;
  // Bounded mode never starts work outside a tick's gates; that tick's own scan covers the settlement.
  if (botStatus.boundedMode) return;
  botStatus.lastSettlementRescanAt = nowTs; botStatus.settlementRescans++;
  setImmediate(() => { if (stillLeader(lease)) void scanLane(); });
}

const protectionLane = () => runLane('protection', (lease) => {
  try {
    monitorPositions(undefined, lease);
  } catch (error) {
    if (!(error instanceof LeaseLostError)) botStatus.monitorFailing = true;
    throw error;
  }
  // An expired mandate revokes entry authority without the owner present; exits keep running.
  // Contained so a clock regression cannot skip the drain completion or the watchdog below; entries stay denied.
  try {
    const versionBefore = durableSessionStatus()?.version;
    if (drainExpiredMandate()?.version !== versionBefore) bus.publish('bot', botStatusView());
  } catch (error) { botStatus.lastError = `mandate expiry: ${errorText(error)}`; }
  if (durableSessionStatus()?.state === 'CLOSING_DRAINING_ENTRIES') {
    try {
      finishDurableClose(undefined, lease);
      bus.publish('bot', botStatusView());
    } catch (error) {
      if (!(error instanceof Error) || !['SESSION_DRAIN_RECONCILIATION_INCOMPLETE', 'SESSION_NOT_DRAINING'].includes(error.message)) throw error;
    }
  }
  try { checkScanStall(botStatus); } catch (error) { botStatus.lastError = `watchdog: ${errorText(error)}`; }
  wakeScanForSettlement(lease);
  // Settlement and durable drain work must run even when a risk checkpoint cannot be updated.
  try {
    checkpointPortfolioMarks(lease);
  } catch (error) {
    if (!(error instanceof LeaseLostError)) botStatus.monitorFailing = true;
    throw error;
  }
});

const booksLane = () => runLane('positionBooks', async () => {
  await refreshBooks(openPositions().map((p) => p.instrument));
});

const hotLane = () => runLane('ticker', async (lease) => {
  try { expireApprovals(lease); } catch (error) {
    if (error instanceof LeaseLostError) throw error;
    botStatus.lastError = `approvals: ${errorText(error)}`;
  }
  try { await ensureRules(); } catch (error) { botStatus.lastError = `rules: ${errorText(error)}`; }
  if (!stillLeader(lease)) return;
  await refreshTickers();
  if (stillLeader(lease)) botStatus.lastTickerAt = Date.now();
});

/**
 * Single coalescing scan scheduler: at most one pass is in flight. A wake (settlement rescan, interval tick, startup)
 * that arrives mid-pass is not lost; it sets scanDirty, and when the pass ends exactly one more pass is scheduled,
 * however many wakes arrived. The rerun requires a running bot that is still the leader; the interval stays the safety net.
 */
let scanDirty = false;
async function scanLane() {
  if (isShuttingDown() || !botStatus.running || !botStatus.lastTickerAt) return;
  if (lanes.scan.inFlight) { if (botStatus.running) scanDirty = true; return; }
  await scanPass();
  if (!scanDirty) return;
  scanDirty = false;
  if (botStatus.running && activeLease && stillLeader(activeLease)) setImmediate(() => { void scanLane(); });
}
function scanPass(deadline?: number) {
  return runLane('scan', async (lease) => {
    let budgetStopped = false;
    const keepGoing = () => {
      if (deadline !== undefined && performance.now() >= deadline) { budgetStopped = true; return false; }
      return stillLeader(lease);
    };
    await refreshDeep();
    if (!stillLeader(lease)) return;
    const shadowEnabled = process.env.MIA_CHOICE_SHADOW !== '0';
    const startedAt = Date.now(), control = getControl(), policy = currentPolicy()?.version;
    const observed: ReturnType<typeof freezeChoiceEvidence>[] = [];
    let totalReportsObserved = 0;
    const { settlementCursor } = await scanOnce((report, snapshotId) => {
      totalReportsObserved++;
      if (shadowEnabled && observed.length < MAX_SHADOW_CANDIDATES) observed.push(freezeChoiceEvidence(report, snapshotId));
      onDecision(report, lease);
    }, keepGoing);
    if (!stillLeader(lease)) return;
    // A scan cut short by the tick budget is not a completed scan: keep the settlement cursor unadvanced.
    if (budgetStopped) throw new Error('SCAN_BUDGET_EXHAUSTED');
    lastScannedSettlementCursor = settlementCursor;
    if (shadowEnabled) {
      const completedAt = Date.now();
      const currentControl = getControl();
      const roundId = totalReportsObserved ? uid('choice') :
        `choice-empty-${control.mode}-${Math.floor(completedAt / (15 * 60_000))}`;
      try {
        recordShadowChoice(evaluateShadowChoices(observed, {
          roundId, startedAt, completedAt, mode: control.mode, totalReportsObserved,
          modeChanged: currentControl.mode !== control.mode || currentControl.updatedAt !== control.updatedAt,
          policyChanged: currentPolicy()?.version !== policy,
        }), lease);
      } catch (error) {
        if (error instanceof LeaseLostError) throw error;
        botStatus.lastError = `choice: ${errorText(error)}`;
      }
    }
    botStatus.lastScanAt = Date.now();
    botStatus.cycles++;
    bus.publish('bot', botStatusView());
  });
}

let lastResearchSample = performance.eventLoopUtilization();
function researchLane() {
  const sample = performance.eventLoopUtilization();
  const busy = performance.eventLoopUtilization(sample, lastResearchSample).utilization;
  lastResearchSample = sample;
  if (isShuttingDown() || !botStatus.running || botStatus.role !== 'LEADER' || !activeEngineFence()) return;
  const autonomic = recordAutonomicObservation({
    now: Date.now(), monitorAt: botStatus.lastMonitorAt,
    monitorMaxAgeMs: staleAfter().monitorMs, monitorFailing: botStatus.monitorFailing || lanes.protection.error !== null,
    eventLoopUtilization: busy,
  });
  queueCognitiveTelemetry();
  if (!autonomic.researchAllowed) {
    lanes.research.deferredAt = Date.now();
    lanes.research.deferReason = autonomic.reason;
    return;
  }
  return runLane('research', async (lease) => {
    lanes.research.deferReason = null;
    const startedAt = Date.now();
    const { deep, directionForecastCaptures } = await runDualResearchPass(undefined, startedAt, () => stillLeader(lease));
    if (!stillLeader(lease) || storageBlocksEntries(storageStatus())) return;
    for (const { forecast, inputLineage } of directionForecastCaptures) registerDirectionForecast(forecast, lease, inputLineage);
    // First-touch shadow forecasts register only from a DEEP result that completed in this same pass.
    if (deep.successAt !== startedAt || !deep.result) return;
    for (const evidence of Object.values(deep.result.adaptiveEvidence)) {
      if (evidence.firstTouch) registerFirstTouchForecast(evidence.firstTouch, lease);
    }
  });
}

/**
 * Re-run the takeover integrity checks when due (ops/runtimeIntegrity.ts). Yields first so due protection timers run
 * before a synchronous check of the whole database; alerts once when the result turns from clean to failed.
 */
async function runtimeIntegrityPass(lease: LeaseFence) {
  if (!runtimeIntegrityDue(Date.now(), lease)) return;
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (!stillLeader(lease)) return;
  const wasOk = runtimeIntegrityStatus().record?.ok;
  const t0 = performance.now();
  try {
    const record = refreshRuntimeIntegrity(takeoverIntegrity, Date.now(), lease);
    if (record) {
      try { recordPaperSoakObservation(lease, botStatus); }
      catch { botStatus.lastError = 'paper-soak: observation not recorded'; }
    }
    if (record && !record.ok && wasOk !== false) {
      const failed = record.failed.map((f) => f.name).join(', ');
      try {
        journal('SYSTEM', `Runtime integrity check failed (${failed}); new entries paused`, undefined, { failed: record.failed });
        notify('CRITICAL', 'New entries paused: integrity check failed', `${failed} failed on ${botStatus.instanceId}. Protection and exits continue; new entries stay paused until the check passes.`, 'engine-lease');
      } catch { /* the stored result already pauses entries */ }
    }
  } catch (error) {
    if (error instanceof LeaseLostError) throw error;
    botStatus.lastError = `runtime-integrity: ${errorText(error).slice(0, 200)}`;
  } finally { record('ops.runtime_integrity', performance.now() - t0); }
}

const backgroundLane = () => runLane('background', async (lease) => {
  try { await refreshBackground(); } catch { /* tracked per provider */ }
  try { await scanPrints(); botStatus.lastPrintsAt = Date.now(); } catch { /* tracked */ }
  if (Date.now() - botStatus.lastNewsAt > 5 * 60_000) { try { await refreshNews(); botStatus.lastNewsAt = Date.now(); } catch { /* tracked */ } }
  if (!stillLeader(lease)) return;
  try { refreshBrainSnapshot(); } catch (error) { botStatus.lastError = `brain: ${errorText(error).slice(0, 200)}`; }
  try { refreshSettingsCapabilitySnapshot(); } catch (error) { botStatus.lastError = `settings-brain: ${errorText(error).slice(0, 200)}`; }
  // Bounded evidence retention before the backup, so the copy and the live database stay within the volume.
  try { compactConsensusEvidence(); } catch (error) { botStatus.lastError = `retention: ${errorText(error).slice(0, 200)}`; }
  backupPass();
  if (!stillLeader(lease)) return;
  // Closed-trade feedback first: link settled positions to their decision, snapshot and verified ledger settlement, so
  // the health check below decides on the newest verified evidence. A linking failure never skips the health check.
  try {
    const linked = linkClosedTrades(Date.now(), { fence: lease });
    if (linked.failed.length) botStatus.lastError = `trade-outcomes: could not link ${linked.failed.slice(0, 5).join(', ')}`;
  } catch (error) { botStatus.lastError = `trade-outcomes: ${errorText(error).slice(0, 200)}`; }
  if (!stillLeader(lease)) return;
  // Hash verification of every outcome record; the risk gate pauses new entries on an unacknowledged failure.
  try { refreshOutcomeHashCheck(Date.now(), lease); } catch (error) { botStatus.lastError = `evidence-integrity: ${errorText(error).slice(0, 200)}`; }
  if (!stillLeader(lease)) return;
  await runtimeIntegrityPass(lease);
  if (!stillLeader(lease)) return;
  try { refreshSupportDiscounts(Date.now(), lease); } catch (error) { botStatus.lastError = `worker-reliability: ${errorText(error).slice(0, 200)}`; }
  if (!stillLeader(lease)) return;
  const suspended = checkStrategyHealth(lease);
  // REFLECT uses the same bounded forecast verifier and background lane. It
  // does not run until protection is current and capacity is available.
  // An overdue attempt is diagnostic only; we never race a timeout and
  // release the in-flight guard while the verifier could still be writing.
  if (stillLeader(lease)) {
    if (!observeProtection(false, true).researchAllowed) {
      deferLearningCycle(Date.now());
      queueCognitiveTelemetry();
    } else {
      const token = beginLearningCycle(Date.now());
      if (token) {
        queueCognitiveTelemetry();
        try {
          const result = await verifyDueForecasts(lease);
          if (!stillLeader(lease)) return;
          if (result.deferred > 0) deferLearningCycle(Date.now(), token);
          else completeLearningCycle(token, recentInternalLearningEvidence());
        } catch (error) {
          if (stillLeader(lease)) {
            failLearningCycle(token, Date.now());
            botStatus.lastError = `learning-evidence: ${errorText(error).slice(0, 200)}`;
          }
        } finally { queueCognitiveTelemetry(); }
      }
    }
  }
  if (stillLeader(lease) && suspended.length) notify('WARNING', 'Strategy auto-suspended', suspended.join(', '), 'strategy-health');
});

/** Scheduled backup + restore check (leader only, from the background lane). Failures alert at most hourly. */
let lastBackupAlertAt = 0;
function backupPass() {
  try {
    const m = maybeScheduledBackup(); if (!m) return;
    journal('SYSTEM', `Backup ${m.file} written (${m.encrypted ? 'encrypted' : 'plaintext offline'}), restore check passed`);
  } catch (e: any) {
    botStatus.lastError = `backup: ${e.message}`;
    if (Date.now() - lastBackupAlertAt > 3_600_000) { lastBackupAlertAt = Date.now(); notify('WARNING', 'Backup failed', String(e.message).slice(0, 300), 'backup'); }
  }
}

/** Upper bound for one bounded invocation (matches the default serverless function duration). */
export const MAX_TICK_BUDGET_MS = 300_000;
export type BoundedTickLane = 'positionBooks' | 'protection' | 'ticker' | 'scan' | 'background';
export type BoundedTickReport = {
  role: typeof botStatus.role;
  lanes: { lane: BoundedTickLane; status: LaneRun['status']; reason: string | null; ms: number }[];
  /** True only when this tick's protection pass completed and its fenced heartbeat is current at return. */
  protectionCurrent: boolean;
};

/**
 * One bounded pass of the existing lanes for a caller that holds no perpetual timers (a worker or a
 * future durable workflow step in this same process). It composes the same lane functions the timers
 * use; it adds no scheduler, writer, authority or network path. Order is protective first:
 * books -> protection (never skipped or interrupted for budget) -> ticker -> scan -> background.
 * Entries run only through the scan lane, and only after protection completed in this same tick;
 * the canonical decision, risk gate and OMS still decide every entry and fail closed.
 *
 * Each call in a process shares the engine lease. A new process per call would start a new lease
 * generation, whose takeover recovery suspends a running owner session; durable cross-process
 * invocation identity is a separate, later slice (DEPLOYMENT_GUIDE P1).
 */
let tickInFlight = false;

/**
 * Explicitly attach this process for bounded ticks instead of perpetual timers. Deliberately separate
 * from runBoundedTick: a periodic caller can never silently re-attach a stopped engine. Refuses after an
 * integrity takeover refusal (the owner restart path, startBot, is the only reset), beside running
 * timers, during shutdown, or when the engine is already running.
 */
export function attachBoundedRuntime() {
  if (isShuttingDown() || activeDrain) throw new Error('BOUNDED_TICK_SHUTTING_DOWN');
  if (takeoverRefused) throw new Error('BOUNDED_ATTACH_REFUSED_AFTER_INTEGRITY_FAILURE');
  if (timers.length || botStatus.running || lanesBusy()) throw new Error('BOUNDED_ATTACH_ENGINE_ALREADY_RUNNING');
  Object.assign(botStatus, { running: true, boundedMode: true, startedAt: Date.now(), lastMonitorAt: 0, lastTickerAt: 0,
    lastScanAt: 0, lastBoundedTickAt: 0, monitorFailing: false });
  journal('SYSTEM', `MIA engine attached for bounded ticks in ${displayMode()} mode`);
}

export async function runBoundedTick(budgetMs: number): Promise<BoundedTickReport> {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0 || budgetMs > MAX_TICK_BUDGET_MS) throw new Error('INVALID_TICK_BUDGET');
  if (isShuttingDown() || activeDrain) throw new Error('BOUNDED_TICK_SHUTTING_DOWN');
  if (timers.length) throw new Error('BOUNDED_TICK_TIMERS_ACTIVE');
  if (!botStatus.running || !botStatus.boundedMode) throw new Error('BOUNDED_TICK_NOT_ATTACHED');
  if (tickInFlight) throw new Error('BOUNDED_TICK_IN_FLIGHT');
  tickInFlight = true;
  try {
    botStatus.lastBoundedTickAt = Date.now();
    const deadline = performance.now() + budgetMs;
    const report: BoundedTickReport = { role: botStatus.role, lanes: [], protectionCurrent: false };
    const step = async (lane: BoundedTickLane, run: () => Promise<LaneRun>, gate: string | null = null) => {
      const t0 = performance.now();
      const outcome = gate ? skipped(gate) : await run();
      report.lanes.push({ lane, ...outcome, ms: Math.round(performance.now() - t0) });
      return outcome.status === 'COMPLETED';
    };
    const budgetGate = () => (performance.now() >= deadline ? 'BUDGET_EXHAUSTED' : null);

    await step('positionBooks', booksLane);
    const protectedNow = await step('protection', protectionLane);
    // Bind entry work to the lease generation that just completed protection, and re-check
    // freshness right before each entry lane: a later lane may run for most of the budget.
    const protectedLease = protectedNow ? activeEngineFence() : null;
    const stillProtected = () => {
      const lease = activeEngineFence(), now = Date.now();
      return !!protectedLease && !!lease && lease.epoch === protectedLease.epoch && lease.acquired_at === protectedLease.acquired_at &&
        !botStatus.monitorFailing && currentProtectionHeartbeat(botStatus.lastMonitorAt, botStatus.monitorFailing, now) &&
        hasCurrentProtection(lease, now, botStatus.lastMonitorAt);
    };
    const entryGate = () => budgetGate() ?? (stillProtected() ? null : 'PROTECTION_NOT_CURRENT');
    const tickerFresh = await step('ticker', hotLane, entryGate());
    // The scan stops at the deadline and then reports FAILED without advancing its settlement cursor.
    await step('scan', () => scanPass(deadline), entryGate() ?? (tickerFresh ? null : 'TICKER_NOT_CURRENT'));
    await step('background', backgroundLane, budgetGate());
    report.protectionCurrent = stillProtected();
    report.role = botStatus.role;
    return report;
  } finally { tickInFlight = false; }
}

export function startBot() {
  // G3: the engine writes; a read-only source of record names no writer, so it may not start.
  assertAuthoritativeWriter(config.financialWriter, config.sqliteRole);
  // Never silently ignore a start while bounded ticks own the engine: the caller would believe timers run.
  if (botStatus.boundedMode) throw new Error('BOUNDED_MODE_ACTIVE');
  if (isShuttingDown() || activeDrain || botStatus.running || lanesBusy() || config.offline) return;
  Object.assign(botStatus, { running: true, startedAt: Date.now(), lastMonitorAt: 0, lastTickerAt: 0, lastScanAt: 0, monitorFailing: false });
  takeoverRefused = false;
  journal('SYSTEM', `MIA engine started in ${displayMode()} mode`);
  timers = [
    setInterval(protectionLane, protectionIntervalMs()),
    setInterval(booksLane, protectionIntervalMs()),
    setInterval(hotLane, config.tickerIntervalMs),
    setInterval(scanLane, config.scanIntervalMs),
    setInterval(backgroundLane, CAPABILITY_REFRESH_INTERVAL_MS),
    setInterval(researchLane, 60_000),
  ];
  void protectionLane();
  void booksLane();
  void hotLane().then(scanLane);
  void backgroundLane();
}
export function stopBot() {
  timers.forEach(clearInterval);
  timers = [];
  activeLease = null;
  scanDirty = false;
  botStatus.running = false;
  botStatus.boundedMode = false;
  botStatus.role = 'STOPPED';
  clearCognitiveEvidence();
}
/** Lanes currently executing (graceful drain waits for these before the lease is released and the DB closed). */
export const lanesBusy = () => Object.values(lanes).some((lane) => lane.inFlight);
/**
 * Graceful stop: no new lane starts, in-flight lanes finish (bounded wait), then the lease is released so a successor
 * starts at once instead of waiting for expiry. Returns whether every lane drained in time.
 */
let activeDrain: Promise<boolean> | null = null;
export function drainBot(timeoutMs = 20_000, beforeRelease?: () => Promise<void>): Promise<boolean> {
  if (activeDrain) return activeDrain;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(false);
  const lease = activeLease;
  stopBot();
  const until = performance.now() + timeoutMs;
  activeDrain = (async () => {
    while (lanesBusy() && performance.now() < until)
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(50, Math.max(0, until - performance.now()))));
    if (lanesBusy() || performance.now() >= until) return false;
    if (beforeRelease) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const remaining = Math.max(0, until - performance.now());
        const completed = await Promise.race([
          Promise.resolve().then(beforeRelease).then(() => true),
          new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), remaining); }),
        ]);
        if (!completed || performance.now() >= until) return false;
      } finally { clearTimeout(timer); }
    }
    // Retain the captured generation on timeout/error. A successor can take
    // over only through the existing lease expiry + recovery protocol.
    if (lease) releaseLease(lease.name, lease.holder, lease.acquired_at, lease.epoch);
    return true;
  })().finally(() => { activeDrain = null; });
  return activeDrain;
}
export function botStatusView(acct = accountState()) {
  const ctl = getControl();
  return {
    ...botStatus, lanes,
    internalProcesses: internalProcessOverview(Date.now(), Math.max(180_000, CAPABILITY_REFRESH_INTERVAL_MS * 3)),
    display: displayMode(ctl), mode: ctl.mode, paused: ctl.pausedNewOrders, emergency: ctl.emergency,
    policyAccepted: !!currentPolicy(), funded: acct.deposits > 0, equity: acct.equity,
    state: ctl.emergency ? 'EMERGENCY' : ctl.pausedNewOrders ? 'PAUSED' : ctl.mode === 'OBSERVE' ? 'OBSERVING' : ctl.mode === 'PAPER' ? 'PAPER_TRADING' : ctl.mode === 'APPROVAL' ? 'AWAITING_APPROVAL' : 'BOUNDED_LIVE',
  };
}
export const _test = { onDecision, holdEngine: () => !!holdEngine(), hotLane, protectionLane, scanLane, scanDirty: () => scanDirty, backgroundLane, resetTakeoverRefusal: () => { takeoverRefused = false; }, markTakeoverRefused: () => { takeoverRefused = true; } };
