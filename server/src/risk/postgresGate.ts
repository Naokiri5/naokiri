/**
 * PostgreSQL rehearsal of the canonical risk gate (BrainOS G2). The rules are not re-implemented: this module reads one
 * PostgreSQL snapshot up front and hands the incumbent gate (evaluateRiskWith) a RiskReads that replays each result, or
 * the error its read raised, at the place the gate asks for it. Reason codes, their order, sizing and the evaluated
 * fields are therefore those of the SQLite gate on the same data. Market data stays in memory and is read by the gate
 * itself. Storage capacity is a property of the host, so the caller supplies it.
 *
 * `evaluateRiskPostgres` runs on the caller's query, so a locked entry unit can evaluate inside its own transaction;
 * `readRiskPostgres` wraps it in one bounded read-only snapshot. The caller's transaction must be a snapshot or hold the
 * ledger lock (see requireConsistentReads), and a rejected promise (BEGIN, SET LOCAL or COMMIT failing) must be treated
 * as a denial. `evaluateRiskPostgresLocked` runs it inside a locked write unit without disturbing that unit. Not wired into the runtime: SQLite stays the only
 * authoritative store until the single-writer switch (G3).
 */
import { J, P } from '../db/db.js';
import { postgresEvidenceIntegrity } from '../ditas/postgresEvidenceIntegrity.js';
import { postgresStrategyQualification } from '../lab/postgresQualification.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresInteger, type PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { postgresRuntimeIntegrity } from '../ops/postgresRuntimeIntegrity.js';
import { postgresStorageStatus } from '../ops/postgresStorage.js';
import type { StorageStatus } from '../ops/storage.js';
import { executableMarkFor } from '../portfolio/executableMarks.js';
import { PAPER_ACCOUNT, type PositionRow } from '../portfolio/ledger.js';
import { postgresAccountState } from '../portfolio/postgresAccountState.js';
import { evaluateRiskWith, type RiskDecision, type RiskProposal, type RiskReads } from './gate.js';
import { RiskPolicy } from './policy.js';
import { postgresAccountProtection } from './postgresAccountProtection.js';
import { postgresEntryHistory } from './postgresEntryThrottle.js';
import { readRiskSnapshot, RISK_READ_TIMEOUT_MS } from './postgresRiskRead.js';
import { postgresStrategyAdmission } from './postgresStrategyAdmission.js';

/**
 * Where the gate's storage capacity comes from. `storageQuotaBytes` measures the PostgreSQL database itself against the
 * plan quota inside the same snapshot (ops/postgresStorage.ts; null or a failed read is UNKNOWN and denies new entries).
 * `storage` supplies a status the caller measured, as the incumbent storageStatus reports it (rehearsal and tests).
 */
export type PostgresGateHost =
  | { storage: (nowTs: number) => StorageStatus }
  | { storageQuotaBytes: number | null };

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
export async function postgresOpenPositions(query: PgQuery, account: string): Promise<PositionRow[]> {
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
 * see the same positions. Either the transaction is a snapshot (REPEATABLE READ or SERIALIZABLE), or it holds the ledger
 * lock that every PostgreSQL position writer takes before writing positions (exec/postgresUnit lockFinancialTables), so
 * no position can change while the gate reads. Otherwise refuse: the error is replayed as the policy read, so the gate
 * denies before any sizing.
 */
async function requireConsistentReads(query: PgQuery): Promise<void> {
  const [row] = await query(`SELECT current_setting('transaction_isolation') AS level,
    EXISTS (SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='relation' AND relation='ledger_entries'::regclass
      AND mode IN ('ShareRowExclusiveLock','ExclusiveLock','AccessExclusiveLock') AND granted) AS ledger_locked`);
  const level = String(row?.level ?? '');
  if (level === 'repeatable read' || level === 'serializable' || row?.ledger_locked === true) return;
  throw new Error(`RISK_READ_NOT_SNAPSHOT: isolation is ${level || 'unknown'} without the ledger lock`);
}

/** Reads every gate input for this proposal from one snapshot, then evaluates the incumbent gate over them. */
export async function evaluateRiskPostgres(query: PgQuery, p: RiskProposal, nowTs: number, host: PostgresGateHost): Promise<RiskDecision> {
  const account = PAPER_ACCOUNT;
  const policy = await settle(async () => { await requireConsistentReads(query); return postgresStoredPolicy(query); });
  const reads: RiskReads = {
    policy: () => replay(policy),
    protection: unread('protection'), storage: 'storage' in host ? host.storage : unread('storage'), evidenceIntegrity: unread('evidenceIntegrity'),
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
    // Measured last: a failed size read could abort the transaction, and the reads above must not depend on it.
    const storage = 'storageQuotaBytes' in host ? await postgresStorageStatus(query, host.storageQuotaBytes, nowTs) : null;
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
    if (storage) reads.storage = (t: number) => { expect(t === nowTs, 'storage'); return storage; };
  }
  return evaluateRiskWith(reads, p, nowTs);
}

/**
 * The gate inside a caller's locked write unit (the entry booking). Its reads run under a savepoint with the risk-read
 * statement timeout; the savepoint is always rolled back afterwards, which undoes the timeout and clears any read error
 * that aborted it, while keeping every lock the unit took before. The gate only reads, so nothing else is undone.
 */
export async function evaluateRiskPostgresLocked(query: PgQuery, p: RiskProposal, nowTs: number, host: PostgresGateHost): Promise<RiskDecision> {
  await query('SAVEPOINT mia_risk_gate');
  try {
    await query(`SET LOCAL statement_timeout = ${RISK_READ_TIMEOUT_MS}`);
    return await evaluateRiskPostgres(query, p, nowTs, host);
  } finally {
    await query('ROLLBACK TO SAVEPOINT mia_risk_gate');
    await query('RELEASE SAVEPOINT mia_risk_gate');
  }
}

export function readRiskPostgres(session: PostgresRehearsalSession, p: RiskProposal, nowTs: number, host: PostgresGateHost): Promise<RiskDecision> {
  return readRiskSnapshot(session, query => evaluateRiskPostgres(query, p, nowTs, host));
}
