/**
 * BrainOS G3 cutover rehearsal tools (docs/brainos/CUTOVER_RUNBOOK.md, Phase A steps 4–6), run through
 * `npm run backup -- …` on an isolated, offline machine:
 *
 *   integrity-postgres <mia_rehearsal_name>                      takeover integrity checks on the imported schema
 *   compare-postgres <staged-directory> <mia_rehearsal_name>     state summary of both stores, side by side
 *   rehearse-engine <mia_rehearsal_name>                         one offline engine tick on the schema
 *
 * Every command only accepts a `mia_rehearsal_*` schema (PostgresRehearsalSession refuses anything else). The first two
 * only read. The engine run writes run state (its lease, lane checkpoints, the integrity record, approval expiry and
 * session recovery) to that rehearsal schema, books nothing (the scan hands over no decisions) and releases its lease.
 * None of them activates a runtime or makes PostgreSQL the financial writer.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { PostgresEngine, type PostgresEngineTickReport } from '../exec/postgresEngine.js';
import { inProcessStopMonitorMarket } from '../exec/oms.js';
import { PAPER_STOP_TYPE, VENUE } from '../exec/paperOrders.js';
import { paperRecoveryQueries } from '../exec/recoveryContract.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { executableMarkFor } from '../portfolio/executableMarks.js';
import { LEDGER_BALANCE_PROJECTION } from '../portfolio/money.js';
import type { TakeoverIntegrity } from './integrity.js';
import { BRAINOS_LANES } from './laneCheckpointContract.js';
import type { LaneCadences } from './postgresLaneCheckpoint.js';
import { PostgresIntegrity } from './postgresIntegrity.js';
import { compareTableDigests } from './postgresMigration.js';
import { PostgresRehearsalSession } from './postgresRehearsalSession.js';
import { postgresStorageQuotaBytes } from './postgresStorage.js';

type Dialect = 'sqlite' | 'postgres';
type Read = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

/** The financial and evidence tables whose row counts must match exactly. */
export const COMPARED_TABLES = ['orders', 'fills', 'positions', 'ledger_entries', 'audit_log', 'ditas_events', 'decisions', 'brainos_sessions'] as const;

export interface StoreStateSummary {
  rows: Record<string, string>;
  ordersByStatus: Record<string, string>;
  openPositions: string;
  /** Positions in any account whose status is not CLOSED. */
  unclosedPositions: string;
  /** Protection incidents still active (OPEN or RECOVERED). */
  activeIncidents: string;
  /** Paper cash as exact ledger units (1e-8), with the rows missing or diverging from their units. */
  cashUnits: string;
  cashUnitsMissing: string;
  cashUnitsDiverged: string;
  unresolvedOrders: string;
  missingProtection: string;
  /** `session_id:state`, in session order. */
  sessions: string[];
  lastAuditHash: string | null;
  lastMemoryHash: string | null;
}

/** PostgreSQL may print an integer aggregate as `12.000`; both stores compare as plain integers. */
const exact = (value: unknown) => {
  const text = String(value ?? '0');
  return /^-?\d+\.0+$/.test(text) ? text.replace(/\.0+$/, '') : text;
};

