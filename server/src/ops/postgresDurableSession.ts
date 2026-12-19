import { z } from 'zod';
import { BRAINOS_SESSION_ID, advanceSession, expiryTransition, mandateSnapshot, takeoverTransitions,
  type DurableBrainosSession, type SessionTransition } from './sessionContract.js';
import { MARKET_SCOPES } from './tradingMandateContract.js';
import { type LeaseFence, ownsFenceAt } from './leaseContract.js';
import { lockPostgresFence } from './postgresLease.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from './postgresRehearsalSession.js';
import type { PgQuery } from './postgresMigration.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { UNFILLED_APPROVAL, VENUE } from '../exec/paperOrders.js';
import { lockFinancialTables } from '../exec/postgresUnit.js';
import { P } from '../db/db.js';
import { postgresReconciliationFacts } from '../portfolio/postgresReconciliation.js';
import { fromUnits, LEDGER_BALANCE_PROJECTION } from '../portfolio/money.js';
import { appendPostgresAudit } from '../core/postgresAudit.js';
import { buildMandateWith, strategyConfigVersion, type MandateRequest } from './tradingMandate.js';
import { NO_MANDATE } from './tradingMandateContract.js';

const integer = z.string().transform(postgresInteger).refine(n => n >= 0);
const optionalInteger = integer.nullable();
/** Projection preserves the canonical row field names and legacy event snapshot order. */
const sessionRow = z.object({
  session_id: z.literal(BRAINOS_SESSION_ID),
  version: integer.refine(n => n > 0),
  state: z.enum(['CLOSED', 'RECOVERING_ON_BOOT', 'RUNNING', 'ENTRY_SUSPENDED_RISK_HALT', 'CLOSING_DRAINING_ENTRIES', 'EMERGENCY_KILL_SWITCH']),
  environment: z.enum(['PAPER', 'LIVE']),
  mind: z.enum(['FAST', 'DEEP', 'SPOT_PAPER']),
  lease_holder: z.string().min(1).nullable(),
  lease_acquired_at: optionalInteger,
  fence_epoch: integer,
  suspend_reason: z.enum(['NONE', 'OWNER_CLOSE_REQUESTED', 'RISK_HALT', 'LEASE_FENCING_LOST', 'RECONCILIATION_MISMATCH', 'EMERGENCY_HALT', 'MANDATE_EXPIRED']),
  started_at: optionalInteger,
  closed_at: optionalInteger,
  updated_at: integer.refine(n => n > 0),
  market_scope: z.enum(MARKET_SCOPES).nullable(),
  capital_ceiling: z.number().finite().nullable(),
  risk_policy_version: optionalInteger,
  authorized_by: z.string().nullable(),
  authorized_at: optionalInteger,
  expires_at: optionalInteger,
  strategy_config_version: z.string().nullable(),
  lease_epoch: optionalInteger,
});

/** Validated session row under FOR UPDATE (lock order: engine fence, then session). Shared with the settlement rehearsal. */
export async function readLocked(query: PgQuery): Promise<DurableBrainosSession | null> {
  return readSessionRow(query, true);
}

/** The validated session row; unlocked for read-only snapshots (the preflight). */
export async function readSessionRow(query: PgQuery, lock: boolean): Promise<DurableBrainosSession | null> {
  const raw = (await query(`SELECT session_id,version::text,state,environment,mind,lease_holder,lease_acquired_at::text,
    fence_epoch::text,suspend_reason,started_at::text,closed_at::text,updated_at::text,market_scope,
    capital_ceiling,risk_policy_version::text,authorized_by,authorized_at::text,expires_at::text,strategy_config_version,
    lease_epoch::text FROM brainos_sessions WHERE session_id=$1${lock ? ' FOR UPDATE' : ''}`, [BRAINOS_SESSION_ID]))[0];
  if (!raw) return null;
  const parsed = sessionRow.safeParse(raw);
  // Do not expose stored owner identity, capital or evidence in validation errors.
  if (!parsed.success) throw new Error('SESSION_CHECKPOINT_INVALID');
  return parsed.data;
}

