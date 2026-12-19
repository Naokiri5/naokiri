/**
 * BrainOS G3: the engine's takeover integrity (ops/integrity.ts takeoverIntegrity) on the PostgreSQL rehearsal store,
 * and the stored result the entry authority requires for the current lease generation. Not wired to the runtime:
 * SQLite stays the only authoritative writer.
 *
 * Same checks, names and verdicts, read from one repeatable-read snapshot, except SQLite's PRAGMA quick_check: the
 * PostgreSQL server owns page integrity, so 'quick_check' here confirms a PostgreSQL 16+ server answers. The audit
 * and decision-memory chains are verified with the incumbent verifiers over rows whose integers are read exactly.
 */
import { verifyAuditChain } from '../core/audit.js';
import { SCHEMA_VERSION } from '../db/migrations.js';
import { verifyMemory } from '../ditas/memory.js';
import { positionProtectionFrom } from '../exec/oms.js';
import { PAPER_STOP_TYPE, VENUE } from '../exec/paperOrders.js';
import { paperRecoveryQueries } from '../exec/recoveryContract.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { postgresReconciliationFacts } from '../portfolio/postgresReconciliation.js';
import { reconciliationQueries } from '../portfolio/reconciliationContract.js';
import { postgresOpenPositions } from '../risk/postgresGate.js';
import { fillEvidenceCheck, protectiveStopsCheck, type IntegrityCheck, type TakeoverIntegrity } from './integrity.js';
import type { LeaseFence } from './leaseContract.js';
import { lockPostgresFence } from './postgresLease.js';
import type { PgQuery } from './postgresMigration.js';
import { postgresClock, postgresInteger, type PostgresRehearsalSession } from './postgresRehearsalSession.js';
import { integrityDueFor, integrityRecordFrom, isRuntimeIntegrityRecord, RUNTIME_INTEGRITY_KEY, type RuntimeIntegrityRecord } from './runtimeIntegrity.js';

const protectionSql = reconciliationQueries('postgres', 'protection');
const sql = reconciliationQueries('postgres');
const recovery = paperRecoveryQueries('postgres');

