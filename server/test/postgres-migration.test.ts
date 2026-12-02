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
import { BRAINOS_LANES } from '../src/ops/laneCheckpointContract.js';
import { PostgresLaneCheckpoints, type LaneCadences } from '../src/ops/postgresLaneCheckpoint.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { PostgresDurableSessions } from '../src/ops/postgresDurableSession.js';
import { PostgresLeases } from '../src/ops/postgresLease.js';
import { PostgresPaperReconciliation } from '../src/portfolio/postgresReconciliation.js';
import { PostgresPaperAllocation } from '../src/portfolio/postgresAllocation.js';
import { PostgresProtectionIncidents } from '../src/exec/postgresIncidents.js';
import { acknowledgeIncident, markRecovered, openPositionIncidentForAccount, reportUnprotected } from '../src/exec/incidents.js';
import { audit, verifyAuditChain } from '../src/core/audit.js';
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
    expect(await checkpoints.scheduleDue('scan', fence, 60_000)).toEqual(delivery);
    expect(await new PostgresLaneCheckpoints(session).pending(fence)).toEqual([delivery]);
    await query(`UPDATE ${schema}.brainos_lane_dispatches SET queued_at=$1 WHERE lane='scan'`, [delivery.queuedAt + 300_000]);
    await expect(checkpoints.pending(fence)).rejects.toThrow(/clock regression/);
    await expect(checkpoints.scheduleDue('scan', fence, 60_000)).rejects.toThrow(/clock regression/);
    await expect(checkpoints.claim('scan', fence, delivery.attempt)).rejects.toThrow(/clock regression/);
    await query(`UPDATE ${schema}.brainos_lane_dispatches SET queued_at=$1 WHERE lane='scan'`, [delivery.queuedAt]);
    const claim = (await checkpoints.claim('scan', fence, delivery.attempt))!;
    expect(claim.attempt).toBe(1);
    expect(await checkpoints.claim('scan', fence, 1)).toBeNull();
    expect(await checkpoints.schedule('scan', fence)).toBeNull();
    expect(await checkpoints.finish(claim, 'COMPLETED')).toBe(true);
    expect(await checkpoints.finish(claim, 'COMPLETED')).toBe(false);
    expect(await checkpoints.scheduleDue('scan', fence, 60_000)).toBeNull();
    await expect(checkpoints.scheduleDue('scan', fence, 0)).rejects.toThrow(/cadence/);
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
    const recoveredDelivery = (await checkpoints.scheduleDue('scan', successor, 60_000))!;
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

  it('drains expired paper authority and recovers the same durable session without hiding fills', async () => {
    await importPostgresSnapshot(stage, schema, query);
    const session = new PostgresRehearsalSession(query, schema);
    const leases = new PostgresLeases(session);
    const sessions = new PostgresDurableSessions(session);
    const fence = (await leases.acquireOrRenew('engine', 'paper-owner', 60_000))!;
    const start = fence.acquired_at - 7_200_000;
    const seed = (expires: number) => query(`INSERT INTO ${schema}.brainos_sessions(session_id,version,state,environment,mind,
      lease_holder,lease_acquired_at,lease_epoch,fence_epoch,suspend_reason,started_at,updated_at,
      market_scope,capital_ceiling,risk_policy_version,authorized_by,authorized_at,expires_at,strategy_config_version)
      VALUES('brainos-autopilot',1,'RUNNING','PAPER','SPOT_PAPER',$1,$2,$3,1,'NONE',$4,$4,'BINANCE_SPOT',
        1000,1,'synthetic-owner',$4,$5,'fixture@1')`, [fence.holder, fence.acquired_at, fence.epoch, start, expires]);
    expect(await sessions.drainExpiredMandate(fence)).toBeNull();
    await seed(fence.acquired_at + 60_000);
    await query(`UPDATE ${schema}.brainos_sessions SET environment='LIVE'`);
    await expect(sessions.drainExpiredMandate(fence)).rejects.toThrow('LIVE_EXECUTION_NOT_CERTIFIED');
    await expect(sessions.recoverAfterTakeover(fence)).rejects.toThrow('LIVE_EXECUTION_NOT_CERTIFIED');
    await query(`UPDATE ${schema}.brainos_sessions SET environment='PAPER',state='INVALID'`);
    await expect(sessions.drainExpiredMandate(fence)).rejects.toThrow('SESSION_CHECKPOINT_INVALID');
    await query(`UPDATE ${schema}.brainos_sessions SET state='RUNNING'`);
    expect(await sessions.drainExpiredMandate(fence)).toMatchObject({ state: 'RUNNING', version: 1 });
    expect(await sessions.recoverAfterTakeover(fence)).toMatchObject({ state: 'RUNNING', version: 1 });
    await query(`UPDATE ${schema}.brainos_sessions SET expires_at=$1`, [fence.acquired_at]);
    for (const [id, venue, side, purpose, filled, position] of [
      ['clean','binance-paper','BUY','ENTRY',0,null],
      ['filled','binance-paper','BUY','ENTRY',0.5,null],
      ['recorded-fill','binance-paper','BUY','ENTRY',0,null],
      ['linked','binance-paper','BUY','ENTRY',0,'p'],
      ['other-venue','other-venue','BUY','ENTRY',0,null],
      ['exit','binance-paper','SELL','EXIT',0,null],
    ]) {
      await query(`INSERT INTO ${schema}.orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,
        filled_qty,position_id,created_at,updated_at) VALUES($1,$1,'paper-bot',$2,'fixture',$3,'MARKET',1,'PENDING_APPROVAL',$4,$5,$6,1,1)`,
        [id, venue, side, purpose, filled, position]);
    }
    await query(`INSERT INTO ${schema}.fills(id,order_id,qty,price,fee,liquidity,ts)
      VALUES('fill','recorded-fill',0.5,1,0,'taker',1)`);
    // Force the event insert to fail. Session AND approvals must roll back, with no partial durable transition.
    await query(`INSERT INTO ${schema}.brainos_session_events(session_id,version,from_state,to_state,kind,fence_epoch,ts)
      VALUES('brainos-autopilot',2,'RUNNING','RUNNING','fixture-conflict',1,1)`);
    await expect(sessions.drainExpiredMandate(fence)).rejects.toThrow();
    expect(await query(`SELECT state,version::text FROM ${schema}.brainos_sessions`)).toEqual([{ state: 'RUNNING', version: '1' }]);
    expect(await query(`SELECT status FROM ${schema}.orders WHERE id='clean'`)).toEqual([{status:'PENDING_APPROVAL'}]);
    await query(`DELETE FROM ${schema}.brainos_session_events WHERE kind='fixture-conflict'`);
    const drained = await sessions.drainExpiredMandate(fence);
    expect(drained).toMatchObject({ state:'CLOSING_DRAINING_ENTRIES', version:2, suspend_reason:'MANDATE_EXPIRED', capital_ceiling:1000 });
    expect(await sessions.drainExpiredMandate(fence)).toEqual(drained);
    expect(await query(`SELECT id FROM ${schema}.orders WHERE status='CANCELLED' ORDER BY id`)).toEqual([{id:'clean'}]);
    expect(await query(`SELECT COUNT(*)::text AS n FROM ${schema}.fills`)).toEqual([{n:'1'}]);
    const events = await query(`SELECT kind,mandate_json FROM ${schema}.brainos_session_events ORDER BY version`);
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('MANDATE_EXPIRED');
    expect(JSON.parse(String(events[0].mandate_json))).toEqual(drained);
    await leases.release(fence);
    const successor = (await leases.acquireOrRenew('engine', 'paper-successor', 60_000))!;
    await expect(sessions.drainExpiredMandate(fence)).rejects.toThrow(/lease lost/i);
    await expect(sessions.recoverAfterTakeover(fence)).rejects.toThrow(/lease lost/i);
    expect(await sessions.recoverAfterTakeover(successor)).toMatchObject({
      state:'CLOSING_DRAINING_ENTRIES', version:3, lease_epoch:successor.epoch, lease_holder:successor.holder,
    });
    expect(await query(`SELECT kind FROM ${schema}.brainos_session_events ORDER BY version`)).toEqual([{kind:'MANDATE_EXPIRED'},{kind:'DRAIN_RECOVERY_FENCED'}]);
  }, 60_000);

  it('dispatches all due lanes in protective priority and diagnoses abandoned work without replaying it', async () => {
    await importPostgresSnapshot(stage, schema, query);
    const session = new PostgresRehearsalSession(query, schema);
    const leases = new PostgresLeases(session);
    const lanes = new PostgresLaneCheckpoints(session);
    const fence = (await leases.acquireOrRenew('engine', 'scheduler', 60_000))!;
    const cadences: LaneCadences = { protection: 15000, positionBooks: 15000, ticker: 15000, scan: 30000, background: 60000, research: 120000 };
    const initial = await lanes.transportHealth(fence, cadences);
    expect(initial.lanes.every(l => l.due && !l.recentlyCompleted && l.generation === 'MISSING')).toBe(true);
    const schedule = async () => [
      ...await lanes.scheduleDueGroup('protection', fence, cadences),
      ...await lanes.scheduleDueGroup('positionBooks', fence, cadences),
      ...await lanes.scheduleDueGroup('entry', fence, cadences),
      ...await lanes.scheduleDueGroup('background', fence, cadences),
    ];
    const protection = await lanes.scheduleDueGroup('protection', fence, cadences);
    expect(protection).toHaveLength(1);
    await expect(lanes.scheduleDueGroup('background', fence, {...cadences, research: 0})).rejects.toThrow(/cadence/);
    expect(await lanes.pending(fence)).toEqual(protection);
    const due = await schedule();
    expect(due.map(l => l.lane)).toEqual(BRAINOS_LANES);
    expect(await schedule()).toEqual(due);
    expect(await lanes.pending(fence)).toEqual(due);
    const claim = (await lanes.claim('protection', fence, 1))!;
    expect(await lanes.finish(claim, 'COMPLETED')).toBe(true);
    const result = await lanes.transportHealth(fence, cadences);
    expect(result.lanes[0]).toMatchObject({ lane:'protection', generation:'CURRENT', state:'COMPLETED',
      due:false, pending:null, recentlyCompleted:true, overdueRunning:false });
    expect(result.lanes[1]).toMatchObject({ lane:'positionBooks', due:true, recentlyCompleted:false });
    const books = (await lanes.claim('positionBooks', fence, 1))!;
    expect(await lanes.finish(books, 'FAILED')).toBe(true);
    expect((await lanes.transportHealth(fence, cadences)).lanes[1]).toMatchObject({ state:'FAILED', recentlyCompleted:false });
    // Use historical synthetic checkpoint times with a consistent predecessor lease time, not wall-clock sleeps.
    const scan = (await lanes.claim('scan', fence, 1))!;
    const past = fence.acquired_at - 100_000;
    await query(`UPDATE ${schema}.runtime_leases SET acquired_at=$1 WHERE name='engine'`, [past]);
    await query(`UPDATE ${schema}.brainos_lane_checkpoints SET lease_acquired_at=$1,started_at=$1 WHERE lane='scan'`, [past]);
    const historical = { ...fence, acquired_at: past };
    const health = await lanes.transportHealth(historical, cadences);
    expect(health.lanes.find(l => l.lane==='scan')).toMatchObject({ state:'RUNNING', overdueRunning:true, recentlyCompleted:false, due:false });
    expect(health.lanes[0]).toMatchObject({ generation:'STALE', recentlyCompleted:false, due:true });
    expect(await lanes.scheduleDue('scan', historical, cadences.scan)).toBeNull();
    await expect(lanes.finish(scan, 'COMPLETED')).rejects.toThrow(/lease lost/i);
    await expect(lanes.scheduleDueGroup('background', historical, {...cadences, research: 0})).rejects.toThrow(/cadence/);
  }, 60_000);

  it('ports atomic exact PAPER allocation, rollback, lost acknowledgement and replay to PostgreSQL', async () => {
    await importPostgresSnapshot(stage, schema, query);
    // The import fixture intentionally contained an out-of-range historical integer for transport coverage.
    await query(`UPDATE ${schema}.ledger_entries SET amount_units=12345000000`);
    const request = { direction: 'WITHDRAW' as const, amount: 100, requestId: 'a0000000-0000-4000-8000-000000000003' };
    const fail: PgQuery = async (sql, params) => {
      if (sql.startsWith('INSERT INTO audit_log')) throw new Error('injected audit fault');
      return query(sql, params);
    };
    await expect(new PostgresPaperAllocation(new PostgresRehearsalSession(fail, schema)).change(request)).rejects.toThrow('injected audit fault');
    expect(await query(`SELECT SUM(amount_units)::text AS sum FROM ${schema}.ledger_entries`)).toEqual([{ sum: '12345000000' }]);
    const lostAck: PgQuery = async (sql, params) => {
      const rows = await query(sql, params);
      if (sql === 'COMMIT') throw new Error('injected connection loss after commit');
      return rows;
    };
    const uncertain = new PostgresPaperAllocation(new PostgresRehearsalSession(lostAck, schema));
    await expect(uncertain.change(request)).rejects.toThrow(/outcome unconfirmed/);
    await expect(uncertain.change(request)).rejects.toThrow(/discard/);
    const clean = new PostgresPaperAllocation(new PostgresRehearsalSession(query, schema));
    expect(await clean.change(request)).toMatchObject({ replayed: true });
    await expect(clean.change({ ...request, amount: 99 })).rejects.toThrow(/conflict/);
    await expect(clean.change({ ...request, amount: 24, requestId: 'a0000000-0000-4000-8000-000000000004' })).rejects.toThrow(/available paper cash/);
    expect(await query(`SELECT SUM(amount_units)::text AS sum FROM ${schema}.ledger_entries`)).toEqual([{ sum: '2345000000' }]);
    const rows = await query(`SELECT * FROM ${schema}.audit_log ORDER BY id`);
    expect(verifyAuditChain(rows)).toMatchObject({ ok: true, entries: 2 });
    expect(await query(`SELECT COUNT(*)::text AS n FROM ${schema}.ledger_entries WHERE kind='WITHDRAW'`)).toEqual([{ n: '1' }]);
    const reconciliation = new PostgresPaperReconciliation(new PostgresRehearsalSession(query, schema));
    expect(await reconciliation.check()).toMatchObject({ ok:true, ledger:{cash:23.45}, fillEvidenceMismatches:0 });
    // Corrupt the isolated fixture with a consistent negative cash balance.
    await query(`INSERT INTO ${schema}.ledger_entries(id,account,ts,kind,amount,amount_units) VALUES('fixture-overdraw','paper-bot',1,'WITHDRAW',-24,-2400000000)`);
    expect(await reconciliation.check()).toMatchObject({ok:false, ledger:{cash:-0.55, unitsMissing:0, unitsDivergence:0}});
    await expect(new PostgresRehearsalSession(query,schema).readSnapshot(q => q('DELETE FROM ledger_entries'))).rejects.toThrow(/read-only/i);

  }, 60_000);

  it('ports the protection-incident latch to PostgreSQL with the same transitions as SQLite', async () => {
    await importPostgresSnapshot(stage, schema, query);
    const session = new PostgresRehearsalSession(query, schema);
    const fence = (await new PostgresLeases(session).acquireOrRenew('engine', 'paper-owner', 60_000))!;
    const incidents = new PostgresProtectionIncidents(session);
    const position = (id: string, status: string) => [id, PAPER_ACCOUNT, 'FIX/USDT', 'spot', 'LONG', 'fixture', 1, 1, 0.9, 0.9, '[]', status, 1, 0.1];
    const insert = 'INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,planned_risk)';
    for (const [id, status] of [['p-open', 'OPEN'], ['p-closed', 'CLOSED']]) {
      await query(`${insert.replace('positions', schema + '.positions')} VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, position(id, status));
      getDb().prepare(`${insert} VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...position(id, status));
    }
    const p = { id: 'p-open', instrument: 'FIX/USDT' };

    // Same transition sequence on both stores: open, refresh, recover, re-open, recover, acknowledge.
    const opened = await incidents.report(fence, p, 'stale book');
    expect(opened).toMatchObject({ alert: true });
    expect(await incidents.report(fence, p, 'still stale')).toEqual({ id: opened.id, alert: false, at: expect.any(Number) });
    expect((await incidents.openPositionIncidentForAccount(PAPER_ACCOUNT))?.id).toBe(opened.id);
    await expect(incidents.acknowledge('owner', opened.id, 'note')).rejects.toThrow(/still OPEN/);
    expect(await incidents.markRecovered(fence, p.id)).toBe(true);
    expect(await incidents.markRecovered(fence, p.id)).toBe(false);
    expect(await incidents.openPositionIncidentForAccount(PAPER_ACCOUNT)).toBeNull();
    expect(await incidents.report(fence, p, 'book thin again')).toMatchObject({ id: opened.id, alert: true });
    expect(await incidents.markRecovered(fence, p.id)).toBe(true);
    await expect(incidents.acknowledge('agent', opened.id, 'note')).rejects.toMatchObject({ statusCode: 403 });
    await expect(incidents.acknowledge('owner', 'missing', 'note')).rejects.toMatchObject({ statusCode: 404 });
    await expect(incidents.acknowledge('owner', opened.id, '  ')).rejects.toMatchObject({ statusCode: 400 });

    const sqliteId = reportUnprotected(p, 'stale book', 1_000);
    reportUnprotected(p, 'still stale', 2_000);
    expect(openPositionIncidentForAccount(PAPER_ACCOUNT)?.id).toBe(sqliteId);
    markRecovered(p.id, 3_000);
    reportUnprotected(p, 'book thin again', 4_000);
    markRecovered(p.id, 5_000);
    const shape = (i: Record<string, unknown>) => ({ position_id: i.position_id, instrument: i.instrument, status: i.status,
      reason: i.reason, occurrences: Number(i.occurrences), acknowledged_by: i.acknowledged_by, ack_note: i.ack_note });
    const sqliteAck = acknowledgeIncident('owner', sqliteId, 'operator restored the book feed', 6_000);

    // An audit failure rolls back the acknowledgement; the incident stays RECOVERED.
    const failing: PgQuery = async (sql, params) => { if (sql.startsWith('INSERT INTO audit_log')) throw new Error('injected audit fault'); return query(sql, params); };
    await expect(new PostgresProtectionIncidents(new PostgresRehearsalSession(failing, schema))
      .acknowledge('owner', opened.id, 'operator restored the book feed')).rejects.toThrow('injected audit fault');
    expect(await query(`SELECT status FROM ${schema}.protection_incidents WHERE id=$1`, [opened.id])).toEqual([{ status: 'RECOVERED' }]);

    const pgAck = await incidents.acknowledge('owner', opened.id, 'operator restored the book feed');
    expect(shape(pgAck as unknown as Record<string, unknown>)).toEqual(shape(sqliteAck as unknown as Record<string, unknown>));
    expect(shape(pgAck as unknown as Record<string, unknown>)).toMatchObject({ status: 'ACKNOWLEDGED', occurrences: 3 });
    expect(await incidents.acknowledge('owner', opened.id, 'again')).toEqual(pgAck);
    const auditRows = await query(`SELECT * FROM ${schema}.audit_log ORDER BY id`);
    expect(verifyAuditChain(auditRows)).toMatchObject({ ok: true, entries: 2 });
    expect(JSON.parse(String(auditRows[1].detail))).toEqual({ id: opened.id, positionId: p.id, note: 'operator restored the book feed' });

    // A closed position cannot stay unprotected; an incident on it never blocks account entries.
    const closed = await incidents.report(fence, { id: 'p-closed', instrument: 'FIX/USDT' }, 'no book');
    expect(await incidents.openPositionIncidentForAccount(PAPER_ACCOUNT)).toBeNull();
    expect(await incidents.sweepClosedPositions(fence)).toBe(1);
    expect(await query(`SELECT status FROM ${schema}.protection_incidents WHERE id=$1`, [closed.id])).toEqual([{ status: 'RECOVERED' }]);

    // Writes require the current engine generation; a stale or foreign fence changes nothing.
    await expect(incidents.report({ ...fence, epoch: fence.epoch + 1 }, p, 'stale fence')).rejects.toThrow('Engine lease lost');
    await expect(incidents.report({ ...fence, name: 'research' }, p, 'wrong lane')).rejects.toThrow('Engine lease required');
    expect(await query(`SELECT COUNT(*)::text AS n FROM ${schema}.protection_incidents WHERE status<>'ACKNOWLEDGED' AND position_id='p-open'`)).toEqual([{ n: '0' }]);

    // A lost COMMIT acknowledgement poisons the session; a fresh session sees one incident, not a duplicate.
    const lostAck: PgQuery = async (sql, params) => { const rows = await query(sql, params); if (sql === 'COMMIT') throw new Error('lost ack'); return rows; };
    const uncertain = new PostgresProtectionIncidents(new PostgresRehearsalSession(lostAck, schema));
    await expect(uncertain.report(fence, p, 'stale again')).rejects.toThrow(/outcome unconfirmed/);
    await expect(uncertain.report(fence, p, 'stale again')).rejects.toThrow(/discard/);
    const again = await new PostgresProtectionIncidents(new PostgresRehearsalSession(query, schema)).report(fence, p, 'stale again');
    expect(again.alert).toBe(false);
    expect(await query(`SELECT COUNT(*)::text AS n FROM ${schema}.protection_incidents WHERE status IN ('OPEN','RECOVERED') AND position_id='p-open'`)).toEqual([{ n: '1' }]);
  }, 60_000);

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