/** Only state, fence association, close time and version are writable through this risk-reducing adapter.
 * No session creation, authorization, order submission, or ledger writes. */
async function persist(query: PgQuery, old: DurableBrainosSession, transition: SessionTransition, at: number) {
  const next = advanceSession(old, transition, at);
  const rows = await query(`UPDATE brainos_sessions SET version=$1,state=$2,lease_holder=$3,
    lease_acquired_at=$4,lease_epoch=$5,suspend_reason=$6,updated_at=$7,closed_at=$10
    WHERE session_id=$8 AND version=$9 RETURNING session_id`,
  [next.version, next.state, next.lease_holder, next.lease_acquired_at, next.lease_epoch,
    next.suspend_reason, at, BRAINOS_SESSION_ID, old.version, next.closed_at]);
  if (rows.length !== 1) throw new Error('SESSION_CHECKPOINT_CONFLICT');
  await query(`INSERT INTO brainos_session_events(session_id,version,from_state,to_state,kind,fence_epoch,ts,mandate_json)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
  [BRAINOS_SESSION_ID, next.version, old.state, next.state, transition.kind, next.fence_epoch, at, mandateSnapshot(next)]);
  return next;
}

/** A fresh CLOSED baseline, as durableSession.ts creates one when no session row exists yet. */
function baseline(at: number): DurableBrainosSession {
  return {
    session_id: BRAINOS_SESSION_ID, version: 0, state: 'CLOSED', environment: 'PAPER', mind: 'FAST', lease_holder: null,
    lease_acquired_at: null, lease_epoch: null, fence_epoch: 0, suspend_reason: 'NONE', started_at: null, closed_at: null,
    updated_at: at, ...NO_MANDATE,
  };
}

/**
 * The full checkpoint write the owner's open needs (environment, mind, fence epoch, start and the mandate), with the
 * same optimistic version check as SQLite's upsert. Only `requirePaperSpot` and `openSpotSession` use it.
 */
async function persistFull(query: PgQuery, old: DurableBrainosSession, transition: SessionTransition, at: number) {
  const next = advanceSession(old, transition, at);
  const values = [BRAINOS_SESSION_ID, next.version, next.state, next.environment, next.mind, next.lease_holder,
    next.lease_acquired_at, next.lease_epoch, next.fence_epoch, next.suspend_reason, next.started_at, next.closed_at, next.updated_at,
    next.market_scope, next.capital_ceiling, next.risk_policy_version, next.authorized_by, next.authorized_at, next.expires_at,
    next.strategy_config_version];
  const columns = `session_id,version,state,environment,mind,lease_holder,lease_acquired_at,lease_epoch,fence_epoch,suspend_reason,
    started_at,closed_at,updated_at,market_scope,capital_ceiling,risk_policy_version,authorized_by,authorized_at,expires_at,strategy_config_version`;
  const rows = old.version === 0
    ? await query(`INSERT INTO brainos_sessions(${columns}) VALUES(${values.map((_, i) => `$${i + 1}`).join(',')})
        ON CONFLICT (session_id) DO NOTHING RETURNING session_id`, values)
    : await query(`UPDATE brainos_sessions SET version=$2,state=$3,environment=$4,mind=$5,lease_holder=$6,lease_acquired_at=$7,
        lease_epoch=$8,fence_epoch=$9,suspend_reason=$10,started_at=$11,closed_at=$12,updated_at=$13,market_scope=$14,
        capital_ceiling=$15,risk_policy_version=$16,authorized_by=$17,authorized_at=$18,expires_at=$19,strategy_config_version=$20
        WHERE session_id=$1 AND version=$21 RETURNING session_id`, [...values, old.version]);
  if (rows.length !== 1) throw new Error('SESSION_CHECKPOINT_CONFLICT');
  await query(`INSERT INTO brainos_session_events(session_id,version,from_state,to_state,kind,fence_epoch,ts,mandate_json)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
  [BRAINOS_SESSION_ID, next.version, old.state, next.state, transition.kind, next.fence_epoch, at, mandateSnapshot(next)]);
  return next;
}

