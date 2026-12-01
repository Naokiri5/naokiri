import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { freshDb } from './helpers.js';
import { closeDb, getDb } from '../src/db/db.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, POSTGRES_REHEARSAL_MIGRATION_LOCK, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { PostgresLeases } from '../src/ops/postgresLease.js';
import { PostgresDurableSessions } from '../src/ops/postgresDurableSession.js';
import { PostgresLaneCheckpoints } from '../src/ops/postgresLaneCheckpoint.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { PostgresPaperReconciliation } from '../src/portfolio/postgresReconciliation.js';
import { PostgresPaperAllocation } from '../src/portfolio/postgresAllocation.js';
import { verifyAuditChain } from '../src/core/audit.js';
import { parseDecimal, formatDecimal } from '../src/portfolio/money.js';

/** Two actual PostgreSQL sessions, not two adapters over a single embedded connection.
 * Intentionally accept ONLY the ephemeral loopback CI fixture, never a remote/production DSN.
 */
const configured = process.env.MIA_TEST_POSTGRES_URL;
if (process.env.MIA_REQUIRE_POSTGRES_TESTS === '1' && !configured)
  throw new Error('Dedicated PostgreSQL 16 verification requires MIA_TEST_POSTGRES_URL');
function testUrl() {
  const url = new URL(configured ?? '');
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
      url.username !== 'mia_ci' || url.pathname !== '/mia_rehearsal_ci' ||
      url.search || url.hash || !url.port)
    throw new Error('PostgreSQL distributed tests require the isolated loopback CI database');
  return url.toString();
}

