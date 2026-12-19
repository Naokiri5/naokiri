/**
 * BrainOS G3: the engine (bot/bot.ts) driven over the PostgreSQL rehearsal store. It binds the durable lane tick
 * (ops/postgresLaneTick.ts) to the real lanes: the protection lane (exec/postgresProtectionLane.ts) and the scan
 * lane's decision feed into the entry lane (exec/postgresEntryLane.ts). Not wired to the runtime: no server path
 * constructs it, and ops/financialWriter.ts still refuses PostgreSQL as the financial writer.
 *
 * Same takeover discipline as bot.ts holdEngine/takeoverAllowed: the engine lease is held on this store; a new lease
 * generation runs the takeover integrity checks on this store and records the result under the fence (the entry
 * authority requires it for this generation), expires orphaned approvals and recovers the durable session. Failed
 * checks refuse the takeover and release the lease, unless only entries are affected (historical fill prices), when
 * protection continues and entries stay denied.
 *
 * A check that cannot run counts as a failed check, and a failed approval expiry refuses the takeover; a failed
 * integrity store or session recovery does not (entries stay denied without a stored record for this generation).
 * Losing the lease at any point returns the engine to standby.
 *
 * Per tick: protection first; entries only after this tick's protection completed (the durable tick's gate); the
 * entry lane receives the monitor heartbeat of this store's completed protection checkpoint, so a failed or missing
 * protection pass denies every entry. Decisions are processed one at a time, in scan order. That heartbeat is the
 * same checkpoint the durable tick just gated on; it is passed so the entry lane re-checks its age at entry time.
 * The background lane refreshes the runtime integrity record when due (source 'runtime').
 */
import type { DecisionReport } from '../decision/engine.js';
import type { LeaseFence } from '../ops/leaseContract.js';
import { PostgresDurableSessions } from '../ops/postgresDurableSession.js';
import { PostgresIntegrity } from '../ops/postgresIntegrity.js';
import { PostgresLaneCheckpoints, readPostgresCheckpoint, type LaneCadences } from '../ops/postgresLaneCheckpoint.js';
import { runDurableLaneTick, type DurableLaneRun } from '../ops/postgresLaneTick.js';
import { PostgresLeases } from '../ops/postgresLease.js';
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import type { TakeoverIntegrity } from '../ops/integrity.js';
import type { RuntimeIntegrityRecord } from '../ops/runtimeIntegrity.js';
import type { PostgresGateHost } from '../risk/postgresGate.js';
import { PostgresEntryLane, type PostgresEntryLaneResult } from './postgresEntryLane.js';
import { PostgresProtectionLane, type PostgresProtectionLaneInput, type PostgresProtectionLaneReport } from './postgresProtectionLane.js';
import { PostgresApprovals } from './postgresSettlement.js';
import type { StopMonitorMarket } from './postgresStopMonitor.js';

const ENGINE_LEASE = 'engine';

export interface PostgresEngineHost {
  instanceId: string;
  leaseTtlMs: number;
  cadences: LaneCadences;
  riskGate: PostgresGateHost;
  /** The in-process market the stop monitor prices exits against (fresh executable books only). */
  market: StopMonitorMarket;
  markFor: PostgresProtectionLaneInput['markFor'];
  /**
   * The in-process scan: hands each decision to the entry lane, awaiting it before the next. A decision's evidence
   * (consensus, decision row, memory event) must already be on this store, or the entry is refused without a row.
   */
  scan: (onReport: (report: DecisionReport) => Promise<void>) => Promise<void>;
  offline?: boolean;
  /** App clock (request times); every lane bounds it against the database clock. */
  clock?: () => number;
}

export interface PostgresEngineTickReport {
  role: 'LEADER' | 'STANDBY';
  /** Why the engine is not leading (a held lease elsewhere, or a refused takeover). */
  reason: string | null;
  fence: LeaseFence | null;
  /** The takeover checks, when this tick started a new lease generation. */
  takeover: TakeoverIntegrity | null;
  lanes: DurableLaneRun[];
  protectionCompleted: boolean;
  protection: PostgresProtectionLaneReport | null;
  entries: PostgresEntryLaneResult[];
  /** The runtime integrity record the background lane stored this tick, if it was due. */
  integrity: RuntimeIntegrityRecord | null;
  monitorFailing: boolean;
}