/** The preflight's control rule on this store: PAPER or APPROVAL mode, no emergency stop, no pause. Unreadable is not ready. */
async function paperControlsReady(query: PgQuery): Promise<boolean> {
  const row = (await query(`SELECT value FROM settings WHERE key='control' FOR SHARE`))[0];
  type Control = { mode?: unknown; emergency?: unknown; pausedNewOrders?: unknown };
  let parsed: unknown = null;
  try { parsed = row ? P<unknown>(String(row.value)) : null; } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object') return false;
  const control = parsed as Control;
  return (control.mode === 'PAPER' || control.mode === 'APPROVAL') && control.emergency !== true && control.pausedNewOrders !== true;
}

/** reconcile().cash + openPaperExposure() from exact ledger units; unverifiable units refuse the mandate. */
async function availablePaperCash(query: PgQuery): Promise<number> {
  const [balance] = await query(`SELECT s::text, missing::text, diverged::text FROM (SELECT ${LEDGER_BALANCE_PROJECTION}
    FROM ledger_entries WHERE account=$1) balance`, [PAPER_ACCOUNT]);
  if (!balance || postgresInteger(balance.missing) !== 0 || postgresInteger(balance.diverged) !== 0) throw new Error('CASH_UNITS_UNVERIFIED');
  const [exposure] = await query(`SELECT COALESCE(SUM(qty * entry_price),0) AS e FROM positions WHERE account=$1 AND status='OPEN'`, [PAPER_ACCOUNT]);
  const open = Number(exposure?.e ?? 0);
  if (!Number.isFinite(open) || open < 0) throw new Error('OPEN_EXPOSURE_UNVERIFIED');
  return fromUnits(postgresInteger(balance.s)) + open;
}

/** Same rule as the OMS: an approval carrying execution evidence is never closed here; recovery keeps reporting it. */
async function cancelUnfilledApprovals(query: PgQuery, reason: string, at: number) {
  await query(`UPDATE orders SET status='CANCELLED',reject_reason=$1,updated_at=$2
    WHERE account=$3 AND venue=$4 AND side='BUY' AND purpose='ENTRY' AND ${UNFILLED_APPROVAL}`, [reason, at, PAPER_ACCOUNT, VENUE]);
}

/** suspendDurableEntries' transition rules, unchanged. The caller holds the session row lock (readLocked). */
export async function suspendUnit(query: PgQuery, old: DurableBrainosSession | null,
  kind: 'RISK_HALT' | 'OWNER_CLOSE_REQUESTED' | 'EMERGENCY_HALT', at: number) {
  if (!old) return null;
  if (kind === 'EMERGENCY_HALT')
    return old.state === 'EMERGENCY_KILL_SWITCH' ? old
      : persist(query, old, { state: 'EMERGENCY_KILL_SWITCH', kind: 'EMERGENCY_STOP_TRIGGERED', patch: { suspend_reason: kind } }, at);
  if (old.state === 'EMERGENCY_KILL_SWITCH' || old.state === 'CLOSED' || old.state === 'CLOSING_DRAINING_ENTRIES') return old;
  const state = kind === 'OWNER_CLOSE_REQUESTED' ? 'CLOSING_DRAINING_ENTRIES' : 'ENTRY_SUSPENDED_RISK_HALT';
  if (old.state === state) return old;
  return persist(query, old, { state, kind, patch: { suspend_reason: kind } }, at);
}

/** A shared-storage safety slice. Uses the very same transition rules as the existing SQLite engine.
 * Still restricted to an explicitly isolated PostgreSQL rehearsal schema. */
export class PostgresDurableSessions {
  constructor(private readonly session: PostgresRehearsalSession) {}