describe.skipIf(!configured)('distributed PostgreSQL rehearsal (two independent connections)', () => {
  const schema = 'mia_rehearsal_ci_' + randomUUID().replace(/-/g, '').slice(0, 20);
  let root: string | undefined;
  let first: pg.Client | undefined;
  let second: pg.Client | undefined;
  let a: PgQuery, b: PgQuery;
  beforeAll(async () => {
    const url = testUrl();
    first = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
    second = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
    await first.connect(); await second.connect();
    a = async (sql, params = []) => (await first!.query(sql, params)).rows;
    b = async (sql, params = []) => (await second!.query(sql, params)).rows;
    const version = Number((await a('SHOW server_version_num'))[0].server_version_num);
    expect(version).toBeGreaterThanOrEqual(160000);
    expect(version).toBeLessThan(170000);
    expect((await a('SELECT pg_backend_pid() AS pid'))[0].pid).not.toBe((await b('SELECT pg_backend_pid() AS pid'))[0].pid);
    freshDb(false);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 123.45, 'synthetic-ci');
    const sqlite = getDb();
    sqlite.prepare("INSERT INTO chat(id,ts,role,content) VALUES(9007199254740993,1,'user','synthetic')").run();
    sqlite.prepare("INSERT INTO kb_documents(id,sha256,filename,format,size_bytes,status,uploaded_at) VALUES('doc','digest','fixture','pdf',4,'READY',1)").run();
    sqlite.prepare("INSERT INTO kb_document_files(document_id,bytes) VALUES('doc',?)").run(Buffer.from([0,1,128,255]));
    const key = Buffer.alloc(32, 33), evidence = Buffer.alloc(32, 34);
    root = mkdtempSync(join(tmpdir(), 'mia-distributed-test-'));
    const backup = createBackup({ dir: root, key, nowTs: 1_800_000_000_000 });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    const receipt = await importPostgresSnapshot(stage, schema, a);
    expect(receipt).toMatchObject({ destinationVerified: true, persisted: true, runtimeActivated: false });
    expect((await a(`SELECT id::text FROM "${schema}".chat`))[0].id).toBe('9007199254740993');
    expect((await a(`SELECT bytes FROM "${schema}".kb_document_files`))[0].bytes).toEqual(Buffer.from([0,1,128,255]));
    expect((await a(`SELECT amount_units::text FROM "${schema}".ledger_entries`))[0].amount_units).toBe('12345000000');
    const exact = '12345678901234567890.123456789012345678';
    expect((await a('SELECT $1::numeric(38,18)::text AS amount', [formatDecimal(parseDecimal(exact))]))[0].amount).toBe(exact);
  }, 60_000);
  afterAll(async () => {
    try {
      if (a) await a(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await Promise.allSettled([first?.end(), second?.end()]);
      closeDb();
      if (root) rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('fences competing migration rehearsals before DDL and releases the transaction lock on rollback', async () => {
    const target = 'mia_rehearsal_lock_' + randomUUID().replace(/-/g, '').slice(0, 20);
    await a('BEGIN');
    try {
      expect(await a('SELECT pg_try_advisory_xact_lock($1::bigint) AS locked', [POSTGRES_REHEARSAL_MIGRATION_LOCK])).toEqual([{ locked: true }]);
      await expect(importPostgresSnapshot(join(root!, 'stage'), target, b)).rejects.toThrow(/rehearsal advisory lock/);
      expect(await b('SELECT to_regnamespace($1)::text AS name', [target])).toEqual([{ name: null }]);
    } finally { await a('ROLLBACK'); }
    const report = await importPostgresSnapshot(join(root!, 'stage'), target, b, { dryRun: true });
    expect(report).toMatchObject({ persisted: false, destinationVerified: true, runtimeActivated: false });
    expect(report.canonicalMigrationChecksums).toHaveLength(report.sourceSchema);
    expect(await b('SELECT to_regnamespace($1)::text AS name', [target])).toEqual([{ name: null }]);
  }, 60_000);

  it('serializes competing PAPER allocations across two independent connections', async () => {
    const ownerA = new PostgresPaperAllocation(new PostgresRehearsalSession(a, schema));
    const ownerB = new PostgresPaperAllocation(new PostgresRehearsalSession(b, schema));
    const one = { direction: 'WITHDRAW' as const, amount: 80, requestId: 'a0000000-0000-4000-8000-000000000010' };
    const two = { ...one, requestId: 'a0000000-0000-4000-8000-000000000011' };
    const results = await Promise.allSettled([ownerA.change(one), ownerB.change(two)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find(r => r.status === 'rejected');
    expect(String(failed?.reason)).toContain('available paper cash');
    const winner = results[0].status === 'fulfilled' ? one : two;
    expect(await ownerB.change(winner)).toMatchObject({ replayed: true });
    expect(await a(`SELECT SUM(amount_units)::text AS balance FROM "${schema}".ledger_entries`)).toEqual([{ balance: '4345000000' }]);
    expect(verifyAuditChain(await a(`SELECT * FROM "${schema}".audit_log ORDER BY id`)).ok).toBe(true);
    expect(await new PostgresPaperReconciliation(new PostgresRehearsalSession(a, schema)).check())
      .toMatchObject({ ok:true, ledger:{ cash:43.45, unitsMissing:0, unitsDivergence:0 }, fillEvidenceMismatches:0 });
    // Prove the independent read-only repeatable snapshot across actual connections.
    const reader = new PostgresRehearsalSession(a, schema);
    await reader.readSnapshot(async query => {
      const balance = () => query('SELECT SUM(amount_units)::text AS balance FROM ledger_entries');
      expect(await balance()).toEqual([{ balance: '4345000000' }]);
      await ownerB.change({ direction:'DEPOSIT', amount:1, requestId:'a0000000-0000-4000-8000-000000000012' });
      expect(await balance()).toEqual([{ balance: '4345000000' }]);
    });
    expect(await new PostgresPaperReconciliation(reader).check()).toMatchObject({ ok:true, ledger:{ cash:44.45 } });

  });
  it('serializes independent lease contenders and duplicate dispatch claims, then fences takeover', async () => {
    const sa = new PostgresRehearsalSession(a, schema), sb = new PostgresRehearsalSession(b, schema);
    const leasesA = new PostgresLeases(sa), leasesB = new PostgresLeases(sb);
    const laneA = new PostgresLaneCheckpoints(sa), laneB = new PostgresLaneCheckpoints(sb);
    const [fa, fb] = await Promise.all([
      leasesA.acquireOrRenew('engine', 'invocation-a', 60_000),
      leasesB.acquireOrRenew('engine', 'invocation-b', 60_000),
    ]);
    expect([fa, fb].filter(Boolean)).toHaveLength(1);
    const owner = (fa ?? fb)!;
    const active = fa ? leasesA : leasesB;
    const standby = fa ? leasesB : leasesA;
    const renewed = (await active.renew(owner, 60_000))!;
    expect(renewed).toMatchObject({ epoch: owner.epoch, acquired_at: owner.acquired_at });
    const [one, two] = await Promise.all([laneA.scheduleDue('scan', owner, 60_000), laneB.scheduleDue('scan', owner, 60_000)]);
    expect(one).toEqual(two); expect(one?.attempt).toBe(1);
    const claims = (await Promise.all([
      laneA.claim('scan', owner, 1), laneB.claim('scan', owner, 1),
    ])).filter(x => x !== null);
    expect(claims).toHaveLength(1);
    expect(await laneA.pending(owner)).toEqual([]);
    expect(await active.release(owner)).toBe(true);
    const successor = (await standby.acquireOrRenew('engine', 'new-invocation', 60_000))!;
    expect(successor.epoch).toBe(owner.epoch + 1);
    await expect(laneB.finish(claims[0], 'COMPLETED')).rejects.toThrow(/lease lost/i);
    expect(await active.release(owner)).toBe(false);
    expect(await active.renew(owner, 60_000)).toBeNull();
    const fresh = (await laneA.schedule('scan', successor))!;
    expect(fresh.attempt).toBe(2);
    const next = (await laneB.claim('scan', successor, fresh.attempt))!;
    expect(await laneB.finish(next, 'COMPLETED')).toBe(true);
    expect(await laneA.scheduleDue('scan', successor, 60_000)).toBeNull();
    expect(await laneA.claim('scan', successor, 2)).toBeNull();
    expect(await a(`SELECT attempt::text,interrupted_attempts::text,state FROM "${schema}".brainos_lane_checkpoints`)).toEqual([
      { attempt: '2', interrupted_attempts: '1', state: 'COMPLETED' },
    ]);
    expect(await standby.release(successor)).toBe(true);
  });

  it('serializes takeover and recovery across independent connections; never restores entry authority', async () => {
    const sa = new PostgresRehearsalSession(a, schema), sb = new PostgresRehearsalSession(b, schema);
    const leasesA = new PostgresLeases(sa), leasesB = new PostgresLeases(sb);
    const sessionA = new PostgresDurableSessions(sa), sessionB = new PostgresDurableSessions(sb);
    const former = (await leasesA.acquireOrRenew('engine', 'former-session-owner', 60_000))!;
    await a(`INSERT INTO "${schema}".brainos_sessions(session_id,version,state,environment,mind,lease_holder,
      lease_acquired_at,lease_epoch,fence_epoch,suspend_reason,started_at,updated_at) VALUES
      ('brainos-autopilot',1,'RUNNING','PAPER','SPOT_PAPER',$1,$2,$3,1,'NONE',$2,$2)`,
      [former.holder, former.acquired_at, former.epoch]);
    expect(await leasesA.release(former)).toBe(true);
    const successor = (await leasesB.acquireOrRenew('engine', 'successor-session-owner', 60_000))!;
    await expect(sessionA.recoverAfterTakeover(former)).rejects.toThrow(/lease lost/i);
    const [left, right] = await Promise.all([
      sessionA.recoverAfterTakeover(successor), sessionB.recoverAfterTakeover(successor),
    ]);
    expect(left).toEqual(right);
    expect(left).toMatchObject({state:'ENTRY_SUSPENDED_RISK_HALT', version:3, lease_holder:null,
      lease_epoch:null, suspend_reason:'RECONCILIATION_MISMATCH'});
    expect(await a(`SELECT kind,version::text FROM "${schema}".brainos_session_events ORDER BY version`)).toEqual([
      {kind:'BOOT_RECOVERY_STARTED',version:'2'}, {kind:'BOOT_RECOVERY_LOCKED',version:'3'},
    ]);
    await leasesB.release(successor);
  });
  it('denies unresolved orders in the same consistent rehearsal reconciliation without modifying them', async () => {
    const reconciliation = new PostgresPaperReconciliation(new PostgresRehearsalSession(a, schema));
    expect(await reconciliation.check()).toMatchObject({ ok:true, unresolvedOrders:0, missingProtection:0 });
    const id = 'fixture-unresolved';
    await b(`INSERT INTO "${schema}".orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at)
      VALUES($1,$1,$2,'binance-paper','fixture','BUY','MARKET',1,'SUBMITTED','ENTRY',1,1)`, [id, PAPER_ACCOUNT]);
    try {
      expect(await reconciliation.check()).toMatchObject({ ok:false, ledger:{ok:true}, fillEvidenceMismatches:0, unresolvedOrders:1 });
      expect(await b(`SELECT status FROM "${schema}".orders WHERE id=$1`, [id])).toEqual([{status:'SUBMITTED'}]);
    } finally { await b(`DELETE FROM "${schema}".orders WHERE id=$1`, [id]); }
    expect(await reconciliation.check()).toMatchObject({ ok:true, unresolvedOrders:0, auditIntact:true });
    const tail = (await b(`SELECT id, hash FROM "${schema}".audit_log ORDER BY id DESC LIMIT 1`))[0];
    await b(`UPDATE "${schema}".audit_log SET hash='corrupt-fixture' WHERE id=$1`, [tail.id]);
    try { expect(await reconciliation.check()).toMatchObject({ok:false, auditIntact:false, ledger:{ok:true}}); }
    finally { await b(`UPDATE "${schema}".audit_log SET hash=$1 WHERE id=$2`, [tail.hash, tail.id]); }
    expect(await reconciliation.check()).toMatchObject({ok:true, auditIntact:true});
  });

  it('serializes eight competing exact cash withdrawals on eight real PostgreSQL connections', async () => {
    const clients = Array.from({length:8}, () => new pg.Client({ connectionString:testUrl(), connectionTimeoutMillis:5000, statement_timeout:20000 }));
    try {
      await Promise.all(clients.map(c => c.connect()));
      const pids = await Promise.all(clients.map(async c => (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid));
      expect(new Set(pids).size).toBe(8);
      const balance = async () => BigInt(String((await a(`SELECT SUM(amount_units)::text AS cash FROM "${schema}".ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].cash));
      const before = await balance();
      const amountUnits = (before / 3n / 1_000_000n) * 1_000_000n;
      expect(amountUnits).toBeGreaterThan(0n);
      expect(before / amountUnits).toBe(3n);
      const outcomes = await Promise.allSettled(clients.map(client => {
        const query: PgQuery = async (sql, params = []) => (await client.query(sql, params)).rows;
        return new PostgresPaperAllocation(new PostgresRehearsalSession(query, schema)).change({
          direction:'WITHDRAW', amount:Number(amountUnits)/100_000_000, requestId:randomUUID(),
        });
      }));
      expect(outcomes.filter(r=>r.status==='fulfilled')).toHaveLength(3);
      const denials=outcomes.filter(r=>r.status==='rejected');
      expect(denials).toHaveLength(5);
      for (const denial of denials) expect(String(denial.reason)).toContain('available paper cash');
      expect(await balance()).toBe(before-3n*amountUnits);
      expect(verifyAuditChain(await a(`SELECT * FROM "${schema}".audit_log ORDER BY id`)).ok).toBe(true);
      expect(await new PostgresPaperReconciliation(new PostgresRehearsalSession(a, schema)).check()).toMatchObject({ok:true});
    } finally { await Promise.allSettled(clients.map(c=>c.end())); }
  }, 60_000);

  it('reconciles lost commit acknowledgement exactly once through an independent connection', async () => {
    const independent = new PostgresPaperAllocation(new PostgresRehearsalSession(b, schema));
    await independent.change({direction:'DEPOSIT',amount:10,requestId:randomUUID()});
    const request = {direction:'WITHDRAW' as const,amount:1,requestId:randomUUID()};
    const lostAck: PgQuery = async (sql, params) => {
      const rows = await a(sql, params);
      if (sql === 'COMMIT') throw new Error('injected acknowledgement loss after actual COMMIT');
      return rows;
    };
    const uncertain = new PostgresPaperAllocation(new PostgresRehearsalSession(lostAck, schema));
    await expect(uncertain.change(request)).rejects.toThrow(/outcome unconfirmed/);
    await expect(uncertain.change(request)).rejects.toThrow(/discard this connection/);
    const receipt = await independent.change(request);
    expect(receipt.replayed).toBe(true);
    expect(await b(`SELECT amount_units::text FROM "${schema}".ledger_entries WHERE id=$1`, [receipt.ledgerId]))
      .toEqual([{amount_units:'-100000000'}]);
    expect(await b(`SELECT COUNT(*)::text AS n FROM "${schema}".audit_log WHERE action='bot.allocation' AND detail::jsonb->>'requestId'=$1`, [request.requestId]))
      .toEqual([{n:'1'}]);
    expect(verifyAuditChain(await b(`SELECT * FROM "${schema}".audit_log ORDER BY id`)).ok).toBe(true);
    expect(await new PostgresPaperReconciliation(new PostgresRehearsalSession(b, schema)).check()).toMatchObject({ok:true});
  });

});