/** The same summary from either store: one query set, dialect only in its placeholders, every number read as text. */
export async function summarizeStore(read: Read, dialect: Dialect): Promise<StoreStateSummary> {
  const p = (n: number) => (dialect === 'sqlite' ? '?' : `$${n}`);
  const one = async (sql: string, params: unknown[] = []) => (await read(sql, params))[0] ?? {};
  const rows: Record<string, string> = {};
  for (const table of COMPARED_TABLES) rows[table] = exact((await one(`SELECT CAST(COUNT(*) AS TEXT) n FROM ${table}`)).n);
  const ordersByStatus: Record<string, string> = {};
  for (const r of await read(`SELECT status, CAST(COUNT(*) AS TEXT) n FROM orders GROUP BY status ORDER BY status`))
    ordersByStatus[String(r.status)] = exact(r.n);
  const cash = await one(`SELECT CAST(s AS TEXT) s, CAST(missing AS TEXT) missing, CAST(diverged AS TEXT) diverged
    FROM (SELECT ${LEDGER_BALANCE_PROJECTION} FROM ledger_entries WHERE account=${p(1)}) t`, [PAPER_ACCOUNT]);
  const recovery = paperRecoveryQueries(dialect);
  const recoveryArgs = [PAPER_ACCOUNT, VENUE, PAPER_STOP_TYPE];
  const sessions = await read(`SELECT session_id, state FROM brainos_sessions ORDER BY session_id`);
  return {
    rows, ordersByStatus,
    openPositions: exact((await one(`SELECT CAST(COUNT(*) AS TEXT) n FROM positions WHERE account=${p(1)} AND status='OPEN'`, [PAPER_ACCOUNT])).n),
    unclosedPositions: exact((await one(`SELECT CAST(COUNT(*) AS TEXT) n FROM positions WHERE status<>'CLOSED'`)).n),
    activeIncidents: exact((await one(`SELECT CAST(COUNT(*) AS TEXT) n FROM protection_incidents WHERE status IN ('OPEN','RECOVERED')`)).n),
    cashUnits: exact(cash.s), cashUnitsMissing: exact(cash.missing), cashUnitsDiverged: exact(cash.diverged),
    unresolvedOrders: exact((await one(`SELECT CAST(count AS TEXT) n FROM (${recovery.unresolved}) q`, recoveryArgs)).n),
    missingProtection: exact((await one(`SELECT CAST(count AS TEXT) n FROM (${recovery.missingStops}) q`, recoveryArgs)).n),
    sessions: sessions.map(s => `${String(s.session_id)}:${String(s.state)}`),
    lastAuditHash: ((await one(`SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1`)).hash as string | undefined) ?? null,
    lastMemoryHash: ((await one(`SELECT hash FROM ditas_events ORDER BY seq DESC LIMIT 1`)).hash as string | undefined) ?? null,
  };
}

/** A read-only SQLite connection as a `Read`. */
export function sqliteRead(db: DatabaseSync): Read {
  return async (sql, params = []) => db.prepare(sql).all(...(params as (string | number)[])) as Record<string, unknown>[];
}

export interface StateDifference { field: string; sqlite: unknown; postgres: unknown }

/** Every field that differs; an empty list means both stores hold the same state. */
export function compareStates(sqlite: StoreStateSummary, postgres: StoreStateSummary): StateDifference[] {
  const flat = (s: StoreStateSummary) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) for (const [kk, vv] of Object.entries(v)) out[`${k}.${kk}`] = vv;
      else out[k] = Array.isArray(v) ? JSON.stringify(v) : v;
    }
    return out;
  };
  const a = flat(sqlite), b = flat(postgres);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
    .filter(field => a[field] !== b[field])
    .map(field => ({ field, sqlite: a[field] ?? null, postgres: b[field] ?? null }));
}

/** Why this state cannot be switched over (the runbook only switches a flat, settled paper book). */
export function cutoverBlockers(s: StoreStateSummary): string[] {
  const blockers: string[] = [];
  if (s.unclosedPositions !== '0') blockers.push(`${s.unclosedPositions} position(s) not CLOSED`);
  if ((s.ordersByStatus.PENDING_APPROVAL ?? '0') !== '0') blockers.push(`${s.ordersByStatus.PENDING_APPROVAL} pending approval(s)`);
  if ((s.ordersByStatus.ACTIVE ?? '0') !== '0') blockers.push(`${s.ordersByStatus.ACTIVE} active order(s)`);
  if (s.activeIncidents !== '0') blockers.push(`${s.activeIncidents} active protection incident(s)`);
  if (s.unresolvedOrders !== '0') blockers.push(`${s.unresolvedOrders} unreconciled order(s)`);
  if (s.missingProtection !== '0') blockers.push(`${s.missingProtection} position(s) without a protective stop`);
  if (s.cashUnitsMissing !== '0' || s.cashUnitsDiverged !== '0') blockers.push('ledger rows without exact units');
  for (const session of s.sessions) if (!session.endsWith(':CLOSED')) blockers.push(`session ${session} is not CLOSED`);
  return blockers;
}

export interface CompareReport {
  equal: boolean; differences: StateDifference[]; cutoverBlockers: string[]; sqlite: StoreStateSummary; postgres: StoreStateSummary;
  /** Canonical tables whose row count or typed content digest differs (every column of every row). */
  tablesDiffering: string[]; tablesCompared: number;
}