  private async fenced<T>(fence: LeaseFence, work: (query: PgQuery, old: DurableBrainosSession | null, now: number) => Promise<T>) {
    if (fence.name !== 'engine') throw new Error('Engine lease required');
    return this.session.transaction(async query => {
      // Lock order: permanent lease epoch -> lease -> session -> order rows -> event. No network calls in this scope.
      const { lease } = await lockPostgresFence(query, fence);
      const old = await readLocked(query);
      const now = await postgresClock(query);
      if (!ownsFenceAt(lease, fence, now)) throw new Error('Engine lease lost');
      if (old && old.environment !== 'PAPER') throw new Error('LIVE_EXECUTION_NOT_CERTIFIED');
      const result = await work(query, old, now);
      if (!ownsFenceAt(lease, fence, await postgresClock(query))) throw new Error('Engine lease lost');
      return result;
    });
  }

  async drainExpiredMandate(fence: LeaseFence) {
    return this.fenced(fence, async (query, old, at) => {
      const transition = expiryTransition(old, at);
      if (!old || !transition) return old;
      // Retain any approval bearing fill/position evidence, every exit, every other venue/account.
      await cancelUnfilledApprovals(query, 'session mandate expired', at);
      return persist(query, old, transition, at);
    });
  }

  /** Unfenced owner/risk paths (no lease is needed to halt), in the same lock order as the fenced ones. */
  private async unfenced<T>(work: (query: PgQuery, old: DurableBrainosSession | null, now: number) => Promise<T>) {
    return this.session.transaction(async query => {
      const old = await readLocked(query);
      if (old && old.environment !== 'PAPER') throw new Error('LIVE_EXECUTION_NOT_CERTIFIED');
      return work(query, old, await postgresClock(query));
    });
  }

  /** suspendDurableEntries: risk, emergency or owner close always revokes new entry authority; no lease needed. */
  async suspendEntries(kind: 'RISK_HALT' | 'OWNER_CLOSE_REQUESTED' | 'EMERGENCY_HALT') {
    return this.unfenced(async (query, old, at) => suspendUnit(query, old, kind, at));
  }

  /** requestPaperSpotClose: revoke entries and cancel unfilled approvals together; protective exits keep running. */
  async requestClose() {
    return this.unfenced(async (query, old, at) => {
      if (!old || old.state === 'CLOSED') return old;
      await cancelUnfilledApprovals(query, 'paper session closing', at);
      const control = (await query(`SELECT value FROM settings WHERE key='control' FOR SHARE`))[0];
      let emergency = false;
      try { emergency = control ? (P<{ emergency?: unknown }>(String(control.value))?.emergency === true) : false; } catch { emergency = false; }
      if (emergency) return suspendUnit(query, old, 'EMERGENCY_HALT', at);
      if (old.state === 'CLOSING_DRAINING_ENTRIES') return old;
      return persist(query, old, { state: 'CLOSING_DRAINING_ENTRIES', kind: 'OWNER_CLOSE_REQUESTED',
        patch: { suspend_reason: 'OWNER_CLOSE_REQUESTED' } }, at);
    });
  }

  /**
   * finishDurableClose: a draining session closes only when every paper position is closed, no approval is pending and
   * the ledger, order recovery and fill evidence reconcile. Judged under the financial locks, so no booking can land
   * between the check and the close. With a fence, the caller must still hold the engine lease.
   */
  async finishClose(fence?: LeaseFence) {
    const work = async (query: PgQuery, old: DurableBrainosSession | null, at: number) => {
      if (!old || old.state !== 'CLOSING_DRAINING_ENTRIES') throw new Error('SESSION_NOT_DRAINING');
      await lockFinancialTables(query);
      const positions = postgresInteger((await query(`SELECT COUNT(*)::text AS n FROM positions WHERE account=$1 AND status='OPEN'`,
        [PAPER_ACCOUNT]))[0].n);
      const pending = await query(`SELECT 1 FROM orders WHERE account=$1 AND venue=$2 AND side='BUY' AND purpose='ENTRY'
        AND status='PENDING_APPROVAL' LIMIT 1`, [PAPER_ACCOUNT, VENUE]);
      const facts = await postgresReconciliationFacts(query);
      if (positions || pending.length || facts.unresolvedOrders || !facts.ledger.ok || facts.fillEvidenceMismatches)
        throw new Error('SESSION_DRAIN_RECONCILIATION_INCOMPLETE');
      return persist(query, old, { state: 'CLOSED', kind: 'DRAIN_COMPLETE', patch: { suspend_reason: 'NONE', closed_at: at,
        lease_holder: null, lease_acquired_at: null, lease_epoch: null } }, at);
    };
    return fence ? this.fenced(fence, work) : this.unfenced(work);
  }

