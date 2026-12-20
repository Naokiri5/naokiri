/**
 * G3 API step 2 (docs/brainos/API_POSTGRES_PLAN.md): the owner's risk-reducing emergency actions on PostgreSQL —
 * pause, cancel pending entries, verify protection and the emergency stop. Same rules as oms.ts and the
 * /api/emergency/:action route on SQLite (planControlUpdate, PENDING_ENTRY_APPROVALS, positionProtectionFrom,
 * suspendUnit, notificationRecord), and every row lands in PostgreSQL only.
 *
 * Stricter than SQLite: the halt (control flags, session halt, cancelled approvals) commits in one transaction, so a
 * concurrent entry either commits first or sees the halt; nothing optional (audit, alert, protection check) can roll
 * the halt back. Lock order matches the entry unit (session row, then ledger and audit). Timestamps use the database
 * clock, as the other PostgreSQL session units do.
 * Close-all is not here: it needs the owner step-up check, which moves with group D.
 */
import { bus } from '../core/bus.js';
import { controlAuthorityFrom, displayMode, planControlUpdate, type ControlState } from '../core/mode.js';
import { appendPostgresJournal } from '../journal/postgresJournal.js';
import { DEFAULT_NOTIFY_PREFS, notificationRecord, sendTelegram, type NotifyPrefs } from '../notify/notify.js';
import { BRAINOS_SESSION_ID } from '../ops/sessionContract.js';
import { readLocked, suspendUnit } from '../ops/postgresDurableSession.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresClock, type PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { postgresOpenPositions } from '../risk/postgresGate.js';
import { positionProtectionFrom } from './oms.js';
import { PAPER_STOP_TYPE, PENDING_ENTRY_APPROVALS, VENUE } from './paperOrders.js';
import { appendPostgresAudit, lockFinancialTables } from './postgresUnit.js';
import { paperRecoveryQueries } from './recoveryContract.js';

const AUDIT_UNVERIFIED = 'Audit chain is unverified; emergency action not recorded';
const recovery = paperRecoveryQueries('postgres');

/** updateControl on PostgreSQL, under the caller's financial locks. Malformed stored JSON throws, as getSetting does. */
export async function updatePostgresControl(query: PgQuery, actor: string, patch: Partial<ControlState>, at: number) {
  const [row] = await query(`SELECT value FROM settings WHERE key='control' FOR UPDATE`);
  const stored = row ? JSON.parse(String(row.value)) as Partial<ControlState> : {};
  const { from, to } = planControlUpdate(stored, actor, patch, undefined, at);
  await writeControl(query, to, at);
  await appendPostgresAudit(query, actor, 'control.update', { from, to }, AUDIT_UNVERIFIED);
  return to;
}

