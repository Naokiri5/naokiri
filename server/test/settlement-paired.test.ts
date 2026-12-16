// F1 slice 1: the PostgreSQL rehearsal exit settlement must produce exactly what the incumbent SQLite OMS
// produces from the same verified snapshot. Offline (PGlite); no runtime wiring is exercised here.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument } from './helpers.js';
import { all, closeDb, get, run } from '../src/db/db.js';
import { verifyAuditChain } from '../src/core/audit.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { market } from '../src/market/store.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { executeExit, submitEntry } from '../src/exec/oms.js';
import { PostgresExitSettlement } from '../src/exec/postgresSettlement.js';
import { planExitSettlement, sizeExitQuantity } from '../src/exec/settlementContract.js';
import type { DecisionReport } from '../src/decision/engine.js';

const key = Buffer.alloc(32, 41);
const evidence = Buffer.alloc(32, 43);
const schema = 'mia_rehearsal_settlement';
const FEE_RATE = DEFAULT_POLICY.feeRate;

function entryReport(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-settle', asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}

type Row = Record<string, unknown>;
const num = (v: unknown) => (v == null ? v : Number(v));
/** Settlement state for one position, without store-generated ids or the audit row clock. */
function normalize(orders: Row[], fills: Row[], ledgerRows: Row[], position: Row, stop: Row, event: any) {
  const { eventId: _e, causationId: _c, payloadHash: _h, payload, ...envelope } = event;
  const { orderId: _o, ...body } = payload;
  return {
    orders: orders.map(o => ({ client_order_id: o.client_order_id, side: o.side, type: o.type, qty: num(o.qty), status: o.status, purpose: o.purpose,
      filled_qty: num(o.filled_qty), avg_price: num(o.avg_price), fees: num(o.fees), created_at: num(o.created_at) })),
    fills: fills.map(f => ({ qty: num(f.qty), price: num(f.price), fee: num(f.fee), liquidity: f.liquidity, ts: num(f.ts) })),
    ledger: ledgerRows.map(l => ({ kind: l.kind, amount: num(l.amount), amount_units: num(l.amount_units), note: l.note, ts: num(l.ts) })),
    position: { qty: num(position.qty), realized_pnl: num(position.realized_pnl), fees: num(position.fees), status: position.status,
      closed_at: num(position.closed_at), exit_price: num(position.exit_price), exit_reason: position.exit_reason },
    stop: { status: stop.status, qty: num(stop.qty) },
    event: { ...envelope, payload: body },
  };
}
const EXIT_ORDERS = `SELECT * FROM orders WHERE position_id=? AND purpose LIKE 'EXIT_%' ORDER BY created_at, client_order_id`;
function sqliteState(positionId: string) {
  const orders = all<Row>(EXIT_ORDERS, positionId);
  const ids = orders.map(o => String(o.id));
  const fills = ids.flatMap(id => all<Row>('SELECT * FROM fills WHERE order_id=?', id));
  const ledgerRows = ids.flatMap(id => all<Row>('SELECT * FROM ledger_entries WHERE ref=? ORDER BY kind DESC', id));
  const event = JSON.parse(get<{ detail: string }>(`SELECT detail FROM audit_log WHERE action='fill.recorded.v1' ORDER BY id DESC LIMIT 1`)!.detail);
  return normalize(orders, fills, ledgerRows, get<Row>('SELECT * FROM positions WHERE id=?', positionId)!,
    get<Row>(`SELECT * FROM orders WHERE client_order_id=?`, `stop-${positionId}`)!, event);
}
async function postgresState(query: PgQuery, positionId: string) {
  const orders = await query(`SELECT * FROM orders WHERE position_id=$1 AND purpose LIKE 'EXIT_%' ORDER BY created_at, client_order_id`, [positionId]);
  const fills: Row[] = [], ledgerRows: Row[] = [];
  for (const o of orders) {
    fills.push(...await query('SELECT * FROM fills WHERE order_id=$1', [o.id]));
    ledgerRows.push(...await query('SELECT kind, amount, amount_units::text AS amount_units, note, ts::text AS ts FROM ledger_entries WHERE ref=$1 ORDER BY kind DESC', [o.id]));
  }
  const event = JSON.parse(String((await query(`SELECT detail FROM audit_log WHERE action='fill.recorded.v1' ORDER BY id DESC LIMIT 1`))[0].detail));
  return normalize(orders, fills, ledgerRows, (await query('SELECT * FROM positions WHERE id=$1', [positionId]))[0],
    (await query('SELECT * FROM orders WHERE client_order_id=$1', [`stop-${positionId}`]))[0], event);
}
async function postgresAudit(query: PgQuery) {
  return (await query('SELECT id::text AS id, ts::text AS ts, actor, action, detail, prev_hash, hash FROM audit_log ORDER BY id'))
    .map(r => ({ ...r, id: Number(r.id), ts: Number(r.ts) }));
}
const pgCash = async (query: PgQuery) => Number((await query(`SELECT COALESCE(SUM(amount_units),0)::text AS s FROM ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].s);
const sqliteCash = () => Number(get<{ s: number }>('SELECT COALESCE(SUM(amount_units),0) s FROM ledger_entries WHERE account=?', PAPER_ACCOUNT)!.s);

describe('exit settlement: SQLite OMS and PostgreSQL rehearsal agree', () => {
  let root: string, pg: PGlite, query: PgQuery, fence: LeaseFence, positionId: string, instrument: string;
  beforeEach(async () => {
    freshDb(); market.reset();
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 5 }) as any;
    instrument = inst.id;
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const entry = submitEntry(entryReport(inst.id, last), 'bot'); expect(entry, JSON.stringify(entry)).toMatchObject({ ok: true });
    positionId = openPositions()[0].id;
    const lease = acquireOrRenewLease('engine', 'pg-rehearsal-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    root = mkdtempSync(join(tmpdir(), 'mia-settlement-'));
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    query = async (sql, params = []) => (await pg.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  });
  afterEach(async () => { await pg?.close(); closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  const lot = () => ({ stepSize: market.instruments.get(instrument)?.stepSize ?? 0, minQty: market.instruments.get(instrument)?.minQty ?? 0 });
  /** Replays the fill the SQLite OMS priced from the live book, so both stores settle the same execution. */
  const sqliteFill = () => {
    const payload = JSON.parse(get<{ detail: string }>(`SELECT detail FROM audit_log WHERE action='fill.recorded.v1' ORDER BY id DESC LIMIT 1`)!.detail).payload;
    return { price: payload.price, impactBps: payload.impactBps, basis: 'BOOK' };
  };
  const openQty = async () => Number((await query('SELECT qty FROM positions WHERE id=$1', [positionId]))[0].qty);
  const settle = async (q: PgQuery, wantQty: number, at: number, fill: { price: number; impactBps: number; basis: string } | null, reason = 'MANUAL', expectedQty?: number) =>
    new PostgresExitSettlement(new PostgresRehearsalSession(q, schema))
      .settle({ positionId, wantQty, reason, feeRate: FEE_RATE, fence, lot: lot(), at, expectedQty: expectedQty ?? await openQty(), priceExit: () => fill });

  it('a full close writes identical orders, fills, ledger units, position, stop and fill event', async () => {
    const qty = openPositions()[0].qty, at = Date.now();
    expect(executeExit(positionId, qty, 'MANUAL', FEE_RATE, at)).toMatchObject({ closed: true });
    const result = await settle(query, qty, at, sqliteFill());
    expect(result).toMatchObject({ closed: true, qty });
    expect(await postgresState(query, positionId)).toEqual(sqliteState(positionId));
    expect(await pgCash(query)).toBe(sqliteCash());
    expect(verifyAuditChain(await postgresAudit(query))).toMatchObject({ ok: true });
  });

  it('a partial exit resizes the stop identically, and the next exit uses the next deterministic sequence', async () => {
    const qty = openPositions()[0].qty, at = Date.now();
    expect(executeExit(positionId, qty / 2, 'TP1', FEE_RATE, at)).toMatchObject({ closed: false });
    expect(await settle(query, qty / 2, at, sqliteFill(), 'TP1')).toMatchObject({ closed: false });
    expect(await postgresState(query, positionId)).toEqual(sqliteState(positionId));
    const rest = openPositions()[0].qty;
    expect(executeExit(positionId, rest, 'TP2', FEE_RATE, at + 1)).toMatchObject({ closed: true });
    expect(await settle(query, rest, at + 1, sqliteFill(), 'TP2')).toMatchObject({ closed: true });
    const pgState = await postgresState(query, positionId);
    expect(pgState).toEqual(sqliteState(positionId));
    expect(pgState.orders.map(o => o.client_order_id)).toEqual([`exit-${positionId}-1`, `exit-${positionId}-2`]);
    expect(await pgCash(query)).toBe(sqliteCash());
  });

  it('never books a non-BOOK or missing fill: the position stays open and nothing is written', async () => {
    const before = await pgCash(query), audits = (await postgresAudit(query)).length;
    for (const fill of [null, { price: 100, impactBps: 0, basis: 'QUOTE_BUFFERED' }, { price: 100, impactBps: 0, basis: 'BOOK_PARTIAL' }])
      expect(await settle(query, 1, Date.now(), fill)).toBeNull();
    expect((await query('SELECT status FROM positions WHERE id=$1', [positionId]))[0].status).toBe('OPEN');
    expect(await query(`SELECT 1 FROM orders WHERE position_id=$1 AND purpose LIKE 'EXIT_%'`, [positionId])).toHaveLength(0);
    expect(await pgCash(query)).toBe(before);
    expect(await postgresAudit(query)).toHaveLength(audits);
  });

  it('a duplicate delivery of a full close is a no-op: cash, orders and audit are unchanged', async () => {
    const qty = Number((await query('SELECT qty FROM positions WHERE id=$1', [positionId]))[0].qty), at = Date.now();
    const fill = { price: 100, impactBps: 1, basis: 'BOOK' };
    expect(await settle(query, qty, at, fill)).toMatchObject({ closed: true });
    const cash = await pgCash(query), audits = (await postgresAudit(query)).length;
    expect(await settle(query, qty, at, fill)).toBeNull();
    expect(await pgCash(query)).toBe(cash);
    expect(await postgresAudit(query)).toHaveLength(audits);
    expect(await query(`SELECT 1 FROM orders WHERE position_id=$1 AND purpose LIKE 'EXIT_%'`, [positionId])).toHaveLength(1);
  });

  it('rolls everything back when the engine lease is lost inside the unit of work', async () => {
    const cash = await pgCash(query), audits = (await postgresAudit(query)).length;
    const stealing: PgQuery = async (sql, params) => {
      if (/^INSERT INTO audit_log/.test(sql)) await query(`UPDATE runtime_leases SET holder='other-holder' WHERE name='engine'`);
      return query(sql, params);
    };
    await expect(settle(stealing, 1, Date.now(), { price: 100, impactBps: 0, basis: 'BOOK' })).rejects.toThrow(/lease lost/i);
    expect((await query('SELECT status, qty FROM positions WHERE id=$1', [positionId]))[0].status).toBe('OPEN');
    expect(await pgCash(query)).toBe(cash);
    expect(await postgresAudit(query)).toHaveLength(audits);
  });

  it('a retried partial exit whose first attempt committed (lost acknowledgement) sells nothing again', async () => {
    const qty = await openQty(), at = Date.now(), fill = { price: 100, impactBps: 0, basis: 'BOOK' };
    const lostAck: PgQuery = async (sql, params) => {
      const rows = await query(sql, params);
      if (sql === 'COMMIT') throw new Error('connection reset after COMMIT');
      return rows;
    };
    const request = { positionId, wantQty: qty / 2, reason: 'TP1', feeRate: FEE_RATE, fence, lot: lot(), at, expectedQty: qty, priceExit: () => fill };
    await expect(new PostgresExitSettlement(new PostgresRehearsalSession(lostAck, schema)).settle(request)).rejects.toThrow(/unconfirmed/);
    const cash = await pgCash(query);
    // The retry carries the quantity observed before the first attempt: the locked quantity differs, so nothing is written.
    expect(await new PostgresExitSettlement(new PostgresRehearsalSession(query, schema)).settle(request)).toBeNull();
    expect(await query(`SELECT 1 FROM orders WHERE position_id=$1 AND purpose LIKE 'EXIT_%'`, [positionId])).toHaveLength(1);
    expect(await pgCash(query)).toBe(cash);
    expect(await openQty()).toBeLessThan(qty);
  });

  it('rolls back when the engine lease expires by time inside the unit, and refuses a stale execution clock', async () => {
    const cash = await pgCash(query), audits = (await postgresAudit(query)).length;
    const expiring: PgQuery = async (sql, params) => {
      if (/^INSERT INTO audit_log/.test(sql)) await query(`UPDATE runtime_leases SET expires_at=1 WHERE name='engine'`);
      return query(sql, params);
    };
    await expect(settle(expiring, 1, Date.now(), { price: 100, impactBps: 0, basis: 'BOOK' })).rejects.toThrow(/lease lost/i);
    expect(await pgCash(query)).toBe(cash);
    expect(await postgresAudit(query)).toHaveLength(audits);
    await expect(settle(query, 1, Date.now() - 10 * 60_000, { price: 100, impactBps: 0, basis: 'BOOK' })).rejects.toThrow('EXIT_CLOCK_UNVERIFIED');
    expect((await query('SELECT status FROM positions WHERE id=$1', [positionId]))[0].status).toBe('OPEN');
  });

  it('prices only after every lock is held, with the database clock and consumed quantity, and tolerates an older policy shape', async () => {
    const seen: string[] = [];
    const tracing: PgQuery = async (sql, params) => { seen.push(sql.split(/\s+/).slice(0, 3).join(' ')); return query(sql, params); };
    await query(`UPDATE risk_policy_versions SET policy=$1 WHERE version=(SELECT max(version) FROM risk_policy_versions)`,
      [JSON.stringify({ stopFillBufferPct: 0.5, legacyField: true })]);
    let priced: number[] = [];
    const result = await new PostgresExitSettlement(new PostgresRehearsalSession(tracing, schema)).settle({
      positionId, wantQty: await openQty(), reason: 'STOP', feeRate: FEE_RATE, fence, lot: lot(), at: Date.now(), expectedQty: await openQty(), consumedQty: 0.25,
      priceExit: (_qty, buffer, nowTs, consumed) => { priced = [buffer, consumed]; seen.push('PRICE'); expect(Math.abs(nowTs - Date.now())).toBeLessThan(60_000); return { price: 100, impactBps: 0, basis: 'BOOK' }; },
    });
    expect(result).toMatchObject({ closed: true });
    expect(priced).toEqual([0.5, 0.25]);
    expect(seen.indexOf('PRICE')).toBeGreaterThan(seen.indexOf('LOCK TABLE audit_log'));
    await query(`UPDATE risk_policy_versions SET policy=$1 WHERE version=(SELECT max(version) FROM risk_policy_versions)`, [JSON.stringify({ legacyField: true })]);
  });

  it('poisons the session on a lost COMMIT acknowledgement; a fresh session reconciles one committed exit', async () => {
    const qty = Number((await query('SELECT qty FROM positions WHERE id=$1', [positionId]))[0].qty);
    const lostAck: PgQuery = async (sql, params) => {
      const rows = await query(sql, params);
      if (sql === 'COMMIT') throw new Error('connection reset after COMMIT');
      return rows;
    };
    const session = new PostgresRehearsalSession(lostAck, schema);
    const port = new PostgresExitSettlement(session);
    const request = { positionId, wantQty: qty, reason: 'MANUAL', feeRate: FEE_RATE, fence, lot: lot(), at: Date.now(), expectedQty: qty,
      priceExit: () => ({ price: 100, impactBps: 0, basis: 'BOOK' }) };
    await expect(port.settle(request)).rejects.toThrow(/unconfirmed/);
    await expect(port.settle(request)).rejects.toThrow(/discard this connection/);
    expect(await query(`SELECT 1 FROM orders WHERE position_id=$1 AND purpose LIKE 'EXIT_%'`, [positionId])).toHaveLength(1);
    expect((await query('SELECT status FROM positions WHERE id=$1', [positionId]))[0].status).toBe('CLOSED');
  });
});

describe('exit settlement contract', () => {
  const position = { id: 'pos_1', instrument: 'crypto:binance:ETHUSDT', direction: 'LONG', status: 'OPEN', qty: 2, entry_price: 100, realized_pnl: 5 };
  it('closes a sub-lot remainder with the fill and keeps lot rounding', () => {
    expect(sizeExitQuantity(2, 1.99995, 0.001, 0.01)).toEqual({ qty: 2, remaining: 0 });
    expect(sizeExitQuantity(2, 1.99995, 0.001, 0)).toEqual({ qty: 1.999, remaining: 0.001 });
    expect(sizeExitQuantity(2, 1.2345, 0.01, 0)).toEqual({ qty: 1.23, remaining: 0.77 });
    expect(sizeExitQuantity(2, 0.0004, 0.001, 0).qty).toBe(0);
  });
  it('computes the incumbent fee and PnL and refuses anything but a full executable book fill', () => {
    const plan = planExitSettlement({ position, qty: 1, remaining: 1, fill: { price: 110, impactBps: 2, basis: 'BOOK' }, feeRate: 0.001, reason: 'TP1', seq: 3, at: 1_000 });
    expect(plan).toMatchObject({ clientOrderId: 'exit-pos_1-3', purpose: 'EXIT_TP1', fee: 0.11, sellAmount: 110, feeAmount: -0.11, closed: false });
    expect(plan.pnl).toBeCloseTo(9.89, 12);
    expect(plan.netPnlAfterFill).toBeCloseTo(14.89, 12);
    for (const basis of ['QUOTE_BUFFERED', 'BOOK_PARTIAL'])
      expect(() => planExitSettlement({ position, qty: 1, remaining: 1, fill: { price: 110, impactBps: 0, basis }, feeRate: 0.001, reason: 'X', seq: 1, at: 1 })).toThrow('EXIT_FILL_NOT_EXECUTABLE_BOOK');
    expect(() => planExitSettlement({ position, qty: 3, remaining: 0, fill: { price: 110, impactBps: 0, basis: 'BOOK' }, feeRate: 0.001, reason: 'X', seq: 1, at: 1 })).toThrow('EXIT_QUANTITY_INVALID');
    expect(() => planExitSettlement({ position: { ...position, status: 'CLOSED' }, qty: 1, remaining: 1, fill: { price: 110, impactBps: 0, basis: 'BOOK' }, feeRate: 0.001, reason: 'X', seq: 1, at: 1 })).toThrow('EXIT_POSITION_INVALID');
    expect(() => planExitSettlement({ position, qty: 1, remaining: 1, fill: { price: Number.NaN, impactBps: 0, basis: 'BOOK' }, feeRate: 0.001, reason: 'X', seq: 1, at: 1 })).toThrow('EXIT_FILL_INVALID');
  });
});