  /** requirePaperSpotSession: enabling paper mode needs a separate owner-authorized session; creates the CLOSED row once. */
  async requirePaperSpot() {
    return this.unfenced(async (query, old, at) =>
      old ?? persistFull(query, baseline(at), { state: 'CLOSED', kind: 'PAPER_SPOT_SESSION_REQUIRED', patch: { mind: 'SPOT_PAPER' } }, at));
  }

  /**
   * authorizePaperSpotSession: the owner opens a spot paper session under the engine fence. `preflight` is the engine's
   * readiness evaluated at the database clock, on this unit's query when it reads this store
   * (ops/postgresSessionPreflight.ts postgresPaperSpotPreflightOn); it never comes from the request. The mandate is built from this store's newest risk policy and exact paper cash, pending approvals
   * are cancelled, and the session, its event and the owner's audit row commit together or not at all.
   */
  async openSpotSession(fence: LeaseFence, request: MandateRequest & { authorizedBy: string },
    engine: { instanceId?: string; preflight: (at: number, query: PgQuery) => { canRun: boolean } | Promise<{ canRun: boolean }> }) {
    return this.fenced(fence, async (query, old, at) => {
      const current = old ?? baseline(at);
      if (current.state !== 'CLOSED') throw new Error('SESSION_NOT_CLOSED');
      if (engine.instanceId !== undefined && fence.holder !== engine.instanceId) throw new Error('SESSION_LEADER_FENCE_REQUIRED');
      if (!(await engine.preflight(at, query)).canRun) throw new Error('PAPER_SPOT_SESSION_PREFLIGHT_BLOCKED');
      // Whatever store the preflight read, this store's own owner controls must allow paper entries too.
      if (!(await paperControlsReady(query))) throw new Error('PAPER_SPOT_SESSION_PREFLIGHT_BLOCKED');
      // Cash and open exposure are read under the ledger lock, so no booking can move them before the mandate commits.
      await lockFinancialTables(query);
      const policy = (await query('SELECT version::text AS version FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0];
      const mandate = buildMandateWith('SPOT_PAPER', request, { at, availableCash: await availablePaperCash(query),
        authorizedBy: request.authorizedBy, policyVersion: policy ? postgresInteger(policy.version) : null,
        strategyConfigVersion: strategyConfigVersion() });
      await cancelUnfilledApprovals(query, 'approval predates the new spot paper session', at);
      const opened = await persistFull(query, current, { state: 'RUNNING', kind: 'OWNER_OPEN_SPOT_PAPER_SESSION', patch: {
        environment: 'PAPER', mind: 'SPOT_PAPER', lease_holder: fence.holder, lease_acquired_at: fence.acquired_at,
        lease_epoch: fence.epoch, fence_epoch: current.fence_epoch + 1, suspend_reason: 'NONE', started_at: at, closed_at: null,
        ...mandate } }, at);
      await appendPostgresAudit(query, 'owner', 'session.paper_spot.run', { capitalCeiling: request.capitalCeiling,
        durationHours: request.durationHours, expiresAt: opened.expires_at, riskPolicyVersion: opened.risk_policy_version }, 'AUDIT_CHAIN_UNVERIFIED');
      return opened;
    });
  }

  async recoverAfterTakeover(fence: LeaseFence) {
    return this.fenced(fence, async (query, old, at) => {
      if (!old) return null;
      let current = old;
      for (const transition of takeoverTransitions(old, fence))
        current = await persist(query, current, transition, at);
      return current;
    });
  }
}
