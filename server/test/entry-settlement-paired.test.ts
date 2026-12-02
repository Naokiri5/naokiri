// F1 increment 2: the PostgreSQL rehearsal entry must book exactly what the incumbent SQLite OMS books from the
// same verified snapshot and the same risk-gate authorization, and must re-check every money gate under its locks.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { all, closeDb, get } from '../src/db/db.js';
import { verifyAuditChain } from '../src/core/audit.js';
import { config } from '../src/config.js';
import { setupOwner } from '../src/api/auth.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { openPaperSpotSession } from '../src/ops/durableSession.js';
import type { EngineView } from '../src/ops/readiness.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { strategyConfigVersion } from '../src/ops/tradingMandate.js';
import { classifyEntryScope } from '../src/ops/tradingMandate.js';
import { market } from '../src/market/store.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { evaluateRisk } from '../src/risk/gate.js';
import { issueEntryAuthorization } from '../src/exec/authorization.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { submitEntry } from '../src/exec/oms.js';
import { PostgresEntrySettlement, type PostgresEntryRequest } from '../src/exec/postgresSettlement.js';
import { entryFillDenial } from '../src/exec/settlementContract.js';
import type { DecisionReport } from '../src/decision/engine.js';

const key = Buffer.alloc(32, 51);
const evidence = Buffer.alloc(32, 53);
const schema = 'mia_rehearsal_entry';

