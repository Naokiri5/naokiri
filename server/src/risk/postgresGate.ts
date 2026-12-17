/**
 * PostgreSQL rehearsal of the canonical risk gate (BrainOS G2). The rules are not re-implemented: this module reads one
 * PostgreSQL snapshot up front and hands the incumbent gate (evaluateRiskWith) a RiskReads that replays each result, or
 * the error its read raised, at the place the gate asks for it. Reason codes, their order, sizing and the evaluated
 * fields are therefore those of the SQLite gate on the same data. Market data stays in memory and is read by the gate
 * itself. Storage capacity is a property of the host, so the caller supplies it.
 *
 * `evaluateRiskPostgres` runs on the caller's query, so a locked entry unit can evaluate inside its own transaction;
 * `readRiskPostgres` wraps it in one bounded read-only snapshot. The caller's transaction must be REPEATABLE READ or
 * SERIALIZABLE, and a rejected promise (BEGIN, SET LOCAL or COMMIT failing) must be treated as a denial. Not wired into the runtime: SQLite stays the only
 * authoritative store until the single-writer switch (G3).
 */
import { J, P } from '../db/db.js';
import { postgresEvidenceIntegrity } from '../ditas/postgresEvidenceIntegrity.js';
import { postgresStrategyQualification } from '../lab/postgresQualification.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresInteger, type PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { postgresRuntimeIntegrity } from '../ops/postgresRuntimeIntegrity.js';
import type { StorageStatus } from '../ops/storage.js';
import { executableMarkFor } from '../portfolio/executableMarks.js';
import { PAPER_ACCOUNT, type PositionRow } from '../portfolio/ledger.js';
import { postgresAccountState } from '../portfolio/postgresAccountState.js';
import { evaluateRiskWith, type RiskDecision, type RiskProposal, type RiskReads } from './gate.js';
import { RiskPolicy } from './policy.js';
import { postgresAccountProtection } from './postgresAccountProtection.js';
import { postgresEntryHistory } from './postgresEntryThrottle.js';
import { readRiskSnapshot } from './postgresRiskRead.js';
import { postgresStrategyAdmission } from './postgresStrategyAdmission.js';

export interface PostgresGateHost {
  /** Storage capacity of the authoritative database's host, as the incumbent storageStatus reports it. */
  storage: (nowTs: number) => StorageStatus;
}

/** A read performed up front, replayed when the gate asks: its value, or the error it raised. */
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
async function settle<T>(read: () => Promise<T>): Promise<Settled<T>> {
  try { return { ok: true, value: await read() }; } catch (error) { return { ok: false, error }; }
}
const replay = <T>(r: Settled<T>): T => { if (r.ok) return r.value; throw r.error; };
/** A read the gate never reaches for this proposal; asking for it would be a contract bug, which denies. */
const unread = (name: string) => () => { throw new Error(`RISK_READ_NOT_PREPARED: ${name}`); };

const INTEGER_COLUMNS = ['opened_at', 'closed_at', 'max_hold_ms'] as const;
const POSITION_PROJECTION = `id, account, instrument, market, direction, strategy, qty, entry_price, stop_price, initial_stop, targets, status,
  opened_at::text AS opened_at, closed_at::text AS closed_at, exit_price, realized_pnl, fees, max_hold_ms::text AS max_hold_ms,
  decision_id, exit_reason, planned_risk, mfe, mae`;

/** Open positions in openPositions() order, with the incumbent field types. */
async function postgresOpenPositions(query: PgQuery, account: string): Promise<PositionRow[]> {
  return (await query(`SELECT ${POSITION_PROJECTION} FROM positions WHERE account=$1 AND status='OPEN' ORDER BY opened_at, id`, [account]))
    .map(row => {
      const out: Record<string, unknown> = { ...row };
      for (const column of INTEGER_COLUMNS) out[column] = row[column] === null ? null : postgresInteger(row[column]);
      return out as unknown as PositionRow;
    });
}

