// BrainOS G3 cutover rehearsal tools (ops/postgresRehearsalTools.ts): the runbook's Phase A steps 4–6 on a real
// backup → staged copy → PostgreSQL import, so each command is proven against the importer's own output.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument } from './helpers.js';
import { closeDb } from '../src/db/db.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { openVerifiedStagedSnapshot } from '../src/ops/migrationInventory.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { compareStores, compareStates, cutoverBlockers, rehearsalCadences, rehearsalIntegrity, rehearseEngine, summarizeStore } from '../src/ops/postgresRehearsalTools.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { BRAINOS_LANES } from '../src/ops/laneCheckpointContract.js';

const key = Buffer.alloc(32, 111);
const evidence = Buffer.alloc(32, 113);
const schema = 'mia_rehearsal_tools';

describe('cutover rehearsal tools', () => {
  let root: string, stage: string, pg: PGlite | undefined, query: PgQuery;
  const offlineEnv = process.env.MIA_OFFLINE;
  beforeEach(() => {
    process.env.MIA_OFFLINE = '1';
    freshDb(); market.reset();
    seedInstrument('ETHUSDT', { seed: 2 });
    setupOwner('rehearsal tools fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    root = mkdtempSync(join(tmpdir(), 'mia-rehearsal-tools-'));
  });
  afterEach(async () => {
    await pg?.close(); pg = undefined; closeDb(); market.reset();
    if (offlineEnv === undefined) delete process.env.MIA_OFFLINE; else process.env.MIA_OFFLINE = offlineEnv;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** backup → stage → import, as the runbook's Phase A steps 1–3 do. */
  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
  }
  const session = () => new PostgresRehearsalSession(query, schema);
  const inSchema = async (sql: string, params: unknown[] = []) => {
    await query(`SET search_path TO ${schema}`);
    try { return await query(sql, params); } finally { await query('RESET search_path'); }
  };

  it('compare: the staged copy and its import hold the same state, and a flat book has no cutover blockers', async () => {
    await importSnapshot();
    const snapshot = openVerifiedStagedSnapshot(stage);
    try {
      const report = await compareStores(snapshot.db, snapshot.marker.schema, session());
      expect(report.differences).toEqual([]);
      expect(report.tablesDiffering).toEqual([]);
      expect(report.tablesCompared).toBeGreaterThan(30);
      expect(report.equal).toBe(true);
      expect(report.cutoverBlockers).toEqual([]);
      // 10,000 paper dollars in exact ledger units, read as text from both stores.
      expect(report.postgres.cashUnits).toBe('1000000000000');
      expect(report.postgres.lastAuditHash).toMatch(/^[0-9a-f]{64}$/);
      expect(report.postgres.rows.ledger_entries).toBe(report.sqlite.rows.ledger_entries);
    } finally { snapshot.db.close(); }
  });

  it('compare: a changed ledger row or a missing audit row on PostgreSQL is reported field by field', async () => {
    await importSnapshot();
    await inSchema(`UPDATE ledger_entries SET amount_units = amount_units + 1 WHERE id = (SELECT MIN(id) FROM ledger_entries)`);
    await inSchema(`ALTER TABLE audit_log DISABLE TRIGGER USER`);
    await inSchema(`DELETE FROM audit_log WHERE id = (SELECT MAX(id) FROM audit_log)`);
    const snapshot = openVerifiedStagedSnapshot(stage);
    try {
      const report = await compareStores(snapshot.db, snapshot.marker.schema, session());
      expect(report.equal).toBe(false);
      expect(report.differences.map(d => d.field)).toEqual(expect.arrayContaining(['cashUnits', 'rows.audit_log', 'lastAuditHash']));
      expect(report.tablesDiffering).toEqual(expect.arrayContaining(['audit_log', 'ledger_entries']));
    } finally { snapshot.db.close(); }
  });

  it('compare: a changed field that no total or count shows is still caught by the content digest', async () => {
    await importSnapshot();
    // Same rows, same cash, same last hashes: only one ledger timestamp moved.
    await inSchema(`UPDATE ledger_entries SET ts = ts + 1 WHERE id = (SELECT MIN(id) FROM ledger_entries)`);
    const snapshot = openVerifiedStagedSnapshot(stage);
    try {
      const report = await compareStores(snapshot.db, snapshot.marker.schema, session());
      expect(report.differences).toEqual([]);
      expect(report.tablesDiffering).toEqual(['ledger_entries']);
      expect(report.equal).toBe(false);
    } finally { snapshot.db.close(); }
  });

  it('cutover blockers name every reason a book is not flat and settled', () => {
    const base = { rows: {}, ordersByStatus: { PENDING_APPROVAL: '2', ACTIVE: '1' }, openPositions: '1', unclosedPositions: '2', activeIncidents: '1', cashUnits: '0', cashUnitsMissing: '1',
      cashUnitsDiverged: '0', unresolvedOrders: '3', missingProtection: '1', sessions: ['s1:RUNNING', 's0:CLOSED'], lastAuditHash: null, lastMemoryHash: null };
    expect(cutoverBlockers(base)).toEqual(['2 position(s) not CLOSED', '2 pending approval(s)', '1 active order(s)', '1 active protection incident(s)', '3 unreconciled order(s)',
      '1 position(s) without a protective stop', 'ledger rows without exact units', 'session s1:RUNNING is not CLOSED']);
    expect(compareStates(base, { ...base, sessions: ['s1:CLOSED', 's0:CLOSED'] })).toEqual([
      { field: 'sessions', sqlite: '["s1:RUNNING","s0:CLOSED"]', postgres: '["s1:CLOSED","s0:CLOSED"]' }]);
  });

  it('compare uses one query set: the SQLite summary of the staged copy equals its PostgreSQL summary', async () => {
    await importSnapshot();
    const snapshot = openVerifiedStagedSnapshot(stage);
    try {
      const sqlite = await summarizeStore(async (sql, params = []) => snapshot.db.prepare(sql).all(...(params as string[])) as Record<string, unknown>[], 'sqlite');
      const postgres = await session().readSnapshot(q => summarizeStore(q, 'postgres'));
      expect(postgres).toEqual(sqlite);
    } finally { snapshot.db.close(); }
  });

  it('integrity: the takeover checks pass on a clean import and fail on a tampered audit chain', async () => {
    await importSnapshot();
    expect((await rehearsalIntegrity(session())).ok).toBe(true);
    await inSchema(`UPDATE audit_log SET detail='tampered' WHERE id=(SELECT MIN(id) FROM audit_log)`);
    const failed = await rehearsalIntegrity(session());
    expect(failed.ok).toBe(false);
    expect(failed.checks.filter(c => !c.ok).map(c => c.name)).toEqual(['audit chain']);
  });

  it('engine: one offline tick on a flat book leads, protects, books nothing and releases its lease', async () => {
    await importSnapshot();
    const orders = await inSchema(`SELECT count(*)::text n FROM orders`);
    const report = await rehearseEngine(session());
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.tick).toMatchObject({ role: 'LEADER', protectionCompleted: true, entries: [] });
    expect(report.tick.takeover?.ok).toBe(true);
    expect(report.leaseReleased).toBe(true);
    expect(await inSchema(`SELECT 1 FROM runtime_leases WHERE name='engine'`)).toHaveLength(0);
    expect(await inSchema(`SELECT count(*)::text n FROM orders`)).toEqual(orders);
  });

  it('engine: a tampered import is refused at takeover and reported, with no lease left behind', async () => {
    await importSnapshot();
    await inSchema(`UPDATE audit_log SET detail='tampered' WHERE id=(SELECT MIN(id) FROM audit_log)`);
    const report = await rehearseEngine(session());
    expect(report.ok).toBe(false);
    expect(report.problems.join('; ')).toMatch(/engine did not lead: TAKEOVER_REFUSED: audit chain/);
    expect(await inSchema(`SELECT 1 FROM runtime_leases WHERE name='engine'`)).toHaveLength(0);
  });

  it('only a mia_rehearsal_* schema is accepted', () => {
    expect(() => new PostgresRehearsalSession(async () => [], 'public')).toThrow(/isolated migration rehearsal/);
  });

  it('rehearsal cadences cover every lane with the incumbent intervals', () => {
    const cadences = rehearsalCadences(15_000, 60_000);
    expect(Object.keys(cadences).sort()).toEqual([...BRAINOS_LANES].sort());
    expect(cadences).toMatchObject({ protection: 15_000, ticker: 15_000, scan: 60_000, background: 300_000 });
  });
});