function entryReport(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-entry', asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}
/** The canonical gate and authorization the SQLite OMS evaluates for this report at `at` (read-only). */
function gateFor(report: DecisionReport, at: number) {
  const fresh = evaluateRisk({ instrumentId: report.instrumentId, strategyId: report.strategy.id, strategyVersion: report.strategy.version,
    side: 'buy', entryPrice: report.entryRef, stopPrice: report.stopLoss, idempotencyKey: `entry-${report.candidateId}`, traceId: report.traceId }, at);
  const issued = issueEntryAuthorization(fresh, { account: PAPER_ACCOUNT, instrumentId: report.instrumentId, decisionId: report.id,
    actor: 'bot', mode: 'PAPER', issuedAt: at, expiresAt: Date.parse(report.consensus.expiresAt) });
  if ('reason' in issued) throw new Error(issued.reason);
  return { decisionId: report.id, instrumentId: report.instrumentId, expiresAt: Date.parse(report.consensus.expiresAt),
    qty: issued.authorization.qty, policyVersion: fresh.policyVersion!, sizing: fresh.sizing! };
}

type Row = Record<string, unknown>;
const num = (v: unknown) => (v == null ? v : Number(v));
function normalize(order: Row, fill: Row, position: Row, stop: Row, ledgerRows: Row[], event: any) {
  const { eventId: _e, causationId: _c, correlationId: _k, payloadHash: _h, payload, ...envelope } = event;
  const { orderId: _o, positionId: _p, ...body } = payload;
  return {
    order: { client_order_id: order.client_order_id, side: order.side, type: order.type, qty: num(order.qty), status: order.status, purpose: order.purpose,
      filled_qty: num(order.filled_qty), avg_price: num(order.avg_price), fees: num(order.fees), decision_id: order.decision_id,
      created_at: num(order.created_at), updated_at: num(order.updated_at), venue: order.venue, account: order.account },
    fill: { qty: num(fill.qty), price: num(fill.price), fee: num(fill.fee), liquidity: fill.liquidity, ts: num(fill.ts) },
    position: { instrument: position.instrument, market: position.market, direction: position.direction, strategy: position.strategy,
      qty: num(position.qty), entry_price: num(position.entry_price), stop_price: num(position.stop_price), initial_stop: num(position.initial_stop),
      targets: JSON.parse(String(position.targets)), status: position.status, opened_at: num(position.opened_at), realized_pnl: num(position.realized_pnl),
      fees: num(position.fees), max_hold_ms: num(position.max_hold_ms), decision_id: position.decision_id, planned_risk: num(position.planned_risk) },
    stop: { side: stop.side, type: stop.type, qty: num(stop.qty), stop_price: num(stop.stop_price), status: stop.status, purpose: stop.purpose, created_at: num(stop.created_at) },
    ledger: ledgerRows.map(l => ({ kind: l.kind, amount: num(l.amount), amount_units: num(l.amount_units), note: l.note, ts: num(l.ts) })),
    event: { ...envelope, payload: body },
  };
}
const LAST_FILL = `SELECT detail FROM audit_log WHERE action='fill.recorded.v1' ORDER BY id DESC LIMIT 1`;
function sqliteState(coid: string) {
  const order = get<Row>('SELECT * FROM orders WHERE client_order_id=?', coid)!;
  const position = get<Row>('SELECT * FROM positions WHERE id=?', order.position_id)!;
  return normalize(order, get<Row>('SELECT * FROM fills WHERE order_id=?', order.id)!, position,
    get<Row>('SELECT * FROM orders WHERE client_order_id=?', `stop-${position.id}`)!,
    all<Row>('SELECT * FROM ledger_entries WHERE ref=? ORDER BY kind', order.id), JSON.parse(get<{ detail: string }>(LAST_FILL)!.detail));
}
async function postgresState(query: PgQuery, coid: string) {
  const order = (await query('SELECT * FROM orders WHERE client_order_id=$1', [coid]))[0];
  const position = (await query('SELECT * FROM positions WHERE id=$1', [order.position_id]))[0];
  return normalize(order, (await query('SELECT * FROM fills WHERE order_id=$1', [order.id]))[0], position,
    (await query('SELECT * FROM orders WHERE client_order_id=$1', [`stop-${position.id}`]))[0],
    await query('SELECT kind, amount, amount_units::text AS amount_units, note, ts::text AS ts FROM ledger_entries WHERE ref=$1 ORDER BY kind', [order.id]),
    JSON.parse(String((await query(LAST_FILL))[0].detail)));
}
const pgCash = async (query: PgQuery) => Number((await query(`SELECT COALESCE(SUM(amount_units),0)::text AS s FROM ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].s);
const sqliteCash = () => Number(get<{ s: number }>('SELECT COALESCE(SUM(amount_units),0) s FROM ledger_entries WHERE account=?', PAPER_ACCOUNT)!.s);
const pgAudit = async (query: PgQuery) => (await query('SELECT id::text AS id, ts::text AS ts, actor, action, detail, prev_hash, hash FROM audit_log ORDER BY id'))
  .map(r => ({ ...r, id: Number(r.id), ts: Number(r.ts) }));

describe('entry settlement: SQLite OMS and PostgreSQL rehearsal agree', () => {
  let root: string, pg: PGlite, query: PgQuery, fence: LeaseFence, instrument: string, last: number;
  const offline = config.offline;
  beforeEach(async () => {
    freshDb(); market.reset();
    ({ inst: { id: instrument }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    setupOwner('entry settlement fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'pg-entry-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    // The engine's monitor heartbeat must belong to the completed checkpoint (protectionCheckpointMatchesMonitor),
    // and the session opens after it: deterministic under any scheduling delay.
    const monitorAt = Number(laneCheckpoint('protection')!.finished_at);
    const now = Date.now();
    const engine: EngineView = { running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now, lastMonitorAt: monitorAt, monitorFailing: false };
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    try { config.offline = false; expect(openPaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' }); }
    finally { config.offline = offline; }
    root = mkdtempSync(join(tmpdir(), 'mia-entry-'));
  });
  afterEach(async () => { await pg?.close(); config.offline = offline; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  /** Snapshot the SQLite state (after any evidence rows were seeded) into an isolated PostgreSQL schema. */
  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    query = async (sql, params = []) => (await pg.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  type Fill = { price: number; impactBps: number; basis: string };
  const request = (report: DecisionReport, at: number, fill: Fill, overrides: Partial<PostgresEntryRequest> = {}): PostgresEntryRequest => ({
    fence, at, report, authorization: gateFor(report, at), admission: { scope: classifyEntryScope(report), strategyConfigVersion: strategyConfigVersion() },
    priceEntry: () => fill, ...overrides,
  });
  const settle = (q: PgQuery, r: PostgresEntryRequest) => new PostgresEntrySettlement(new PostgresRehearsalSession(q, schema)).settle(r);

  it('books identical order, fill, position, protective stop, ledger units and BUY fill event with session evidence', async () => {
    const report = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now(), coid = `entry-${report.candidateId}`;
    const pgRequest = request(report, at, { price: 0, impactBps: 0, basis: 'BOOK' });
    expect(submitEntry(report, 'bot', at, fence)).toMatchObject({ ok: true });
    const payload = JSON.parse(get<{ detail: string }>(LAST_FILL)!.detail).payload;
    expect(payload.sessionEvidence).toBeDefined();
    const result = await settle(query, { ...pgRequest, priceEntry: () => ({ price: payload.price, impactBps: payload.impactBps, basis: 'BOOK' }) });
    expect(result).toMatchObject({ ok: true });
    expect(await postgresState(query, coid)).toEqual(sqliteState(coid));
    expect(await pgCash(query)).toBe(sqliteCash());
    expect(verifyAuditChain(await pgAudit(query))).toMatchObject({ ok: true });
  });

  it('competing entries serialize on the ledger lock and can never overspend exact cash units', async () => {
    const first = entryReport(instrument, last), second = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now(), fill = { price: last, impactBps: 1, basis: 'BOOK' };
    const a = request(first, at, fill), b = request(second, at, fill);
    const checked = entryFillDenial({ fill, qty: a.authorization.qty, stopLoss: first.stopLoss, takeProfit: first.takeProfit, maxSlippageBps: DEFAULT_POLICY.maxSlippageBps, feeRate: DEFAULT_POLICY.feeRate, sizing: a.authorization.sizing });
    if ('reason' in checked) throw new Error(checked.reason);
    // Leave cash for exactly one entry plus half of another, using an exact-unit withdrawal.
    const cost = Math.round(checked.notional * (1 + DEFAULT_POLICY.feeRate) * 1e8);
    const keep = cost + Math.floor(cost / 2), withdraw = (await pgCash(query)) - keep;
    await query(`INSERT INTO ledger_entries(id,account,ts,kind,amount,amount_units,ref,note) VALUES('led_withdraw_fixture',$1,$2,'WITHDRAW',$3,$4,NULL,'fixture')`,
      [PAPER_ACCOUNT, at - 1, -withdraw / 1e8, -withdraw]);
    expect(await settle(query, a)).toMatchObject({ ok: true });
    expect(await settle(query, b)).toMatchObject({ ok: false, recorded: true, reason: 'INSUFFICIENT_CASH: exact BUY and FEE debits exceed available units' });
    expect(await pgCash(query)).toBeGreaterThanOrEqual(0);
    expect(await query(`SELECT status FROM orders WHERE purpose='ENTRY' ORDER BY status`)).toEqual([{ status: 'FILLED' }, { status: 'REJECTED' }]);
    expect(await query(`SELECT 1 FROM positions`)).toHaveLength(1);
  });

  it('records execution refusals like SQLite (retry answers DUPLICATE) and returns admission conflicts without a row', async () => {
    await importSnapshot();
    const at = Date.now(), fill = { price: last, impactBps: 1, basis: 'BOOK' };
    const fresh = () => entryReport(instrument, last);
    const audits = (await pgAudit(query)).length, cash = await pgCash(query);
    const rejected = async (report: DecisionReport) =>
      (await query(`SELECT status, qty, reject_reason FROM orders WHERE client_order_id=$1`, [`entry-${report.candidateId}`]));
    const recordedRefusal = async (report: DecisionReport, r: PostgresEntryRequest, reason: RegExp) => {
      const out = await settle(query, r) as any;
      expect(out).toMatchObject({ ok: false, recorded: true });
      expect(out.reason).toMatch(reason);
      expect(await rejected(report)).toEqual([{ status: 'REJECTED', qty: 0, reject_reason: out.reason }]);
      // The same candidate can never be retried, exactly as in SQLite.
      expect((await settle(query, r) as any).reason).toMatch(/^DUPLICATE: order .* already REJECTED$/);
    };
    await query(`UPDATE brainos_sessions SET capital_ceiling=1`);
    let r = fresh(); await recordedRefusal(r, request(r, at, fill), /^MANDATE_CAPITAL_CEILING/);
    await query(`UPDATE brainos_sessions SET capital_ceiling=5000`);
    r = fresh(); { const g = request(r, at, fill); await recordedRefusal(r, { ...g, authorization: { ...g.authorization, policyVersion: g.authorization.policyVersion + 1 } }, /^POLICY_VERSION_MISMATCH/); }
    r = fresh(); { const expired = { ...r, consensus: { ...r.consensus, expiresAt: new Date(at - 1).toISOString() } } as DecisionReport;
      const g = request(r, at, fill); await recordedRefusal(r, { ...g, report: expired, authorization: { ...g.authorization, expiresAt: at + 60_000 } }, /^CONSENSUS_EXPIRED/); }
    r = fresh(); await recordedRefusal(r, { ...request(r, at, fill), priceEntry: () => ({ reason: 'BOOK_STALE' }) }, /^BOOK_STALE$/);
    r = fresh(); await recordedRefusal(r, { ...request(r, at, fill), priceEntry: () => ({ price: r.stopLoss, impactBps: 1, basis: 'BOOK' }) }, /^PRICE_THROUGH_STOP$/);
    r = fresh(); await recordedRefusal(r, { ...request(r, at, fill), priceEntry: () => ({ price: last, impactBps: 1, basis: 'QUOTE_BUFFERED' }) }, /^ENTRY_FILL_NOT_EXECUTABLE_BOOK$/);
    expect(await pgCash(query)).toBe(cash);
    expect(await pgAudit(query)).toHaveLength(audits);
    expect(await query(`SELECT 1 FROM positions`)).toHaveLength(0);
    // Admission conflicts write nothing, so a later valid submission of the same candidate can still book.
    r = fresh();
    // A current policy that differs from the mandate is an admission conflict in SQLite (mandateEntryDenial), judged
    // before any recorded refusal: even an expired consensus or an authorization for another version leaves no row.
    await query(`UPDATE brainos_sessions SET risk_policy_version=risk_policy_version+1`);
    { const expired = { ...r, consensus: { ...r.consensus, expiresAt: new Date(at - 1).toISOString() } } as DecisionReport;
      const g = request(r, at, fill);
      expect(await settle(query, { ...g, report: expired, authorization: { ...g.authorization, expiresAt: at + 60_000 } }))
        .toEqual({ ok: false, reason: 'SESSION_RISK_POLICY_CHANGED' });
      expect(await settle(query, { ...g, authorization: { ...g.authorization, policyVersion: g.authorization.policyVersion + 1 } }))
        .toEqual({ ok: false, reason: 'SESSION_RISK_POLICY_CHANGED' }); }
    await query(`UPDATE brainos_sessions SET risk_policy_version=risk_policy_version-1`);
    expect(await settle(query, { ...request(r, at, fill), at: at - 10 * 60_000 })).toEqual({ ok: false, reason: 'ENTRY_CLOCK_UNVERIFIED' });
    expect(await settle(query, request(r, at, fill, { admission: { scope: classifyEntryScope(r), strategyConfigVersion: 'stale' } })))
      .toEqual({ ok: false, reason: 'SESSION_STRATEGY_CONFIG_CHANGED' });
    expect(await rejected(r)).toEqual([]);
    expect(await pgCash(query)).toBe(cash);
    expect(await pgAudit(query)).toHaveLength(audits);
    expect(await settle(query, request(r, at, fill))).toMatchObject({ ok: true });
    expect((await settle(query, request(r, at, fill)) as any).reason).toMatch(/^DUPLICATE: order .* already FILLED$/);
  });

  it('records the same rejected entry order as the SQLite OMS for the same refusal', async () => {
    const report = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now();
    const expired = { ...report, consensus: { ...report.consensus, expiresAt: new Date(at - 1).toISOString() } } as DecisionReport;
    const pgRequest = request(report, at, { price: last, impactBps: 1, basis: 'BOOK' });
    const sqlite = submitEntry(expired, 'bot', at, fence);
    const pg = await settle(query, { ...pgRequest, report: expired, authorization: { ...pgRequest.authorization, expiresAt: at + 60_000 } });
    expect(pg).toMatchObject({ ok: false, recorded: true, reason: (sqlite as any).reason });
    const coid = `entry-${report.candidateId}`;
    const pick = (o: Row) => ({ client_order_id: o.client_order_id, account: o.account, venue: o.venue, instrument: o.instrument, side: o.side, type: o.type,
      qty: num(o.qty), filled_qty: num(o.filled_qty), fees: num(o.fees), avg_price: o.avg_price == null ? null : num(o.avg_price), status: o.status, purpose: o.purpose, decision_id: o.decision_id, reject_reason: o.reject_reason, position_id: o.position_id });
    expect(pick((await query('SELECT * FROM orders WHERE client_order_id=$1', [coid]))[0])).toEqual(pick(get<Row>('SELECT * FROM orders WHERE client_order_id=?', coid)!));
    expect((submitEntry(report, 'bot', at, fence) as any).reason).toMatch(/^DUPLICATE/);
    expect((await settle(query, pgRequest) as any).reason).toMatch(/^DUPLICATE/);
  });

  it('applies the ceiling to real session bookings, owner control, a bound authorization and a BOOK-only fill', async () => {
    const first = entryReport(instrument, last), second = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now(), fill = { price: last, impactBps: 1, basis: 'BOOK' };
    const a = request(first, at, fill);
    const checked = entryFillDenial({ fill, qty: a.authorization.qty, stopLoss: first.stopLoss, takeProfit: first.takeProfit, maxSlippageBps: DEFAULT_POLICY.maxSlippageBps, feeRate: DEFAULT_POLICY.feeRate, sizing: a.authorization.sizing });
    if ('reason' in checked) throw new Error(checked.reason);
    const cost = checked.notional * (1 + DEFAULT_POLICY.feeRate);
    // Room for one entry under the ceiling, plenty of cash: the second entry must be refused by the session fold over
    // the first entry's real PostgreSQL bookings (bigint sums, lowercase aliases), not by cash.
    await query(`UPDATE brainos_sessions SET capital_ceiling=$1`, [cost * 1.5]);
    expect(await settle(query, a)).toMatchObject({ ok: true });
    expect((await settle(query, request(second, at, fill)) as any).reason).toMatch(/^MANDATE_CAPITAL_CEILING: open [0-9.]+ \+ realized loss/);

    const third = entryReport(instrument, last);
    await query(`UPDATE brainos_sessions SET capital_ceiling=5000`);
    const good = request(third, at, fill);
    for (const bad of [{ ...good.authorization, decisionId: 'dec_other' }, { ...good.authorization, instrumentId: 'crypto:binance:BTCUSDT' },
      { ...good.authorization, expiresAt: at - 1 }, { ...good.authorization, qty: 0 }])
      expect(await settle(query, { ...good, authorization: bad })).toEqual({ ok: false, reason: 'ENTRY_AUTHORIZATION_UNBOUND_OR_EXPIRED' });
    for (const basis of ['QUOTE_BUFFERED', 'BOOK_PARTIAL']) {
      const other = entryReport(instrument, last);
      expect(await settle(query, { ...request(other, at, fill), priceEntry: () => ({ price: last, impactBps: 1, basis }) }))
        .toMatchObject({ ok: false, recorded: true, reason: 'ENTRY_FILL_NOT_EXECUTABLE_BOOK' });
    }
    expect(await settle(query, { ...good, at: Date.now() + 60_000 })).toEqual({ ok: false, reason: 'ENTRY_CLOCK_UNVERIFIED' });
    expect(await settle(query, { ...good, report: { ...third, decision: 'APPROVED_FOR_USER_CONFIRMATION' } as DecisionReport }))
      .toEqual({ ok: false, reason: 'decision APPROVED_FOR_USER_CONFIRMATION does not permit automatic entry' });
    const control = String((await query(`SELECT value FROM settings WHERE key='control'`))[0].value);
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [JSON.stringify({ ...JSON.parse(control), emergency: true })]);
    expect(await settle(query, good)).toEqual({ ok: false, reason: 'SESSION_OWNER_ENTRY_HALT' });
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [JSON.stringify({ ...JSON.parse(control), updatedAt: Date.now() + 1 })]);
    expect(await settle(query, good)).toEqual({ ok: false, reason: 'SESSION_OWNER_CONTROL_CHANGED' });
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [control]);
    expect(await settle(query, good)).toMatchObject({ ok: true });
  });

  it('refuses a session that is not running or not bound to this fence, and rolls back on lease loss inside the unit', async () => {
    const report = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now(), good = request(report, at, { price: last, impactBps: 1, basis: 'BOOK' }), cash = await pgCash(query);
    await query(`UPDATE brainos_sessions SET state='ENTRY_SUSPENDED_RISK_HALT', suspend_reason='RISK_HALT'`);
    expect(await settle(query, good)).toEqual({ ok: false, reason: 'SESSION_NOT_RUNNING' });
    await query(`UPDATE brainos_sessions SET state='RUNNING', suspend_reason='NONE', lease_epoch=lease_epoch+1`);
    expect(await settle(query, good)).toEqual({ ok: false, reason: 'STALE_OR_LOST_ENGINE_FENCE' });
    await query(`UPDATE brainos_sessions SET lease_epoch=lease_epoch-1`);
    const expiring: PgQuery = async (sql, params) => {
      if (/^INSERT INTO audit_log/.test(sql)) await query(`UPDATE runtime_leases SET expires_at=1 WHERE name='engine'`);
      return query(sql, params);
    };
    await expect(settle(expiring, good)).rejects.toThrow(/lease lost/i);
    // A recorded refusal re-checks the fence too: a lease lost after its REJECTED insert rolls the row back.
    const refusing: PgQuery = async (sql, params) => {
      const out = await query(sql, params);
      if (/^INSERT INTO orders/.test(sql)) await query(`UPDATE runtime_leases SET expires_at=1 WHERE name='engine'`);
      return out;
    };
    await expect(settle(refusing, { ...good, priceEntry: () => ({ reason: 'BOOK_STALE' }) })).rejects.toThrow(/lease lost/i);
    expect(await pgCash(query)).toBe(cash);
    expect(await query(`SELECT 1 FROM orders WHERE purpose='ENTRY'`)).toHaveLength(0);
  });
});
