import { getSetting, setSetting } from './settings.js';
import { audit } from './audit.js';
import { bus } from './bus.js';

/** Part 9 / 26.2 permission modes. Execution can be disabled without disabling monitoring. */
export type Mode = 'OBSERVE' | 'PAPER' | 'APPROVAL' | 'BOUNDED_LIVE';
export interface ControlState { mode: Mode; pausedNewOrders: boolean; emergency: boolean; disabledStrategies: string[]; updatedAt: number }
const DEFAULT: ControlState = { mode: 'OBSERVE', pausedNewOrders: false, emergency: false, disabledStrategies: [], updatedAt: 0 };

function isAvailableMode(mode: unknown): mode is Exclude<Mode, 'BOUNDED_LIVE'> {
  return mode === 'OBSERVE' || mode === 'PAPER' || mode === 'APPROVAL';
}

function effectiveControl(control: ControlState): ControlState {
  return isAvailableMode(control.mode) ? control : { ...control, mode: 'OBSERVE' };
}

// One persisted authority, two views: safe effective state for UI/monitoring,
// and explicit denial provenance for financial decisions. Read atomically once.
export function controlAuthority() {
  return controlAuthorityFrom(getSetting<Partial<ControlState>>('control', {}));
}
/**
 * The same authority from an already-parsed stored `control` setting, so the PostgreSQL rehearsal reader reaches exactly
 * the incumbent view (risk/accountProtectionContract.ts). Missing fields take the defaults; an unavailable mode is
 * reported, never silently trusted.
 */
export function controlAuthorityFrom(parsed: Partial<ControlState>) {
  const stored: ControlState = { ...DEFAULT, ...parsed };
  return { control: effectiveControl(stored), unavailableMode: !isAvailableMode(stored.mode) };
}
export const getControl = (): ControlState => controlAuthority().control;
export function displayMode(c = getControl()) {
  if (c.emergency) return 'EMERGENCY';
  if (c.pausedNewOrders) return 'PAUSED';
  return ({ OBSERVE: 'READ-ONLY', PAPER: 'PAPER', APPROVAL: 'USER-APPROVAL (PAPER)', BOUNDED_LIVE: 'BOUNDED LIVE' } as const)[c.mode];
}
export function updateControl(actor: string, patch: Partial<ControlState>, gateCheck?: (m: Mode) => { ok: boolean; reason?: string }) {
  const { from, to } = planControlUpdate(getSetting<Partial<ControlState>>('control', {}), actor, patch, gateCheck, Date.now());
  setSetting('control', to);
  audit(actor, 'control.update', { from, to });
  bus.publish('mode', { ...to, display: displayMode(to) });
  return to;
}

/**
 * updateControl's rules from a stored control value, shared by both stores: the LIVE lock, Trader Joe's advisory-only
 * rule, owner-only mode changes and risk-only changes by automated actors. Throws on refusal; writes nothing.
 */
export function planControlUpdate(storedValue: Partial<ControlState>, actor: string, patch: Partial<ControlState>,
  gateCheck: ((m: Mode) => { ok: boolean; reason?: string }) | undefined, now: number): { from: ControlState; to: ControlState } {
  // LIVE is not implemented or certified. Enforce this at the canonical mode authority,
  // not only at HTTP routes: an internal owner-context caller may omit gateCheck or
  // supply a permissive callback. Future LIVE support requires a server-owned,
  // non-optional certification/authorization check here before this lock is removed.
  if (patch.mode === 'BOUNDED_LIVE') {
    throw new Error('BOUNDED_LIVE blocked: no certified live venue, signer or core authorization is available');
  }
  if (actor === 'trader-joe') throw new Error('Trader Joe is advisory only. Use the Risk Center for control changes.');
  if (patch.mode !== undefined && !isAvailableMode(patch.mode)) throw new Error('invalid execution mode');
  const stored: ControlState = { ...DEFAULT, ...storedValue };
  const cur = effectiveControl(stored);
  if (patch.mode && patch.mode !== cur.mode) {
    if (actor !== 'owner') throw new Error('only the authenticated owner may change execution mode');
    const g = gateCheck?.(patch.mode) ?? { ok: true };
    if (!g.ok) throw new Error(g.reason ?? 'mode blocked by release gate');
  }
  // Automated supervisors may only reduce risk.
  if (actor !== 'owner') {
    if (patch.pausedNewOrders === false || patch.emergency === false) throw new Error(`${actor} may not resume trading; owner action required`);
    if (patch.disabledStrategies && cur.disabledStrategies.some((id) => !patch.disabledStrategies!.includes(id))) throw new Error(`${actor} may not re-enable strategies`);
  }
  return { from: stored, to: { ...cur, ...patch, mode: patch.mode ?? cur.mode, updatedAt: now } };
}
