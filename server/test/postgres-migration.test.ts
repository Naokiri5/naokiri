import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb } from './helpers.js';
import { closeDb, getDb } from '../src/db/db.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { writeMigrationInventory } from '../src/ops/migrationInventory.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresLaneCheckpoints } from '../src/ops/postgresLaneCheckpoint.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { PostgresLeases } from '../src/ops/postgresLease.js';
import { audit } from '../src/core/audit.js';
import { parseDecimal, formatDecimal } from '../src/portfolio/money.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';

const key = Buffer.alloc(32, 27);
const evidence = Buffer.alloc(32, 29);
const schema = 'mia_rehearsal_integration';
describe('verified SQLite to PostgreSQL migration', () => {
  let root: string, stage: string;
  let pg: PGlite;
  let query: PgQuery;
  beforeEach(async () => {
    freshDb(false);
    const sql = getDb();
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 123.45, 'synthetic-migration');
    // Exercise exact int64 transport independently of JavaScript number precision.
    sql.prepare('UPDATE ledger_entries SET amount_units=? WHERE account=?').run(9007199254740993n, PAPER_ACCOUNT);
    audit('test','synthetic-migration');
    sql.prepare("INSERT INTO chat(id,ts,role,content) VALUES(7,1,'user','synthetic'),(20,2,'user','deleted')").run();
    sql.prepare('DELETE FROM chat WHERE id=20').run();
    sql.prepare("INSERT INTO kb_documents(id,sha256,filename,format,size_bytes,status,uploaded_at) VALUES('doc','digest','fixture','pdf',4,'READY',1)").run();
    sql.prepare("INSERT INTO kb_document_files(document_id,bytes) VALUES('doc',?)").run(Buffer.from([0,1,128,255]));
    root = mkdtempSync(join(tmpdir(),'mia-pg-migration-'));
    const backup = createBackup({dir:root,key,nowTs:1_800_000_000_000});
    stage = join(root,'stage');
    stageBackupRestore(join(root,backup.file),stage,key,evidence);
    pg = new PGlite();
    query = async(sql,params=[]) => (await pg.query<Record<string,unknown>>(sql,params)).rows;
    await query('SELECT 1');
  });
  afterEach(async () => {
    await pg?.close();
    closeDb();
    if (root) rmSync(root,{recursive:true,force:true});
  });

  it('imports and reconciles canonical tables, preserves int64, bytes, constraints and identity high-water marks', async () => {
    const exact = '12345678901234567890.123456789012345678';
    const roundtrip = (await query('SELECT $1::numeric(38,18)::text AS value', [formatDecimal(parseDecimal(exact))]))[0].value;
    expect(roundtrip).toBe(exact);
    const previous = writeMigrationInventory(stage);
    const report = await importPostgresSnapshot(stage,schema,query);
    expect(report).toMatchObject({productionReady:false,destinationVerified:true,runtimeActivated:false});
    const sourceTables = previous.tables.filter(t => t.kind === 'data');
    expect(report.verifiedTables.length).toBe(sourceTables.length);
    for (const table of sourceTables) expect(report.verifiedTables.find(t=>t.name===table.name)).toEqual({name:table.name,rows:table.rows,dataSha256:table.dataSha256});
    expect(report.derivedIndexesToRebuild).toContain('kb_chunks_fts');
    expect(await query(`SELECT amount_units::text AS amount FROM ${schema}.ledger_entries`)).toEqual([{amount:'9007199254740993'}]);
    const blob = (await query(`SELECT bytes FROM ${schema}.kb_document_files`))[0].bytes;
    expect(Buffer.from(blob as Uint8Array)).toEqual(Buffer.from([0,1,128,255]));
    const next = await query(`INSERT INTO ${schema}.chat(ts,role,content) VALUES(3,'user','new') RETURNING id::text AS id`);
    expect(next).toEqual([{id:'21'}]);
    await expect(query(`INSERT INTO ${schema}.kb_document_files VALUES('unknown',decode('00','hex'))`)).rejects.toThrow();
    await query(`INSERT INTO ${schema}.ditas_snapshots VALUES('test',1,'X','{}','hash')`);
    await expect(query(`UPDATE ${schema}.ditas_snapshots SET payload='changed' WHERE id='test'`)).rejects.toThrow(/immutable/);
    const session = new PostgresRehearsalSession(query, schema);
    const leases = new PostgresLeases(session);
    const fence = (await leases.acquireOrRenew('engine', 'rehearsal-owner', 60_000))!;
    const checkpoints = new PostgresLaneCheckpoints(session);
    expect(await checkpoints.claim('scan', fence, 1)).toBeNull(); // cannot claim an unscheduled job
    const delivery = (await checkpoints.schedule('scan', fence))!;
    expect(delivery.attempt).toBe(1);
    expect(await checkpoints.schedule('scan', fence)).toEqual(delivery);
    expect(await new PostgresLaneCheckpoints(session).pending(fence)).toEqual([delivery]);
    const claim = (await checkpoints.claim('scan', fence, delivery.attempt))!;
    expect(claim.attempt).toBe(1);
    expect(await checkpoints.claim('scan', fence, 1)).toBeNull();
    expect(await checkpoints.schedule('scan', fence)).toBeNull();
    expect(await checkpoints.finish(claim, 'COMPLETED')).toBe(true);
    expect(await checkpoints.finish(claim, 'COMPLETED')).toBe(false);
    expect(await checkpoints.pending(fence)).toEqual([]);
    expect(await checkpoints.claim('scan', fence, 1)).toBeNull();
    const second = (await checkpoints.schedule('scan', fence))!;
    const interrupted = (await checkpoints.claim('scan', fence, second.attempt))!;
    const pending = (await checkpoints.schedule('ticker', fence))!;
    expect(await leases.acquireOrRenew('engine', 'standby', 60_000)).toBeNull();
    expect(await leases.release(fence)).toBe(true);
    const successor = (await leases.acquireOrRenew('engine', 'successor', 60_000))!;
    expect(successor.epoch).toBe(fence.epoch + 1);
    expect(await leases.release(fence)).toBe(false);
    expect(await checkpoints.pending(successor)).toEqual([]);
    const recoveredDelivery = (await checkpoints.schedule('scan', successor))!;
    expect(recoveredDelivery.attempt).toBe(3);
    const replacement = (await checkpoints.schedule('ticker', successor))!;
    expect(replacement.attempt).toBe(pending.attempt);
    expect(replacement.fence.epoch).toBe(successor.epoch);
    await expect(checkpoints.claim('ticker', fence, pending.attempt)).rejects.toThrow(/lease lost/i);
    const recovered = (await checkpoints.claim('scan', successor, recoveredDelivery.attempt))!;
    expect(await query(`SELECT interrupted_attempts::text AS count FROM ${schema}.brainos_lane_checkpoints WHERE lane='scan'`)).toEqual([{count:'1'}]);
    await expect(checkpoints.finish(interrupted, 'COMPLETED')).rejects.toThrow(/lease lost/i);
    expect(await checkpoints.finish(recovered, 'COMPLETED')).toBe(true);
    const receipt = (await query(`SELECT receipt FROM ${schema}.mia_migration_receipt`))[0].receipt;
    expect(receipt).toMatchObject({productionReady:false,destinationVerified:true});
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM chat').get()).toEqual({n:1});
    await expect(importPostgresSnapshot(stage,schema,query)).rejects.toThrow(/target transaction/);
    expect(await query(`SELECT amount_units::text AS amount FROM ${schema}.ledger_entries`)).toEqual([{amount:'9007199254740993'}]);
  }, 60000);

  it('poisons a session after an ambiguous commit and refuses aliased concurrent transactions', async () => {
    await importPostgresSnapshot(stage, schema, query);
    let committed = false;
    const uncertain: PgQuery = async (sql, params) => {
      const rows = await query(sql, params);
      if (sql === 'COMMIT' && !committed) {
        committed = true;
        throw new Error('synthetic lost acknowledgement');
      }
      return rows;
    };
    const session = new PostgresRehearsalSession(uncertain, schema);
    await expect(new PostgresLeases(session).acquireOrRenew('engine', 'lost-ack', 60_000)).rejects.toThrow(/outcome unconfirmed/);
    await expect(new PostgresLeases(new PostgresRehearsalSession(uncertain, schema)).acquireOrRenew('engine', 'other', 60_000)).rejects.toThrow(/discard/);
    expect(await query(`SELECT holder FROM ${schema}.runtime_leases WHERE name='engine'`)).toEqual([{ holder: 'lost-ack' }]);
    let unlock!: () => void, entered!: () => void;
    const wait = new Promise<void>(resolve => { unlock = resolve; });
    const inside = new Promise<void>(resolve => { entered = resolve; });
    const clean = new PostgresRehearsalSession(query, schema);
    const held = clean.transaction(async () => { entered(); await wait; });
    await inside;
    try {
      await expect(new PostgresRehearsalSession(query, schema).transaction(async () => {})).rejects.toThrow(/separate dedicated/);
    } finally { unlock(); await held; }
    expect(() => new PostgresRehearsalSession(query, 'public')).toThrow(/isolated/);
  }, 60_000);

  it('rolls back the whole isolated destination on a reconciliation mismatch', async () => {
    const tamper: PgQuery = async (sql,params) => {
      if (/^SELECT .+ FROM "ledger_entries".+ORDER BY/.test(sql)) {
        await query('UPDATE ledger_entries SET amount_units=amount_units+1');
      }
      return query(sql,params);
    };
    await expect(importPostgresSnapshot(stage,schema,tamper)).rejects.toThrow(/reconcile ledger_entries/);
    expect(await query('SELECT schema_name FROM information_schema.schemata WHERE schema_name=$1',[schema])).toEqual([]);
  },60000);

  it('rejects changed source before creating a schema',async () => {
    const file=join(stage,'mia.db');
    const bytes=readFileSync(file);bytes[bytes.length-1]^=1;writeFileSync(file,bytes);
    await expect(importPostgresSnapshot(stage,schema,query)).rejects.toThrow(/checksum/);
    expect(await query('SELECT schema_name FROM information_schema.schemata WHERE schema_name=$1',[schema])).toEqual([]);
    expect(existsSync(join(stage,'inventory.json'))).toBe(false);
  });
});
