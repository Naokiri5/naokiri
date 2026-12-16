import { z } from 'zod';
import { auditRecord } from '../core/audit.js';
import { uid } from '../core/util.js';
import { type LeaseFence, ownsFenceAt } from '../ops/leaseContract.js';
import { lockPostgresFence } from '../ops/postgresLease.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresClock, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { incidentReason, INCIDENT_ACK_ACTION, planAcknowledge, planReport, type Incident } from './incidentContract.js';

/**
 * F6.02 slice: protection-incident latch on the isolated PostgreSQL rehearsal schema. Same transition rules as the
 * incumbent SQLite writer (exec/incidents.ts) through exec/incidentContract.ts. Not wired to the API, the bot or the
 * risk gate; the SQLite store remains the only runtime authority until the qualified cutover.
 *
 * Differences from SQLite, by design for shared storage:
 * - Detection and recovery writes require the current engine fence and use the database clock, re-checking the
 *   fence before commit (lock order: lease epoch -> lease -> incident rows). The SQLite fence is optional there.
 * - Owner acknowledgement appends to the hash-chained audit log in the same transaction, serialised by an audit
 *   table lock like the PostgreSQL allocation port.
 * - Side effects (notify, journal, bus) are not performed here; the result reports whether an alert is due so a
 *   caller can deliver it after commit. No network I/O happens inside a transaction. Known gap before wiring: if the
 *   COMMIT acknowledgement is lost, a retry sees the committed incident and reports alert=false, so the first alert
 *   can be lost. Delivery must move to the durable dispatch outbox (F6.06) before this port gains runtime authority.
 */
// Validate before converting so a malformed stored integer fails as PROTECTION_INCIDENT_INVALID, not a transform throw.
const integer = z.string().regex(/^\d{1,16}$/).transform(Number).refine(Number.isSafeInteger);
const incidentRow = z.object({
  id: z.string().min(1), position_id: z.string().min(1), instrument: z.string().min(1),
  status: z.enum(['OPEN', 'RECOVERED', 'ACKNOWLEDGED']), reason: z.string(),
  opened_at: integer, last_seen_at: integer, last_notified_at: integer, occurrences: integer.refine(n => n > 0),
  recovered_at: integer.nullable(), acknowledged_at: integer.nullable(),
  acknowledged_by: z.string().nullable(), ack_note: z.string().nullable(),
});
const PROJECTION = `i.id,i.position_id,i.instrument,i.status,i.reason,i.opened_at::text,i.last_seen_at::text,
  i.last_notified_at::text,i.occurrences::text,i.recovered_at::text,i.acknowledged_at::text,i.acknowledged_by,i.ack_note`;

function parseIncident(raw: Record<string, unknown> | undefined): Incident | null {
  if (!raw) return null;
  const parsed = incidentRow.safeParse(raw);
  // Do not echo stored notes or reasons in validation errors.
  if (!parsed.success) throw new Error('PROTECTION_INCIDENT_INVALID');
  return parsed.data;
}

export interface ReportResult { id: string; alert: boolean; at: number }

/** Lock the active (OPEN or RECOVERED) incident row for a position, under the caller's engine fence. */
export async function lockActiveIncident(query: PgQuery, positionId: string): Promise<Incident | null> {
  return parseIncident((await query(`SELECT ${PROJECTION} FROM protection_incidents i
    WHERE i.position_id=$1 AND i.status IN ('OPEN','RECOVERED') FOR UPDATE`, [positionId]))[0]);
}

/**
 * Open or refresh the incident inside the caller's fenced transaction, given the active row the caller locked.
 * Shared by the standalone latch and the protected exit (exec/postgresProtectedExit.ts), so both apply the same rules.
 */
export async function reportIncidentUnit(query: PgQuery, active: Incident | null, position: { id: string; instrument: string },
  reason: string, now: number): Promise<ReportResult> {
  const plan = planReport(active, now);
  if (plan.kind === 'open') {
    const id = uid('inc');
    await query(`INSERT INTO protection_incidents(id,position_id,instrument,status,reason,opened_at,last_seen_at,last_notified_at,occurrences)
      VALUES($1,$2,$3,'OPEN',$4,$5,$5,$5,1)`, [id, position.id, position.instrument, incidentReason(reason), now]);
    return { id, alert: true, at: now };
  }
  const rows = await query(`UPDATE protection_incidents SET status='OPEN',reason=$1,last_seen_at=$2,occurrences=occurrences+1,
    recovered_at=NULL,last_notified_at=$3 WHERE id=$4 AND status IN ('OPEN','RECOVERED') RETURNING id`,
  [incidentReason(reason), now, plan.lastNotifiedAt, plan.id]);
  if (rows.length !== 1) throw new Error('PROTECTION_INCIDENT_CONFLICT');
  return { id: plan.id, alert: plan.alert, at: now };
}

