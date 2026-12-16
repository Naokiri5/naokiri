// F6.02: the PostgreSQL rehearsal exit commits its protection-incident latch in the same transaction, and ends in the
// same incident and settlement state as the incumbent SQLite OMS (exit, then a separate incident transaction).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument } from './helpers.js';
import { get } from '../src/db/db.js';
import { closeDb } from '../src/db/db.js';
import { updateControl } from '../src/core/mode.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { markRecovered } from '../src/exec/incidents.js';
import { executeExit, submitEntry } from '../src/exec/oms.js';
import { NO_EXECUTABLE_EXIT_REASON, PostgresProtectedExit } from '../src/exec/postgresProtectedExit.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';

const key = Buffer.alloc(32, 71);
const evidence = Buffer.alloc(32, 73);
const schema = 'mia_rehearsal_protected_exit';
const FEE_RATE = DEFAULT_POLICY.feeRate;
type Fill = { price: number; impactBps: number; basis: string } | null;

function entryReport(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-protected-exit',
    asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}

type Row = Record<string, unknown>;
const incidentShape = (i: Row | undefined) => i && ({ instrument: i.instrument, status: i.status, reason: i.reason, occurrences: Number(i.occurrences) });
const sqliteIncident = (positionId: string) => incidentShape(get<Row>('SELECT * FROM protection_incidents WHERE position_id=?', positionId));
const sqliteExitShape = (positionId: string) => ({
  position: get<Row>('SELECT status, qty, exit_reason FROM positions WHERE id=?', positionId),
  exits: get<Row>(`SELECT COUNT(*) AS n FROM orders WHERE position_id=? AND purpose LIKE 'EXIT_%'`, positionId)!.n,
  stop: get<Row>('SELECT status FROM orders WHERE client_order_id=?', `stop-${positionId}`)!.status,
});

