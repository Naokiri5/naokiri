/**
 * Account protection admission of the deterministic risk gate, shared by the incumbent SQLite gate and the PostgreSQL
 * rehearsal (BrainOS G2, PHOENIX PH03 pattern). The facts are the persisted owner control state, the count of
 * unreconciled PAPER orders, the oldest open protection incident and the open positions without a canonical protective
 * stop. The denials are pure functions, so both stores reach the same reason codes; the gate keeps calling them at
 * their original places, so the reason order is unchanged. Any unreadable fact throws, which fails the gate closed.
 * Not part of this contract: storage, evidence integrity, runtime integrity, marks and sizing.
 */
import { controlAuthorityFrom, type ControlState } from '../core/mode.js';
import { PAPER_STOP_TYPE, VENUE } from '../exec/paperOrders.js';
import { paperRecoveryQueries } from '../exec/recoveryContract.js';

export interface AccountProtectionFacts {
  authority: ReturnType<typeof controlAuthorityFrom>;
  unreconciledOrders: number;
  /** Oldest OPEN incident on an open position of the account, null when none. */
  openIncidentId: string | null;
  /** Open position ids with no canonical active stop, ordered by opened_at, id. */
  unprotectedPositionIds: string[];
}

export interface AccountProtectionArgs { account: string }

/** Explicit dialect choices for this known query set. */
export function accountProtectionQueries(dialect: 'sqlite' | 'postgres') {
  const recovery = paperRecoveryQueries(dialect);
  const n = (i: number) => (dialect === 'sqlite' ? '?' : `$${i}`);
    return {
    control: `SELECT value FROM settings WHERE key=${n(1)}`,
    unresolved: dialect === 'sqlite' ? recovery.unresolved : `SELECT (${recovery.unresolved})::text AS count`,
    incident: `SELECT i.id FROM protection_incidents i JOIN positions p ON p.id=i.position_id
      WHERE p.account=${n(1)} AND p.status='OPEN' AND i.status IN ('OPEN','RECOVERED') AND i.status='OPEN' ORDER BY i.opened_at,i.id LIMIT 1`,
    unprotected: recovery.unprotectedPositions,
  };
}

/** Bound parameters for each query, in placeholder order. */
export function accountProtectionParams(a: AccountProtectionArgs) {
  const recovery = [a.account, VENUE, PAPER_STOP_TYPE];
  return { control: ['control'], unresolved: recovery, incident: [a.account], unprotected: recovery };
}

/** A COUNT(*) that is not a non-negative safe integer means recovery cannot be verified (unreconciledPaperOrders). */
function orderCount(value: unknown): number {
  const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new Error('PAPER_ORDER_RECOVERY_UNAVAILABLE');
  return count;
}

const textId = (value: unknown, code: string) => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(code);
  return value;
};

/**
 * Database rows to facts. A missing control setting is the default (OBSERVE). Malformed control JSON throws the
 * JSON.parse error, as the incumbent getSetting did.
 */
export function accountProtectionFacts(rows: {
  control?: { value: unknown } | null; unresolved?: { count: unknown } | null;
  incident?: { id: unknown } | null; unprotected: Array<{ id: unknown }>;
}): AccountProtectionFacts {
  const parsed = rows.control ? JSON.parse(String(rows.control.value)) as Partial<ControlState> : {};
  return {
    authority: controlAuthorityFrom(parsed),
    unreconciledOrders: orderCount(rows.unresolved?.count),
    openIncidentId: rows.incident ? textId(rows.incident.id, 'PROTECTION_INCIDENT_ROW_INVALID') : null,
    unprotectedPositionIds: rows.unprotected.map(r => textId(r.id, 'POSITION_ROW_INVALID')),
  };
}

/** Owner control and mode denials, then reconciliation, in the incumbent order. */
export function controlDenials(facts: AccountProtectionFacts): string[] {
  const deny: string[] = [];
  const ctl = facts.authority.control;
  if (ctl.emergency) deny.push('EMERGENCY_STOP_ACTIVE');
  if (ctl.pausedNewOrders) deny.push('NEW_ORDERS_PAUSED');
  if (facts.authority.unavailableMode) deny.push('MODE_NOT_PAPER');
  else if (ctl.mode === 'OBSERVE') deny.push('MODE_READ_ONLY');
  else if (ctl.mode !== 'PAPER' && ctl.mode !== 'APPROVAL') deny.push('MODE_NOT_PAPER');
  if (facts.unreconciledOrders) deny.push('UNRECONCILED_PAPER_ORDERS');
  return deny;
}

export const strategyDisabledDenials = (facts: AccountProtectionFacts, strategyId: string) =>
  facts.authority.control.disabledStrategies.includes(strategyId) ? [`STRATEGY_DISABLED:${strategyId}`] : [];

/** Unverified protection on any open position makes aggregate account risk unknowable. */
export const incidentDenials = (facts: AccountProtectionFacts) =>
  facts.openIncidentId ? [`PROTECTION_INCIDENT_OPEN:${facts.openIncidentId}`] : [];

/** Missing stops produce no order row to quarantine; detect them before the next monitor pass persists an incident. */
export const protectionDenials = (facts: AccountProtectionFacts) =>
  facts.unprotectedPositionIds.length ? [`POSITION_PROTECTION_INVALID:${facts.unprotectedPositionIds.join(',')}`] : [];
