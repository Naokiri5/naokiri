/**
 * Pure protection-incident transition rules shared by the incumbent SQLite writer (exec/incidents.ts) and the
 * isolated PostgreSQL rehearsal port (exec/postgresIncidents.ts). No I/O: callers own transactions, fencing,
 * clocks and side effects (notifications, journal, bus), so both stores apply identical state transitions.
 *
 * Lifecycle: OPEN (position cannot be protected) -> RECOVERED (executable data returned or position closed)
 * -> ACKNOWLEDGED (owner note). A repeat detection re-opens a RECOVERED incident. At most one OPEN/RECOVERED
 * incident exists per position (enforced by the protection_incidents_one_active unique index).
 */
export type IncidentStatus = 'OPEN' | 'RECOVERED' | 'ACKNOWLEDGED';
export interface Incident { id: string; position_id: string; instrument: string; status: IncidentStatus; reason: string; opened_at: number; last_seen_at: number;
  last_notified_at: number; occurrences: number; recovered_at: number | null; acknowledged_at: number | null; acknowledged_by: string | null; ack_note: string | null }
export class IncidentError extends Error { constructor(msg: string, public statusCode = 409) { super(msg); } }

export const REALERT_MS = 600_000;
export const INCIDENT_ACK_ACTION = 'risk.incident.ack';
const REASON_MAX = 300, NOTE_MAX = 1000, AUDIT_NOTE_MAX = 200;

export const incidentReason = (reason: string) => reason.slice(0, REASON_MAX);

/** What a detection does to the active incident for a position, and whether the owner must be alerted. */
export type ReportPlan =
  | { kind: 'open'; alert: true }
  | { kind: 'refresh'; id: string; alert: boolean; lastNotifiedAt: number };

export function planReport(active: Pick<Incident, 'id' | 'status' | 'last_notified_at'> | null | undefined, nowTs: number): ReportPlan {
  if (!active) return { kind: 'open', alert: true };
  // Re-alert when a recovered problem returns, or when the problem persisted for a full re-alert window.
  const alert = active.status === 'RECOVERED' || nowTs - active.last_notified_at >= REALERT_MS;
  return { kind: 'refresh', id: active.id, alert, lastNotifiedAt: alert ? nowTs : active.last_notified_at };
}

export type AcknowledgePlan =
  | { kind: 'noop'; incident: Incident }
  | { kind: 'acknowledge'; incident: Incident; note: string; auditDetail: { id: string; positionId: string; note: string } };

/**
 * Owner acknowledgement. An OPEN incident (problem still present) cannot be acknowledged; acknowledging never
 * lifts the entry block, which lifts only when data recovers. Check order is part of the API contract.
 */
export function planAcknowledge(actor: string, incident: Incident | null | undefined, note: string): AcknowledgePlan {
  if (actor !== 'owner') throw new IncidentError('only the owner may acknowledge protection incidents', 403);
  if (!incident) throw new IncidentError('incident not found', 404);
  if (incident.status === 'ACKNOWLEDGED') return { kind: 'noop', incident };
  if (incident.status === 'OPEN') throw new IncidentError('incident is still OPEN: the position cannot be exited yet. Restore market data or close the position manually once a fresh book is available, then acknowledge.');
  if (!note.trim()) throw new IncidentError('a note describing the operator action is required', 400);
  return { kind: 'acknowledge', incident, note: note.slice(0, NOTE_MAX),
    auditDetail: { id: incident.id, positionId: incident.position_id, note: note.slice(0, AUDIT_NOTE_MAX) } };
}