async function writeControl(query: PgQuery, to: ControlState, at: number) {
  await query(`INSERT INTO settings(key,value,updated_at) VALUES('control',$1,$2)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, [JSON.stringify(to), at]);
}

/**
 * The stored control value under FOR UPDATE. Malformed JSON reads as absent, so a halt starts from the safe default
 * (OBSERVE); `unreadable` tells the caller to always rewrite it and to say so, since its strategy list is lost.
 */
async function lockedControlValue(query: PgQuery): Promise<{ value: Partial<ControlState>; unreadable: boolean }> {
  const [row] = await query(`SELECT value FROM settings WHERE key='control' FOR UPDATE`);
  if (!row) return { value: {}, unreadable: false };
  try {
    const value = JSON.parse(String(row.value)) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) return { value: value as Partial<ControlState>, unreadable: false };
  } catch { /* reported below */ }
  return { value: {}, unreadable: true };
}

const UNREADABLE_CONTROL_NOTE = 'Stored owner control was unreadable; reset to the safe default (OBSERVE). Earlier disabled strategies could not be kept.';

/** The owner-control fields an API caller may set. */
export type ControlPatch = Partial<Pick<ControlState, 'mode' | 'pausedNewOrders' | 'emergency' | 'disabledStrategies'>>;

/** Whether a control change raises risk, so it needs the owner step-up (the /api/control rule). */
export function controlRaisesRisk(current: ControlState, patch: ControlPatch) {
  const reEnables = !!patch.disabledStrategies && current.disabledStrategies.some(s => !patch.disabledStrategies!.includes(s));
  return !!patch.mode || patch.emergency === false || patch.pausedNewOrders === false || reEnables;
}

/** Run one optional step inside the caller's transaction; a failure undoes only that step. */
async function optional<T>(query: PgQuery, name: string, work: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  await query(`SAVEPOINT ${name}`);
  try { const value = await work(); await query(`RELEASE SAVEPOINT ${name}`); return { ok: true, value }; }
  catch { await query(`ROLLBACK TO SAVEPOINT ${name}`); return { ok: false }; }
}

async function cancelPendingRows(query: PgQuery, actor: string, at: number) {
  return (await query(`UPDATE orders SET status='CANCELLED', reject_reason=$1, updated_at=$2
    WHERE account=$3 AND venue=$4 AND ${PENDING_ENTRY_APPROVALS} RETURNING id`, [`cancelled by ${actor}`, at, PAPER_ACCOUNT, VENUE])).length;
}

async function cancelPendingUnit(query: PgQuery, actor: string, at: number) {
  const cancelled = await cancelPendingRows(query, actor, at);
  await appendPostgresAudit(query, actor, 'orders.cancelPendingEntries', { count: cancelled }, AUDIT_UNVERIFIED);
  await appendPostgresJournal(query, 'INTERVENTION', `${cancelled} pending entries cancelled by ${actor}`, at);
  return { state: 'CONFIRMED' as const, cancelled };
}

/** protectPositions on PostgreSQL: the same verdict over this store's open positions and stops. */
async function protectionUnit(query: PgQuery, log: boolean, at: number, asOf?: number) {
  const positions = await postgresOpenPositions(query, PAPER_ACCOUNT);
  const stops = new Map<string, { exists: boolean; canonical: boolean }>();
  for (const p of positions) {
    const exists = (await query(`SELECT 1 FROM orders WHERE position_id=$1 AND purpose='PROTECTIVE_STOP' AND status='ACTIVE' LIMIT 1`, [p.id])).length > 0;
    const canonical = (await query(recovery.activeStop, [PAPER_ACCOUNT, p.id, VENUE, PAPER_STOP_TYPE])).length > 0;
    stops.set(p.id, { exists, canonical });
  }
  const result = positionProtectionFrom(positions, id => stops.get(id)!, asOf);
  if (log) await appendPostgresJournal(query, 'RISK',
    `Protection reconciliation: ${result.positions.filter(r => r.protected).length}/${result.positions.length} verified`, at);
  return result;
}

async function notifyPrefs(query: PgQuery): Promise<NotifyPrefs> {
  const [row] = await query(`SELECT value FROM settings WHERE key='notifyPrefs'`);
  return row ? JSON.parse(String(row.value)) as NotifyPrefs : DEFAULT_NOTIFY_PREFS;
}

/** What a halt committed. `auditRecorded` and `sessionHalted` are false only when that part could not be written. */
interface HaltResult { control: ControlState; cancel: { state: 'CONFIRMED'; cancelled: number } | null; auditRecorded: boolean; sessionHalted: boolean; controlReset: boolean }

export class PostgresEmergency {
  constructor(private readonly session: PostgresRehearsalSession) {}

  /**
   * The halt itself, which nothing optional can undo: the owner control flags are always written, even over a
   * malformed stored value (which then starts from the safe default, OBSERVE). The session halt, the cancelled
   * approvals and their audit/journal rows are each in their own savepoint, so a damaged session row or an unverified
   * audit chain is reported instead of rolling back the kill switch. Lock order: session row, then ledger and audit,
   * then control (the entry unit's order after its fence). No environment check: halting is always allowed.
   */
  private halt(actor: string, patch: Partial<ControlState>, kind: 'RISK_HALT' | 'EMERGENCY_HALT', cancel: boolean): Promise<HaltResult> {
    return this.session.transaction(async query => {
      await query('SELECT 1 FROM brainos_sessions WHERE session_id=$1 FOR UPDATE', [BRAINOS_SESSION_ID]);
      await lockFinancialTables(query);
      const at = await postgresClock(query);
      const stored = await lockedControlValue(query);
      const { from, to } = planControlUpdate(stored.value, actor, patch, undefined, at);
      await writeControl(query, to, at);
      if (stored.unreadable) await appendPostgresJournal(query, 'RISK', UNREADABLE_CONTROL_NOTE, at);
      const cancelled = cancel ? await optional(query, 'mia_cancel', () => cancelPendingRows(query, actor, at)) : null;
      // The SQLite route skips a CLOSED session on stop; pause halts whatever suspendUnit allows (it ignores CLOSED).
      const halted = await optional(query, 'mia_session', async () => {
        const old = await readLocked(query);
        if (old && !(kind === 'EMERGENCY_HALT' && old.state === 'CLOSED')) await suspendUnit(query, old, kind, at);
      });
      const audited = await optional(query, 'mia_audit', async () => {
        await appendPostgresAudit(query, actor, 'control.update', { from, to }, AUDIT_UNVERIFIED);
        if (cancelled?.ok) await appendPostgresAudit(query, actor, 'orders.cancelPendingEntries', { count: cancelled.value }, AUDIT_UNVERIFIED);
      });
      if (kind === 'RISK_HALT') await appendPostgresJournal(query, 'INTERVENTION', `New orders paused by ${actor}`, at);
      if (cancelled?.ok) await appendPostgresJournal(query, 'INTERVENTION', `${cancelled.value} pending entries cancelled by ${actor}`, at);
      return { control: to, cancel: cancelled?.ok ? { state: 'CONFIRMED' as const, cancelled: cancelled.value } : null,
        auditRecorded: audited.ok, sessionHalted: halted.ok, controlReset: stored.unreadable };
    });
  }

  private published(control: ControlState) { bus.publish('mode', { ...control, display: displayMode(control) }); }

  /** POST /api/emergency/pause: pause new orders and halt the session's entries (RISK_HALT). */
  async pause(actor: string) {
    const done = await this.halt(actor, { pausedNewOrders: true }, 'RISK_HALT', false);
    this.published(done.control);
    return { state: 'CONFIRMED' as const, ...problems(done) };
  }

  /**
   * POST /api/control on PostgreSQL, for the changes that only reduce risk: pausing, the kill switch, and disabling more
   * strategies. A change that raises risk (mode, resume, clearing the kill switch, re-enabling a strategy) needs the
   * owner step-up, which moves with group D, so it is refused with nothing written. Same order as the SQLite route:
   * the stale-view check, then no write when nothing changes, then a RUNNING session's entries halt (EMERGENCY_HALT
   * for the kill switch, else RISK_HALT), then the control write. Lock order and savepoints as for halt().
   */
  async control(actor: string, patch: ControlPatch, expectedDisabledStrategies?: string[]):
    Promise<{ ok: true; control: ControlState & Partial<Record<'auditRecorded' | 'sessionHalted' | 'controlReset', boolean>> }
      | { ok: false; reason: 'STEP_UP_REQUIRED' | 'STALE_STRATEGIES' }> {
    const done = await this.session.transaction(async query => {
      await query('SELECT 1 FROM brainos_sessions WHERE session_id=$1 FOR UPDATE', [BRAINOS_SESSION_ID]);
      await lockFinancialTables(query);
      const at = await postgresClock(query);
      const stored = await lockedControlValue(query);
      const current = controlAuthorityFrom(stored.value).control;
      if (expectedDisabledStrategies && JSON.stringify(expectedDisabledStrategies) !== JSON.stringify(current.disabledStrategies))
        return { ok: false as const, reason: 'STALE_STRATEGIES' as const };
      if (controlRaisesRisk(current, patch)) return { ok: false as const, reason: 'STEP_UP_REQUIRED' as const };
      const changed = (patch.pausedNewOrders !== undefined && patch.pausedNewOrders !== current.pausedNewOrders)
        || (patch.emergency !== undefined && patch.emergency !== current.emergency)
        || (patch.disabledStrategies !== undefined && JSON.stringify(patch.disabledStrategies) !== JSON.stringify(current.disabledStrategies));
      // An unreadable stored value is always rewritten (never reported as if it were the stored state).
      if (!changed && !stored.unreadable) return { ok: true as const, control: current, changed: false, problems: {} };
      const halted = await optional(query, 'mia_session', async () => {
        const old = await readLocked(query);
        if (old?.state === 'RUNNING') await suspendUnit(query, old, patch.emergency ? 'EMERGENCY_HALT' : 'RISK_HALT', at);
      });
      const { from, to } = planControlUpdate(stored.value, actor, patch, undefined, at);
      await writeControl(query, to, at);
      if (stored.unreadable) await appendPostgresJournal(query, 'RISK', UNREADABLE_CONTROL_NOTE, at);
      const audited = await optional(query, 'mia_audit', () => appendPostgresAudit(query, actor, 'control.update', { from, to }, AUDIT_UNVERIFIED));
      return { ok: true as const, control: to, changed: true,
        problems: problems({ control: to, cancel: null, auditRecorded: audited.ok, sessionHalted: halted.ok, controlReset: stored.unreadable }) };
    });
    if (!done.ok) return done;
    if (done.changed) this.published(done.control);
    // A clean change answers exactly as SQLite does; any part that could not be recorded is named.
    return { ok: true, control: { ...done.control, ...done.problems } };
  }

  /** POST /api/emergency/cancel-pending. */
  cancelPending(actor: string) {
    return this.session.transaction(async query => {
      const old = await readLocked(query);
      if (old && old.environment !== 'PAPER') throw new Error('LIVE_EXECUTION_NOT_CERTIFIED');
      await lockFinancialTables(query);
      return cancelPendingUnit(query, actor, await postgresClock(query));
    });
  }

  /** POST /api/emergency/protect: a point-in-time verdict over the in-process market, with its journal line. */
  protect(asOf?: number) {
    return this.session.transaction(async query => protectionUnit(query, true, await postgresClock(query), asOf));
  }

  /**
   * POST /api/emergency/stop. The halt commits first (kill switch, pause, cancelled approvals, session halt). The
   * protection check and the alert follow in their own transaction; if they fail, the halt stands and the answer says
   * protection is UNVERIFIED.
   */
  async stop(actor: string, asOf?: number) {
    const done = await this.halt(actor, { emergency: true, pausedNewOrders: true }, 'EMERGENCY_HALT', true);
    this.published(done.control);
    const cancel = done.cancel ?? { state: 'FAILED' as const, cancelled: 0 };
    let protect: Awaited<ReturnType<typeof protectionUnit>> | { state: 'UNVERIFIED'; positions: [] } = { state: 'UNVERIFIED', positions: [] };
    try {
      const after = await this.session.transaction(async query => {
        const at = await postgresClock(query);
        const result = await protectionUnit(query, true, at, asOf);
        const alert = notificationRecord('CRITICAL', 'EMERGENCY STOP engaged',
          `new orders blocked, ${cancel.cancelled} pending entries cancelled, protection ${result.state}. Positions NOT auto-closed (policy).`,
          'risk', await notifyPrefs(query), at);
        const r = alert.row;
        await query('INSERT INTO notifications(id,ts,severity,title,body,source,delivery) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [r.id, r.ts, r.severity, r.title, r.body, r.source, r.delivery]);
        return { result, alert };
      });
      protect = after.result;
      bus.publish('notification', after.alert.event);
      if (after.alert.wantsTg) this.telegram(after.alert.telegramText, after.alert.row.id);
    } catch { /* The halt is committed; the answer reports protection UNVERIFIED. */ }
    return { pause: 'CONFIRMED' as const, cancel, protect, close: 'NOT_REQUESTED' as const, ...problems(done) };
  }

  private telegram(text: string, id: string) {
    sendTelegram(text, status => this.session.transaction(async query => {
      const [row] = await query('SELECT delivery FROM notifications WHERE id=$1 FOR UPDATE', [id]);
      if (row) await query('UPDATE notifications SET delivery=$1 WHERE id=$2',
        [JSON.stringify({ ...JSON.parse(String(row.delivery)), telegram: status }), id]);
    })).catch(() => {});
  }
}

/** Extra fields only when part of the halt could not be recorded; a clean halt answers exactly as SQLite does. */
function problems(done: HaltResult) {
  return {
    ...(done.auditRecorded ? {} : { auditRecorded: false }),
    ...(done.sessionHalted ? {} : { sessionHalted: false }),
    ...(done.controlReset ? { controlReset: true } : {}),
  };
}