/** The newest stored policy, unvalidated, exactly as currentPolicy() returns it (the gate re-validates it). */
async function postgresStoredPolicy(query: PgQuery): Promise<{ version: number; policy: unknown } | null> {
  const row = (await query('SELECT version::text AS version, policy FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0];
  if (!row) return null;
  return { version: postgresInteger(row.version), policy: P(row.policy as string | null) };
}

/**
 * The gate reads open positions more than once (capacity and correlation, then equity and stress), so every read must
 * see one snapshot. Under READ COMMITTED a position committed between them would be counted in one and missing from the
 * other; refuse to evaluate in that case. The error is replayed as the policy read, so the gate denies before any sizing.
 */
async function requireSnapshotIsolation(query: PgQuery): Promise<void> {
  const level = String((await query("SELECT current_setting('transaction_isolation') AS level"))[0]?.level ?? '');
  if (level !== 'repeatable read' && level !== 'serializable') throw new Error(`RISK_READ_NOT_SNAPSHOT: isolation is ${level || 'unknown'}`);
}

/** Reads every gate input for this proposal from one snapshot, then evaluates the incumbent gate over them. */
export async function evaluateRiskPostgres(query: PgQuery, p: RiskProposal, nowTs: number, host: PostgresGateHost): Promise<RiskDecision> {
  const account = PAPER_ACCOUNT;
  const policy = await settle(async () => { await requireSnapshotIsolation(query); return postgresStoredPolicy(query); });
  const reads: RiskReads = {
    policy: () => replay(policy),
    protection: unread('protection'), storage: host.storage, evidenceIntegrity: unread('evidenceIntegrity'),
    runtimeIntegrity: unread('runtimeIntegrity'), strategyAdmission: unread('strategyAdmission'), qualification: unread('qualification'),
    openPositions: unread('openPositions'), accountState: unread('accountState'), entryHistory: unread('entryHistory'),
  };
  // Without a valid stored policy the gate denies before any other read; the rest needs the policy's terms.
  const parsed = policy.ok && policy.value ? RiskPolicy.safeParse(policy.value.policy) : null;
  if (parsed?.success) {
    const pol = parsed.data;
    const [protection, evidence, runtime, admission, qualification, open, state, history] = [
      await settle(() => postgresAccountProtection(query, { account })),
      await settle(() => postgresEvidenceIntegrity(query, nowTs)),
      await settle(() => postgresRuntimeIntegrity(query, nowTs)),
      await settle(() => postgresStrategyAdmission(query, { strategyId: p.strategyId })),
      await settle(() => postgresStrategyQualification(query, p.strategyId)),
      await settle(() => postgresOpenPositions(query, account)),
      await settle(() => postgresAccountState(query, { account, nowTs, markFor: executableMarkFor, stress: pol })),
      await settle(() => postgresEntryHistory(query, { account, instrumentId: p.instrumentId, idempotencyKey: p.idempotencyKey,
        nowTs, windowMs: pol.entryFrequencyWindowMs ?? 0 })),
    ];
    // Each replay checks that the gate asks with the arguments the snapshot was read for.
    const expect = (ok: boolean, name: string) => { if (!ok) throw new Error(`RISK_READ_ARGUMENTS_CHANGED: ${name}`); };
    Object.assign(reads, {
      protection: (a: string) => { expect(a === account, 'protection'); return replay(protection); },
      evidenceIntegrity: (t: number) => { expect(t === nowTs, 'evidenceIntegrity'); return replay(evidence); },
      runtimeIntegrity: (t: number) => { expect(t === nowTs, 'runtimeIntegrity'); return replay(runtime); },
      strategyAdmission: (id: string) => { expect(id === p.strategyId, 'strategyAdmission'); return replay(admission); },
      qualification: (id: string) => { expect(id === p.strategyId, 'qualification'); return replay(qualification); },
      openPositions: (a: string) => { expect(a === account, 'openPositions'); return replay(open); },
      accountState: (a: string, t: number, stress: unknown) => { expect(a === account && t === nowTs && J(stress) === J(pol), 'accountState'); return replay(state); },
      entryHistory: (args: { account: string; instrumentId: string; idempotencyKey: string; nowTs: number; windowMs: number }) => {
        expect(args.account === account && args.instrumentId === p.instrumentId && args.idempotencyKey === p.idempotencyKey &&
          args.nowTs === nowTs && args.windowMs === (pol.entryFrequencyWindowMs ?? 0), 'entryHistory');
        return replay(history);
      },
    } satisfies Partial<RiskReads>);
  }
  return evaluateRiskWith(reads, p, nowTs);
}

export function readRiskPostgres(session: PostgresRehearsalSession, p: RiskProposal, nowTs: number, host: PostgresGateHost): Promise<RiskDecision> {
  return readRiskSnapshot(session, query => evaluateRiskPostgres(query, p, nowTs, host));
}
