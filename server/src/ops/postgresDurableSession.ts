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
  const raw = (await query(`SELECT session_id,version::text,state,environment,mind,lease_holder,lease_acquired_at::text,
    fence_epoch::text,suspend_reason,started_at::text,closed_at::text,updated_at::text,market_scope,
    capital_ceiling,risk_policy_version::text,authorized_by,authorized_at::text,expires_at::text,strategy_config_version,
    lease_epoch::text FROM brainos_sessions WHERE session_id=$1 FOR UPDATE`, [BRAINOS_SESSION_ID]))[0];
  if (!raw) return null;
  const parsed = sessionRow.safeParse(raw);
  // Do not expose stored owner identity, capital or evidence in validation errors.
  if (!parsed.success) throw new Error('SESSION_CHECKPOINT_INVALID');
  return parsed.data;
}

/** Only state, fence association and version are writable through this risk-reducing adapter.
 * No session creation, authorization, order submission, or ledger writes. */
async function persist(query: PgQuery, old: DurableBrainosSession, transition: SessionTransition, at: number) {
  const next = advanceSession(old, transition, at);
  const rows = await query(`UPDATE brainos_sessions SET version=$1,state=$2,lease_holder=$3,
    lease_acquired_at=$4,lease_epoch=$5,suspend_reason=$6,updated_at=$7
    WHERE session_id=$8 AND version=$9 RETURNING session_id`,
  [next.version, next.state, next.lease_holder, next.lease_acquired_at, next.lease_epoch,
    next.suspend_reason, at, BRAINOS_SESSION_ID, old.version]);
  if (rows.length !== 1) throw new Error('SESSION_CHECKPOINT_CONFLICT');
  await query(`INSERT INTO brainos_session_events(session_id,version,from_state,to_state,kind,fence_epoch,ts,mandate_json)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
  [BRAINOS_SESSION_ID, next.version, old.state, next.state, transition.kind, next.fence_epoch, at, mandateSnapshot(next)]);
  return next;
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
      await query(`UPDATE orders SET status='CANCELLED',reject_reason=$1,updated_at=$2
        WHERE account=$3 AND venue=$4 AND side='BUY' AND purpose='ENTRY' AND ${UNFILLED_APPROVAL}`,
      ['session mandate expired', at, PAPER_ACCOUNT, VENUE]);
      return persist(query, old, transition, at);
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
