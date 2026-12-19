/**
 * BrainOS G3: what the scanner reads from the store, read on PostgreSQL by the incumbent rules (market/scanner.ts):
 *
 *   - a candidate's context inputs: the risk policy, the account state it sizes the intended notional from, and the
 *     strategy's out-of-sample backtest stats (lab/lab.ts strategyStats), read in one consistent snapshot;
 *   - the count of open positions correlated with an instrument, at the policy threshold, after QCI;
 *   - the scan ledger's settlement cursor (the latest committed paper close) and a candle's stored automated decision
 *     history (market/scanLedger.ts), so a key waiting for capacity is restored from this store.
 *
 * Each reader applies the same shared rule as SQLite to rows it reads itself. Not wired to the runtime: no server path
 * constructs it, and ops/financialWriter.ts still refuses PostgreSQL.
 */
import { PAPER_FILL_TOPIC } from '../exec/fillEvents.js';
import { postgresStrategyStats } from '../lab/postgresQualification.js';
import { capacityDenialsFrom, type CapacityDenialReader, type StoredCapacityDenial } from '../market/scanLedger.js';
import { correlatedOpenCount, type ScanStoreInputs } from '../market/scanner.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresInteger, type PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { executableMarkFor } from '../portfolio/executableMarks.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { postgresAccountState } from '../portfolio/postgresAccountState.js';
import { postgresCurrentPolicy } from '../risk/postgresPolicy.js';
import { DEFAULT_POLICY } from '../risk/policy.js';
import type { Candidate } from '../workers/types.js';

const policyOn = async (query: PgQuery) => (await postgresCurrentPolicy(query))?.policy ?? DEFAULT_POLICY;

/** sqliteScanInputs on PostgreSQL: the context inputs for `cand`, in one REPEATABLE READ snapshot. */
export function postgresScanInputs(session: PostgresRehearsalSession, cand: Candidate, nowTs = Date.now()): Promise<ScanStoreInputs> {
  return session.readSnapshot(async query => ({
    policy: await policyOn(query),
    // As the scanner reads it: the paper account, unstressed, marked on the live book.
    // Each book is judged at the moment it is read (after the awaited ledger reads), never against an earlier clock.
    account: await postgresAccountState(query, { account: PAPER_ACCOUNT, nowTs, markFor: (instrument, qty) => executableMarkFor(instrument, qty, Date.now()) }),
    strategyStats: await postgresStrategyStats(query, cand.strategyId),
  }));
}

/** The scanner's correlatedOpen on PostgreSQL: this store's open paper positions at its policy threshold. */
export async function postgresCorrelatedOpen(query: PgQuery, instrumentId: string): Promise<number> {
  const positions = (await query(`SELECT instrument FROM positions WHERE account=$1 AND status='OPEN' ORDER BY opened_at, id`, [PAPER_ACCOUNT]))
    .map(p => ({ instrument: String(p.instrument) }));
  return correlatedOpenCount(positions, instrumentId, (await policyOn(query)).correlationThreshold);
}

/**
 * paperSettlementCursor on PostgreSQL: the id of the latest audit row recording a closing paper SELL. Detail that is
 * not valid JSON never counts, as json_valid guards it on SQLite. Precondition shared with the decision-history reader:
 * rows are written by JSON.stringify, so no object repeats a key (the json type and SQLite pick different duplicates).
 */
export async function postgresSettlementCursor(query: PgQuery): Promise<number> {
  const row = (await query(`SELECT id::text AS id FROM audit_log WHERE action=$1 AND
    CASE WHEN detail IS JSON THEN (detail::json->'payload'->>'side')='SELL'
      AND json_typeof(detail::json->'payload'->'closed')='boolean' AND (detail::json->'payload'->>'closed')='true' ELSE false END
    ORDER BY id DESC LIMIT 1`, [PAPER_FILL_TOPIC]))[0];
  return row ? postgresInteger(row.id) : 0;
}

/**
 * A candle's stored automated decision history on PostgreSQL (market/scanLedger.ts storedCapacityDenials). On-demand
 * (MANUAL) analysis never counts; an unreadable report counts as automated, as on SQLite.
 */
export async function postgresCapacityDenials(query: PgQuery, instrumentId: string, strategyId: string, sinceTs: number): Promise<StoredCapacityDenial[] | null> {
  const automated = `CASE WHEN report IS JSON THEN (report::json->>'source') IS DISTINCT FROM 'MANUAL' ELSE true END`;
  const terminal = (await query(`SELECT 1 FROM decisions WHERE instrument=$1 AND strategy=$2 AND created_at>=$3 AND ${automated}
    AND (risk_decision IS NULL OR risk_decision<>'DENY') LIMIT 1`, [instrumentId, strategyId, sinceTs])).length > 0;
  if (terminal) return null;
  const rows = await query(`SELECT report, created_at::text AS created_at FROM decisions WHERE instrument=$1 AND strategy=$2 AND created_at>=$3
    AND ${automated} AND risk_decision='DENY' ORDER BY created_at, id`, [instrumentId, strategyId, sinceTs]);
  // A stamp that is not an integer consumes the key in ScanLedger.restore, as a non-integer SQLite stamp does.
  return capacityDenialsFrom(false, rows.map(r => ({ report: String(r.report), created_at: r.created_at == null ? Number.NaN : Number(r.created_at) })));
}

/** The history for one key, read up front, as the synchronous reader ScanLedger.restore takes. */
export async function postgresDenialReader(query: PgQuery, instrumentId: string, strategyId: string, sinceTs: number): Promise<CapacityDenialReader> {
  const answer = await postgresCapacityDenials(query, instrumentId, strategyId, sinceTs);
  return (i, s, since) => {
    if (i !== instrumentId || s !== strategyId || since !== sinceTs) throw new Error('SCAN_LEDGER_READ_MISMATCH');
    return answer;
  };
}