/** OPEN -> RECOVERED inside the caller's fenced transaction. Returns whether a row changed. */
export async function recoverIncidentUnit(query: PgQuery, positionId: string, now: number): Promise<boolean> {
  return (await query(`UPDATE protection_incidents SET status='RECOVERED',recovered_at=$1
    WHERE position_id=$2 AND status='OPEN' RETURNING id`, [now, positionId])).length > 0;
}

export class PostgresProtectionIncidents {
  constructor(private readonly session: PostgresRehearsalSession) {}

  private async fenced<T>(fence: LeaseFence, work: (query: PgQuery, now: number) => Promise<T>) {
    if (fence.name !== 'engine') throw new Error('Engine lease required');
    return this.session.transaction(async query => {
      const { lease, now } = await lockPostgresFence(query, fence);
      const result = await work(query, now);
      if (!ownsFenceAt(lease, fence, await postgresClock(query))) throw new Error('Engine lease lost');
      return result;
    });
  }

  /** Record (or refresh) the incident for a position that cannot currently be protected. Idempotent per position. */
  async report(fence: LeaseFence, position: { id: string; instrument: string }, reason: string): Promise<ReportResult> {
    return this.fenced(fence, async (query, now) =>
      reportIncidentUnit(query, await lockActiveIncident(query, position.id), position, reason, now));
  }

  /** Executable data is back: OPEN -> RECOVERED. Returns whether a row changed. */
  async markRecovered(fence: LeaseFence, positionId: string): Promise<boolean> {
    return this.fenced(fence, async (query, now) => recoverIncidentUnit(query, positionId, now));
  }

  /** Positions that closed cannot stay unprotected. Returns the number of recovered incidents. */
  async sweepClosedPositions(fence: LeaseFence): Promise<number> {
    return this.fenced(fence, async (query, now) =>
      (await query(`UPDATE protection_incidents SET status='RECOVERED',recovered_at=$1
        WHERE status='OPEN' AND position_id IN (SELECT id FROM positions WHERE status<>'OPEN') RETURNING id`, [now])).length);
  }

  /** Entry-blocking incident for an account on one consistent snapshot (same predicate as the SQLite risk gate). */
  async openPositionIncidentForAccount(account: string): Promise<Incident | null> {
    return this.session.readSnapshot(async query => parseIncident((await query(`SELECT ${PROJECTION}
      FROM protection_incidents i JOIN positions p ON p.id=i.position_id
      WHERE p.account=$1 AND p.status='OPEN' AND i.status='OPEN' ORDER BY i.opened_at,i.id LIMIT 1`, [account]))[0]));
  }

  /** Owner acknowledgement with its audit record in one transaction. Never lifts the entry block. */
  async acknowledge(actor: string, id: string, note: string): Promise<Incident> {
    return this.session.transaction(async query => {
      const current = actor === 'owner'
        ? parseIncident((await query(`SELECT ${PROJECTION} FROM protection_incidents i WHERE i.id=$1 FOR UPDATE`, [id]))[0])
        : null;
      const plan = planAcknowledge(actor, current, note);
      if (plan.kind === 'noop') return plan.incident;
      await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
      const at = await postgresClock(query);
      const previous = (await query('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1'))[0];
      if (previous && (typeof previous.hash !== 'string' || !/^[a-f0-9]{64}$/.test(previous.hash)))
        throw new Error('PROTECTION_INCIDENT_AUDIT_UNVERIFIED');
      const row = auditRecord(previous ? String(previous.hash) : null, at, actor, INCIDENT_ACK_ACTION, plan.auditDetail);
      const updated = parseIncident((await query(`UPDATE protection_incidents i SET status='ACKNOWLEDGED',acknowledged_at=$1,
        acknowledged_by=$2,ack_note=$3 WHERE i.id=$4 AND i.status='RECOVERED' RETURNING ${PROJECTION}`, [at, actor, plan.note, id]))[0]);
      if (!updated) throw new Error('PROTECTION_INCIDENT_CONFLICT');
      await query('INSERT INTO audit_log(ts,actor,action,detail,prev_hash,hash) VALUES($1,$2,$3,$4,$5,$6)',
        [row.ts, row.actor, row.action, row.detail, row.prev_hash, row.hash]);
      return updated;
    });
  }
}