/**
 * Both stores in one PostgreSQL snapshot: the readable summary, and the importer's typed content digest of every
 * canonical table, so a changed field (a fill fee, a position quantity, two ledger rows that cancel out) cannot match.
 * Run it before `rehearse-engine`, which writes run state (leases, lane checkpoints, settings) to the schema.
 */
export async function compareStores(db: DatabaseSync, schemaVersion: number, session: PostgresRehearsalSession): Promise<CompareReport> {
  const sqlite = await summarizeStore(sqliteRead(db), 'sqlite');
  const { postgres, digests } = await session.readSnapshot(async query =>
    ({ postgres: await summarizeStore(query, 'postgres'), digests: await compareTableDigests(db, schemaVersion, query) }));
  const differences = compareStates(sqlite, postgres);
  const tablesDiffering = digests.filter(d => d.sqlite.rows !== d.postgres.rows || d.sqlite.dataSha256 !== d.postgres.dataSha256).map(d => d.table);
  return { equal: differences.length === 0 && tablesDiffering.length === 0, differences, tablesDiffering, tablesCompared: digests.length,
    cutoverBlockers: cutoverBlockers(postgres), sqlite, postgres };
}

export async function rehearsalIntegrity(session: PostgresRehearsalSession, at = Date.now()): Promise<TakeoverIntegrity> {
  return new PostgresIntegrity(session).check(at);
}

/** The incumbent intervals: protection and the hot lanes on the ticker cadence, the scan on its own. */
export function rehearsalCadences(tickerMs = config.tickerIntervalMs, scanMs = config.scanIntervalMs): LaneCadences {
  const cadences = Object.fromEntries(BRAINOS_LANES.map(lane => [lane, tickerMs])) as Record<(typeof BRAINOS_LANES)[number], number>;
  cadences.scan = scanMs;
  cadences.background = cadences.research = Math.max(scanMs, 5 * 60_000);
  return cadences;
}

export interface EngineRehearsalReport { ok: boolean; problems: string[]; tick: PostgresEngineTickReport; leaseReleased: boolean }

/** The financial state a rehearsal tick must leave untouched. */
const bookedState = (s: StoreStateSummary) => JSON.stringify([s.rows.orders, s.rows.fills, s.rows.positions, s.rows.ledger_entries, s.cashUnits]);

/** One offline engine tick that books nothing: takeover, protection, the empty scan, background; then release. */
export async function rehearseEngine(session: PostgresRehearsalSession, budgetMs = 60_000): Promise<EngineRehearsalReport> {
  const before = await session.readSnapshot(query => summarizeStore(query, 'postgres'));
  const engine = new PostgresEngine(session, {
    instanceId: `rehearsal-${randomUUID()}`, leaseTtlMs: 120_000, cadences: rehearsalCadences(),
    riskGate: { storageQuotaBytes: postgresStorageQuotaBytes() }, market: inProcessStopMonitorMarket(), markFor: executableMarkFor,
    scan: async () => { /* a rehearsal never hands over a decision */ }, offline: true,
  });
  let tick: PostgresEngineTickReport;
  let leaseReleased = false;
  try { tick = await engine.tick(budgetMs); }
  finally { leaseReleased = await engine.release(); }
  const problems: string[] = [];
  if (tick.role !== 'LEADER') problems.push(`engine did not lead: ${tick.reason ?? 'unknown'}`);
  else {
    if (tick.takeover?.ok !== true) problems.push(`takeover checks did not pass: ${tick.takeover ? tick.takeover.checks.filter(c => !c.ok).map(c => c.name).join(', ') : 'no takeover ran'}`);
    if (!tick.protectionCompleted) problems.push(`protection did not complete: ${tick.protection?.reason ?? 'see lanes'}`);
    if (!leaseReleased) problems.push('the engine lease was not released');
  }
  if (tick.monitorFailing) problems.push('the stop monitor is failing');
  for (const lane of tick.lanes) if (lane.status === 'FAILED') problems.push(`lane ${lane.lane} failed: ${lane.reason ?? ''}`);
  if (tick.entries.length) problems.push(`${tick.entries.length} entry decision(s) were processed`);
  const after = await session.readSnapshot(query => summarizeStore(query, 'postgres'));
  if (bookedState(before) !== bookedState(after)) problems.push('orders, fills, positions or the ledger changed during the rehearsal');
  return { ok: problems.length === 0, problems, tick, leaseReleased };
}
