import { all, get, run, tx } from '../db/db.js';
import { uid } from '../core/util.js';
import { notify } from '../notify/notify.js';
import { journal } from '../journal/journal.js';
import { audit } from '../core/audit.js';
import { bus } from '../core/bus.js';
import { assertWriteFence, type LeaseFence } from '../ops/lease.js';
import { IncidentError, incidentReason, INCIDENT_ACK_ACTION, planAcknowledge, planReport, type Incident } from './incidentContract.js';

/**
 * Persistent protection incidents (CLAUDE.md invariant #4). When an open paper position cannot be evaluated or exited
 * because market data is stale, missing, future-dated or too thin, MIA never invents a fill: the position stays open
 * and an incident is recorded here. It survives restarts, de-duplicates repeated detections, re-alerts at most every
 * REALERT_MS, moves to RECOVERED when executable data returns, and stays visible until the owner acknowledges it.
 * While an open position has an OPEN incident the risk gate refuses new entries across its account.
 */
export { IncidentError, REALERT_MS, type Incident, type IncidentStatus } from './incidentContract.js';

const active = (positionId: string) => get<Incident>("SELECT * FROM protection_incidents WHERE position_id=? AND status IN ('OPEN','RECOVERED')", positionId);

/** Record (or refresh) an incident for a position that cannot currently be protected. Idempotent per position. */
export function reportUnprotected(p: { id: string; instrument: string }, reason: string, nowTs = Date.now(), fence?: LeaseFence) {
  let alert = false; let id: string;
  tx(() => {
    assertWriteFence(fence);
    const plan = planReport(active(p.id), nowTs);
    alert = plan.alert;
    if (plan.kind === 'open') {
      id = uid('inc');
      run(`INSERT INTO protection_incidents(id,position_id,instrument,status,reason,opened_at,last_seen_at,last_notified_at,occurrences) VALUES (?,?,?,?,?,?,?,?,1)`,
        id, p.id, p.instrument, 'OPEN', incidentReason(reason), nowTs, nowTs, nowTs);
    } else {
      id = plan.id;
      run(`UPDATE protection_incidents SET status='OPEN', reason=?, last_seen_at=?, occurrences=occurrences+1, recovered_at=NULL, last_notified_at=? WHERE id=?`,
        incidentReason(reason), nowTs, plan.lastNotifiedAt, id);
    }
  });
  if (alert) {
    notify('CRITICAL', `Protection unverified: ${p.instrument}`, `${reason}. The paper position stays open. New entries across the paper account are blocked until protection is restored. Review the incident in the Risk Center.`, 'risk');
    journal('RISK', `Protection incident for ${p.instrument}: ${reason}`, p.id);
    bus.publish('risk', { incident: id!, status: 'OPEN' });
  }
  return id!;
}
/** Executable data is back (or the position closed): OPEN → RECOVERED. It still awaits owner acknowledgement. */
export function markRecovered(positionId: string, nowTs = Date.now(), fence?: LeaseFence) {
  const r = tx(() => {
    assertWriteFence(fence);
    return run("UPDATE protection_incidents SET status='RECOVERED', recovered_at=? WHERE position_id=? AND status='OPEN'", nowTs, positionId);
  });
  if (Number(r.changes)) { journal('RISK', 'Protection restored: executable market data available again', positionId); bus.publish('risk', { positionId, status: 'RECOVERED' }); }
}
/** Positions that closed (e.g. manually) cannot stay "unprotected". */
export function sweepClosedPositions(nowTs = Date.now(), fence?: LeaseFence) {
  tx(() => {
    assertWriteFence(fence);
    run("UPDATE protection_incidents SET status='RECOVERED', recovered_at=? WHERE status='OPEN' AND position_id IN (SELECT id FROM positions WHERE status<>'OPEN')", nowTs);
  });
}
/** Reduce-only exits and recovery continue while an unresolved open position blocks new account exposure. */
export function openPositionIncidentForAccount(account: string) {
  // Include the active-index predicate so this checks open positions without scanning historical incidents.
  return get<Incident>(`SELECT i.* FROM protection_incidents i JOIN positions p ON p.id=i.position_id
    WHERE p.account=? AND p.status='OPEN' AND i.status IN ('OPEN','RECOVERED') AND i.status='OPEN'
    ORDER BY i.opened_at,i.id LIMIT 1`, account) ?? null;
}
export function listIncidents(includeAcknowledged = false, limit = 100) {
  return all<Incident>(`SELECT * FROM protection_incidents ${includeAcknowledged ? '' : "WHERE status IN ('OPEN','RECOVERED')"} ORDER BY opened_at DESC LIMIT ?`, Math.min(500, Math.max(1, limit)));
}
/**
 * Owner acknowledgement of a RECOVERED incident, with a note describing the action taken. An OPEN incident cannot be
 * acknowledged, and acknowledging never lifts the entry block, which lifts only when data recovers. The read, the
 * status-guarded update and the audit record share one transaction, so a concurrent re-open cannot be acknowledged.
 */
export function acknowledgeIncident(actor: string, id: string, note: string, nowTs = Date.now()) {
  return tx(() => {
    const plan = planAcknowledge(actor, actor === 'owner' ? get<Incident>('SELECT * FROM protection_incidents WHERE id=?', id) : undefined, note);
    if (plan.kind === 'noop') return plan.incident;
    const r = run("UPDATE protection_incidents SET status='ACKNOWLEDGED', acknowledged_at=?, acknowledged_by=?, ack_note=? WHERE id=? AND status='RECOVERED'", nowTs, actor, plan.note, id);
    if (Number(r.changes) !== 1) throw new IncidentError('incident changed while acknowledging; reload and retry');
    audit(actor, INCIDENT_ACK_ACTION, plan.auditDetail);
    return get<Incident>('SELECT * FROM protection_incidents WHERE id=?', id)!;
  });
}