const LEASE_LOST = 'Engine lease lost';
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);
const isLeaseLost = (error: unknown) => errorText(error).includes(LEASE_LOST);

const sameFence = (a: LeaseFence | null, b: LeaseFence) =>
  !!a && a.name === b.name && a.holder === b.holder && a.acquired_at === b.acquired_at && a.epoch === b.epoch;

export class PostgresEngine {
  private fence: LeaseFence | null = null;
  private monitorFailing = false;
  private takeoverRefused: string | null = null;
  private readonly leases: PostgresLeases;
  private readonly checkpoints: PostgresLaneCheckpoints;
  private readonly integrity: PostgresIntegrity;
  private readonly sessions: PostgresDurableSessions;
  private readonly approvals: PostgresApprovals;
  private readonly protectionLane: PostgresProtectionLane;
  private readonly entryLane: PostgresEntryLane;

  constructor(private readonly session: PostgresRehearsalSession, private readonly host: PostgresEngineHost) {
    this.leases = new PostgresLeases(session);
    this.checkpoints = new PostgresLaneCheckpoints(session);
    this.integrity = new PostgresIntegrity(session);
    this.sessions = new PostgresDurableSessions(session);
    this.approvals = new PostgresApprovals(session);
    this.protectionLane = new PostgresProtectionLane(session);
    this.entryLane = new PostgresEntryLane(session);
  }

  private now() { return (this.host.clock ?? Date.now)(); }

  /** holdEngine: acquire or renew the lease on this store; a new generation must pass takeover first. */
  async hold(): Promise<{ fence: LeaseFence | null; takeover: TakeoverIntegrity | null; reason: string | null }> {
    if (this.takeoverRefused) return { fence: null, takeover: null, reason: this.takeoverRefused };
    const lease = await this.leases.acquireOrRenew(ENGINE_LEASE, this.host.instanceId, this.host.leaseTtlMs);
    if (!lease) { this.fence = null; return { fence: null, takeover: null, reason: 'STANDBY: engine lease held elsewhere' }; }
    const fence: LeaseFence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    if (sameFence(this.fence, fence)) return { fence, takeover: null, reason: null };
    // A new generation inherits no protection evidence from the previous one.
    this.fence = null;
    this.monitorFailing = false;
    // As bot.ts takeoverAllowed: a check that cannot run is a failed check, not an exception that keeps the lease.
    let takeover: TakeoverIntegrity;
    try { takeover = await this.integrity.check(this.now()); }
    catch (error) {
      if (isLeaseLost(error)) throw error;
      takeover = { ok: false, checks: [{ name: 'takeover verification', ok: false, detail: errorText(error) }] };
    }
    // Bookkeeping only: without a stored record for this generation the entry authority keeps entries denied.
    try { await this.integrity.store(takeover, 'takeover', fence); }
    catch (error) { if (isLeaseLost(error)) throw error; }
    const failed = takeover.checks.filter(c => !c.ok);
    const protectionMayContinue = failed.length > 0 && failed.every(c => c.entriesOnly === true);
    if (!takeover.ok && !protectionMayContinue) {
      return this.refuse(fence, takeover, failed.map(c => `${c.name}: ${c.detail}`).join('; '));
    }
    try {
      const expired = await this.approvals.expire(fence, this.now());
      if (!expired.ok) return this.refuse(fence, takeover, `approval expiry: ${expired.reason}`);
    } catch (error) {
      if (isLeaseLost(error)) throw error;
      return this.refuse(fence, takeover, `approval expiry: ${errorText(error)}`);
    }
    // As bot.ts: a session that cannot be recovered stays as it is; protection still runs and entries stay gated.
    try { await this.sessions.recoverAfterTakeover(fence); }
    catch (error) { if (isLeaseLost(error)) throw error; this.lastError = `session recovery: ${errorText(error)}`; }
    this.fence = fence;
    return { fence, takeover, reason: null };
  }