/** takeoverIntegrity on the caller's query (a read-only snapshot). Every check runs; a failing read fails its check. */
export async function postgresTakeoverIntegrityOn(query: PgQuery, at: number): Promise<TakeoverIntegrity> {
  const checks: IntegrityCheck[] = [];
  const add = async (name: string, fn: () => Promise<[boolean, string, true?]>) => {
    try {
      const [ok, detail, entriesOnly] = await fn();
      checks.push({ name, ok, detail, ...(entriesOnly ? { entriesOnly } : {}) });
    } catch (error) {
      checks.push({ name, ok: false, detail: `check failed: ${String(error instanceof Error ? error.message : error).slice(0, 200)}` });
    }
  };
  // A failed statement aborts the snapshot, so every later check fails too: nothing passes on a broken read.
  await add('quick_check', async () => {
    const version = Number((await query('SHOW server_version_num'))[0]?.server_version_num);
    return [Number.isInteger(version) && version >= 160000, `PostgreSQL ${version}`];
  });
  await add('schema', async () => {
    const v = postgresInteger((await query('SELECT COALESCE(MAX(version),0)::text AS v FROM schema_migrations'))[0]?.v);
    return [v === SCHEMA_VERSION, `v${v} (code v${SCHEMA_VERSION})`];
  });
  await add('audit chain', async () => {
    const rows = (await query('SELECT id::text AS id, ts::text AS ts, actor, action, detail, prev_hash, hash FROM audit_log ORDER BY id'))
      .map(r => ({ ...r, id: postgresInteger(r.id), ts: postgresInteger(r.ts) }));
    const a = verifyAuditChain(rows);
    return [a.ok, a.ok ? `${a.entries} entries` : `broken at entry ${a.brokenAt}`];
  });
  await add('decision memory chain', async () => {
    const events = (await query('SELECT * FROM ditas_events ORDER BY seq')).map(r => ({ ...r, seq: postgresInteger(String(r.seq)), created_at: postgresInteger(String(r.created_at)) }));
    const snapshots = (await query('SELECT * FROM ditas_snapshots')).map(r => ({ ...r, created_at: postgresInteger(String(r.created_at)) }));
    const d = verifyMemory(events, snapshots);
    return [d.ok, d.ok ? `${d.entries} events` : `broken at ${d.brokenAt}`];
  });
  const recon = await postgresReconciliationFacts(query).catch((error: unknown) => error as Error);
  await add('ledger reconcile', async () => {
    if (recon instanceof Error) throw recon;
    return [recon.ledger.ok, recon.ledger.detail];
  });
  await add('paper fill evidence', async () => {
    if (recon instanceof Error) throw recon;
    const protectionScope = postgresInteger((await query(`SELECT n::text FROM (${protectionSql.fillEvidence}) t`, [PAPER_ACCOUNT, PAPER_ACCOUNT]))[0].n) +
      postgresInteger((await query(`SELECT n::text FROM (${sql.positionEvidence}) t`, [PAPER_ACCOUNT, PAPER_ACCOUNT]))[0].n) +
      postgresInteger((await query(`SELECT n::text FROM (${sql.orphanFill}) t`))[0].n);
    return fillEvidenceCheck(recon.fillEvidenceMismatches, () => protectionScope);
  });
  await add('protective stops', async () => {
    const positions = await postgresOpenPositions(query, PAPER_ACCOUNT);
    const stops = new Map<string, { exists: boolean; canonical: boolean }>();
    for (const p of positions) {
      const exists = (await query(`SELECT 1 FROM orders WHERE position_id=$1 AND purpose='PROTECTIVE_STOP' AND status='ACTIVE' LIMIT 1`, [p.id])).length > 0;
      const canonical = (await query(recovery.activeStop, [PAPER_ACCOUNT, p.id, VENUE, PAPER_STOP_TYPE])).length > 0;
      stops.set(p.id, { exists, canonical });
    }
    return protectiveStopsCheck(positionProtectionFrom(positions, id => stops.get(id)!, at).positions);
  });
  return { ok: checks.every(c => c.ok), checks };
}

export class PostgresIntegrity {
  constructor(private readonly session: PostgresRehearsalSession) {}

  /** The takeover checks on one consistent snapshot of this store. */
  async check(at: number): Promise<TakeoverIntegrity> {
    return this.session.readSnapshot(query => postgresTakeoverIntegrityOn(query, at));
  }

  /** runtimeIntegrityDue on this store, judged by the database clock. A malformed record counts as missing. */
  async due(fence: LeaseFence): Promise<boolean> {
    return this.session.readSnapshot(async query => {
      const now = await postgresClock(query);
      const row = (await query(`SELECT value FROM settings WHERE key=$1`, [RUNTIME_INTEGRITY_KEY]))[0] as { value?: unknown } | undefined;
      let record: RuntimeIntegrityRecord | null = null;
      try {
        const parsed: unknown = typeof row?.value === 'string' ? JSON.parse(row.value) : null;
        record = isRuntimeIntegrityRecord(parsed) ? parsed : null;
      } catch { record = null; }
      return integrityDueFor(record, now, fence);
    });
  }

  /** storeIntegrityResult on this store: the same record, written under the fence and timed by the database clock. */
  async store(result: TakeoverIntegrity, source: RuntimeIntegrityRecord['source'], fence: LeaseFence): Promise<RuntimeIntegrityRecord> {
    return this.session.transaction(async query => {
      await lockPostgresFence(query, fence);
      const now = await postgresClock(query);
      const record = integrityRecordFrom(result, source, now, fence);
      await query(`INSERT INTO settings(key,value,updated_at) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        [RUNTIME_INTEGRITY_KEY, JSON.stringify(record), now]);
      await lockPostgresFence(query, fence);
      return record;
    });
  }
}