describe('protected exit: PostgreSQL commits the incident latch with the exit outcome', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence, positionId: string, instrument: string;
  beforeEach(async () => {
    freshDb(); market.reset();
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 5 }) as any;
    instrument = inst.id;
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    expect(submitEntry(entryReport(inst.id, last), 'bot')).toMatchObject({ ok: true });
    positionId = openPositions()[0].id;
    const lease = acquireOrRenewLease('engine', 'pg-protected-exit-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    root = mkdtempSync(join(tmpdir(), 'mia-protected-exit-'));
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  });
  afterEach(async () => { await pg?.close(); pg = undefined; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  const lot = () => ({ stepSize: market.instruments.get(instrument)?.stepSize ?? 0, minQty: market.instruments.get(instrument)?.minQty ?? 0 });
  const openQty = async () => Number((await query('SELECT qty FROM positions WHERE id=$1', [positionId]))[0].qty);
  const settle = async (q: PgQuery, fill: Fill, overrides: { expectedQty?: number; fence?: LeaseFence } = {}) => {
    const qty = await openQty();
    return new PostgresProtectedExit(new PostgresRehearsalSession(q, schema)).settle({ positionId, wantQty: qty, reason: 'MANUAL',
      feeRate: FEE_RATE, fence: overrides.fence ?? fence, lot: lot(), at: Date.now(), expectedQty: overrides.expectedQty ?? qty, priceExit: () => fill });
  };
  const pgIncident = async () => incidentShape((await query('SELECT * FROM protection_incidents WHERE position_id=$1', [positionId]))[0]);
  const pgExitShape = async () => ({
    position: (await query('SELECT status, qty, exit_reason FROM positions WHERE id=$1', [positionId])).map(r => ({ ...r, qty: Number(r.qty) }))[0],
    exits: Number((await query(`SELECT COUNT(*)::text AS n FROM orders WHERE position_id=$1 AND purpose LIKE 'EXIT_%'`, [positionId]))[0].n),
    stop: (await query('SELECT status FROM orders WHERE client_order_id=$1', [`stop-${positionId}`]))[0].status,
  });
  const pgCash = async () => (await query(`SELECT SUM(amount_units)::text AS s FROM ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].s;
  const staleBook = () => { market.deep.get(instrument)!.book!.ts = Date.now() - 3_600_000; };
  const sqliteFill = () => {
    const payload = JSON.parse(get<{ detail: string }>(`SELECT detail FROM audit_log WHERE action='fill.recorded.v1' ORDER BY id DESC LIMIT 1`)!.detail).payload;
    return { price: payload.price, impactBps: payload.impactBps, basis: 'BOOK' };
  };

  it('an unpriceable exit sells nothing and opens the same incident as SQLite, then refreshes it without re-alerting', async () => {
    const book = { ...market.deep.get(instrument)!.book! };
    staleBook();
    expect(executeExit(positionId, openPositions()[0].qty, 'MANUAL', FEE_RATE)).toBeNull();
    const cash = await pgCash();
    for (const fill of [null, { price: 100, impactBps: 0, basis: 'QUOTE_BUFFERED' }] as Fill[]) {
      const first = fill === null;
      const result = await settle(query, fill);
      expect(result).toMatchObject({ exit: null, recovered: false, incident: { alert: first } });
      if (first) { expect(executeExit(positionId, openPositions()[0].qty, 'MANUAL', FEE_RATE)).toBeNull(); }
    }
    expect(await pgIncident()).toEqual(sqliteIncident(positionId));
    expect(await pgIncident()).toEqual({ instrument, status: 'OPEN', reason: NO_EXECUTABLE_EXIT_REASON, occurrences: 2 });
    expect(await pgExitShape()).toEqual(sqliteExitShape(positionId));
    expect(await pgCash()).toBe(cash);

    // A fresh book returns: the closing exit and the incident's recovery commit together.
    market.deep.get(instrument)!.book = { ...book, ts: Date.now() };
    expect(executeExit(positionId, openPositions()[0].qty, 'MANUAL', FEE_RATE)).toMatchObject({ closed: true });
    markRecovered(positionId);
    const closed = await settle(query, sqliteFill());
    expect(closed).toMatchObject({ exit: { closed: true }, incident: null, recovered: true });
    expect(await pgIncident()).toEqual(sqliteIncident(positionId));
    expect(await pgIncident()).toMatchObject({ status: 'RECOVERED' });
    expect(await pgExitShape()).toEqual(sqliteExitShape(positionId));
  }, 60_000);

  it('rolls the exit and the incident back together when either half fails', async () => {
    const cash = await pgCash();
    // The latch failing rolls back a fully written closing exit.
    const latchFault: PgQuery = async (sql, params) => {
      if (/^UPDATE protection_incidents/.test(sql.trim())) throw new Error('injected latch fault');
      return query(sql, params);
    };
    await query(`INSERT INTO protection_incidents(id,position_id,instrument,status,reason,opened_at,last_seen_at,last_notified_at,occurrences)
      VALUES('inc_fixture',$1,$2,'OPEN','fixture',1,1,1,1)`, [positionId, instrument]);
    await expect(settle(latchFault, { price: Number((await query('SELECT entry_price FROM positions WHERE id=$1', [positionId]))[0].entry_price), impactBps: 0, basis: 'BOOK' }))
      .rejects.toThrow('injected latch fault');
    expect(await pgExitShape()).toMatchObject({ position: { status: 'OPEN' }, exits: 0, stop: 'ACTIVE' });
    expect(await pgCash()).toBe(cash);
    expect(await pgIncident()).toMatchObject({ status: 'OPEN', occurrences: 1 });

    // A lease lost after the incident is written rolls the incident back too.
    await query(`DELETE FROM protection_incidents`);
    let incidentWritten = false;
    const leaseLostAfterLatch: PgQuery = async (sql, params) => {
      if (/^INSERT INTO protection_incidents/.test(sql.trim())) incidentWritten = true;
      else if (incidentWritten && sql.includes('FROM runtime_leases')) return [];
      return query(sql, params);
    };
    await expect(settle(leaseLostAfterLatch, null)).rejects.toThrow('Engine lease lost');
    expect(incidentWritten).toBe(true);
    expect(await pgIncident()).toBeUndefined();
  }, 60_000);

  it('writes nothing for a stale request or a stale fence, and survives a lost COMMIT acknowledgement without a duplicate', async () => {
    expect(await settle(query, null, { expectedQty: (await openQty()) * 2 })).toEqual({ exit: null, incident: null, recovered: false });
    await expect(settle(query, null, { fence: { ...fence, epoch: fence.epoch + 1 } })).rejects.toThrow('Engine lease lost');
    expect(await pgIncident()).toBeUndefined();

    const lostAck: PgQuery = async (sql, params) => { const rows = await query(sql, params); if (sql === 'COMMIT') throw new Error('lost ack'); return rows; };
    await expect(settle(lostAck, null)).rejects.toThrow(/outcome unconfirmed/);
    // Reconcile on a new session: the committed incident is refreshed, never duplicated.
    const retry = await settle(query, null);
    expect(retry.incident).toMatchObject({ alert: false });
    expect(await query(`SELECT COUNT(*)::text AS n FROM protection_incidents WHERE position_id=$1`, [positionId])).toEqual([{ n: '1' }]);
    expect(await pgIncident()).toMatchObject({ status: 'OPEN', occurrences: 2 });
  }, 60_000);
});