  /**
   * Give up the lease (an orderly stop); the next holder runs its own takeover. True when this engine held no lease
   * or its exact generation was released; false when the release failed (the lease then expires after its TTL).
   */
  async release(): Promise<boolean> {
    const fence = this.fence;
    this.fence = null;
    if (!fence) return true;
    try { return await this.leases.release(fence); } catch { return false; }
  }

  /** Last non-fatal takeover problem (session recovery), for the operator. */
  lastError: string | null = null;

  private async refuse(fence: LeaseFence, takeover: TakeoverIntegrity, why: string) {
    this.takeoverRefused = `TAKEOVER_REFUSED: ${why}`.slice(0, 500);
    try { await this.leases.release(fence); } catch { /* the lease simply expires */ }
    return { fence: null, takeover, reason: this.takeoverRefused };
  }

  /** One bounded tick: protection, then (only after it completed) the scan's decisions, then nothing else. */
  async tick(budgetMs: number): Promise<PostgresEngineTickReport> {
    let held: Awaited<ReturnType<PostgresEngine['hold']>>;
    try { held = await this.hold(); }
    catch (error) {
      // Lost the lease while taking over: stand by; the next tick starts a fresh generation (or stays standby).
      if (!isLeaseLost(error)) throw error;
      this.fence = null;
      held = { fence: null, takeover: null, reason: 'LEASE_LOST' };
    }
    const report: PostgresEngineTickReport = { role: 'STANDBY', reason: held.reason, fence: held.fence, takeover: held.takeover,
      lanes: [], protectionCompleted: false, protection: null, entries: [], integrity: null, monitorFailing: this.monitorFailing };
    const fence = held.fence;
    if (!fence) return report;
    report.role = 'LEADER';
    const result = await runDurableLaneTick({
      checkpoints: this.checkpoints, fence, cadences: this.host.cadences, budgetMs,
      executors: {
        protection: async () => {
          const pass = await this.protectionLane.run({ fence, market: this.host.market, markFor: this.host.markFor, clock: this.host.clock });
          report.protection = pass;
          this.monitorFailing = pass.monitorFailing;
          if (pass.status !== 'COMPLETED') throw new Error(pass.reason ?? 'protection lane failed');
        },
        scan: async () => {
          // The heartbeat is the completed checkpoint of this generation's protection pass, read from this store.
          const checkpoint = await this.session.readSnapshot(query => readPostgresCheckpoint(query, 'protection'));
          const monitor = { lastMonitorAt: Number(checkpoint?.finished_at ?? 0), monitorFailing: this.monitorFailing };
          await this.host.scan(async decision => {
            report.entries.push(await this.entryLane.onDecision(decision, { fence, riskGate: this.host.riskGate,
              offline: this.host.offline, clock: this.host.clock, monitor }));
          });
        },
        background: async () => {
          // runtimeIntegrityPass: re-run the takeover checks when due and store them, so entries do not go stale-denied.
          if (!(await this.integrity.due(fence))) return;
          let checked: TakeoverIntegrity;
          try { checked = await this.integrity.check(this.now()); }
          catch (error) {
            if (isLeaseLost(error)) throw error;
            checked = { ok: false, checks: [{ name: 'integrity', ok: false, detail: errorText(error) }] };
          }
          report.integrity = await this.integrity.store(checked, 'runtime', fence);
        },
      },
    });
    report.lanes = result.lanes;
    report.protectionCompleted = result.protectionCompleted;
    const protection = result.lanes.find(l => l.lane === 'protection');
    if (protection?.status === 'FAILED') this.monitorFailing = true;
    if (result.lanes.some(l => /lease_lost/.test(l.reason ?? ''))) { this.fence = null; report.role = 'STANDBY'; report.reason = 'LEASE_LOST'; }
    report.monitorFailing = this.monitorFailing;
    return report;
  }
}
