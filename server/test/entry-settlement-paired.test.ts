// F1 increment 2: the PostgreSQL rehearsal entry must book exactly what the incumbent SQLite OMS books from the
// same verified snapshot and the same risk-gate authorization, and must re-check every money gate under its locks.
import { storageStatus } from '../src/ops/storage.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { mirrorEntryEvidence, seedFixtureApprovalEvidence, seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { all, closeDb, get, run } from '../src/db/db.js';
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
import { evaluateRisk, type RiskDecision, type RiskProposal } from '../src/risk/gate.js';
import { readRiskPostgres } from '../src/risk/postgresGate.js';
import { issueEntryAuthorization } from '../src/exec/authorization.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { decideApproval, expireApprovals, OmsError, queueForApproval, submitEntry } from '../src/exec/oms.js';
import { PostgresApprovals, PostgresEntrySettlement, type PostgresEntryRequest } from '../src/exec/postgresSettlement.js';
import { entryFillDenial } from '../src/exec/settlementContract.js';
import type { DecisionReport } from '../src/decision/engine.js';

const key = Buffer.alloc(32, 51);
const evidence = Buffer.alloc(32, 53);
const schema = 'mia_rehearsal_entry';

function entryReport(id: string, last: number, createdAt = Date.now(), decision: DecisionReport['decision'] = 'PAPER_TRADE', stopRatio = 0.97,
  risk?: DecisionReport['risk']): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  const seed = decision === 'APPROVED_FOR_USER_CONFIRMATION' ? seedFixtureApprovalEvidence : seedFixtureEntryEvidence;
  return seed({ createdAt: new Date(createdAt).toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-entry', asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * stopRatio, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision, ...(risk ? { risk } : {}), opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}
/** The canonical gate and authorization the SQLite OMS evaluates for this report at `at` (read-only). */
const proposalFor = (report: DecisionReport): RiskProposal => ({ instrumentId: report.instrumentId, strategyId: report.strategy.id,
  strategyVersion: report.strategy.version, side: 'buy', entryPrice: report.entryRef, stopPrice: report.stopLoss,
  idempotencyKey: `entry-${report.candidateId}`, traceId: report.traceId });
function gateFor(report: DecisionReport, at: number, fresh: RiskDecision = evaluateRisk(proposalFor(report), at)) {
  const issued = issueEntryAuthorization(fresh, { account: PAPER_ACCOUNT, instrumentId: report.instrumentId, decisionId: report.id,
    actor: 'bot', mode: 'PAPER', issuedAt: at, expiresAt: Date.parse(report.consensus.expiresAt) });
  if ('reason' in issued) throw new Error(issued.reason);
  return { decisionId: report.id, instrumentId: report.instrumentId, expiresAt: Date.parse(report.consensus.expiresAt),
    qty: issued.authorization.qty, policyVersion: fresh.policyVersion!, sizing: fresh.sizing!,
    limitPrice: issued.authorization.limitPrice, maxCost: issued.authorization.maxCost };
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
  const priced = (id: string, fill: Fill) => ({ ...fill, bookAt: market.deep.get(id)?.book?.ts });
  const request = (report: DecisionReport, at: number, fill: Fill, overrides: Partial<PostgresEntryRequest> = {}): PostgresEntryRequest => ({
    fence, at, report, authorization: gateFor(report, at), admission: { scope: classifyEntryScope(report), strategyConfigVersion: strategyConfigVersion() },
    priceEntry: () => priced(report.instrumentId, fill), riskGate: { storage: storageStatus }, storeAuthority: { offline: config.offline }, ...overrides,
  });
  // Reports are created after the snapshot import, so copy their stored decision evidence into PostgreSQL first.
  /** Authorization issued by the PostgreSQL gate on PostgreSQL's current state (after earlier rehearsal bookings). */
  const pgGateFor = async (report: DecisionReport, at: number) =>
    gateFor(report, at, await readRiskPostgres(new PostgresRehearsalSession(query, schema), proposalFor(report), at, { storage: storageStatus }));
  const settle = async (q: PgQuery, r: PostgresEntryRequest) => {
    await mirrorEntryEvidence(q, r.report);
    return new PostgresEntrySettlement(new PostgresRehearsalSession(q, schema)).settle(r);
  };

  it('books identical order, fill, position, protective stop, ledger units and BUY fill event with session evidence', async () => {
    const report = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now(), coid = `entry-${report.candidateId}`;
    const pgRequest = request(report, at, { price: 0, impactBps: 0, basis: 'BOOK' });
    expect(submitEntry(report, 'bot', at, fence)).toMatchObject({ ok: true });
    const payload = JSON.parse(get<{ detail: string }>(LAST_FILL)!.detail).payload;
    expect(payload.sessionEvidence).toBeDefined();
    const result = await settle(query, { ...pgRequest,
      priceEntry: () => priced(instrument, { price: payload.price, impactBps: payload.impactBps, basis: 'BOOK' }) });
    expect(result).toMatchObject({ ok: true });
    expect(await postgresState(query, coid)).toEqual(sqliteState(coid));
    expect(await pgCash(query)).toBe(sqliteCash());
    expect(verifyAuditChain(await pgAudit(query))).toMatchObject({ ok: true });
  });

  it('competing entries serialize on the ledger lock and can never overspend exact cash units', async () => {
    // The narrower stop leaves enough aggregate risk headroom at the reduced balance so cash decides the refusal.
    const first = entryReport(instrument, last, Date.now(), 'PAPER_TRADE', 0.985);
    const second = entryReport(instrument, last, Date.now(), 'PAPER_TRADE', 0.985);
    await importSnapshot();
    const at = Date.now(), fill = { price: last, impactBps: 1, basis: 'BOOK' };
    // Both authorized against the same pre-entry state; the second is re-gated under the ledger lock after the first
    // booked, sees its position and is refused (INSUFFICIENT_CASH stays behind the gate as a backstop).
    const a = request(first, at, fill), b = request(second, at, fill);
    expect(await settle(query, a)).toMatchObject({ ok: true });
    expect(await settle(query, b)).toMatchObject({ ok: false, recorded: true, reason: expect.stringMatching(/^LAST_MOMENT_RISK_DENY: .*DUPLICATE_INSTRUMENT_POSITION/) });
    expect(await pgCash(query)).toBeGreaterThanOrEqual(0);
    expect(await query(`SELECT status FROM orders WHERE purpose='ENTRY' ORDER BY status`)).toEqual([{ status: 'FILLED' }, { status: 'REJECTED' }]);
    expect(await query(`SELECT 1 FROM positions`)).toHaveLength(1);
  });

  it('records execution refusals like SQLite (retry answers DUPLICATE) and returns admission conflicts without a row', async () => {
    await importSnapshot();
    const at = Date.now(), fill = { price: last, impactBps: 1, basis: 'BOOK' };
    const fresh = () => entryReport(instrument, last, at - 1);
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
    r = fresh(); await recordedRefusal(r, { ...request(r, at, fill), priceEntry: () => priced(instrument, { ...fill, price: r.stopLoss }) }, /^PRICE_THROUGH_STOP$/);
    r = fresh(); await recordedRefusal(r, { ...request(r, at, fill), priceEntry: () => ({ price: last, impactBps: 1, basis: 'QUOTE_BUFFERED' }) }, /^ENTRY_FILL_NOT_EXECUTABLE_BOOK$/);
    // The authorization's execution ceilings bind PostgreSQL bot entries exactly as entryExecutionDenial does in SQLite.
    r = fresh(); { const g = request(r, at, fill); await recordedRefusal(r, { ...g, authorization: { ...g.authorization, limitPrice: last * 0.999 } }, /^AUTHORIZATION_LIMIT_PRICE: fill /); }
    r = fresh(); { const g = request(r, at, fill); await recordedRefusal(r, { ...g, authorization: { ...g.authorization, maxCost: 1 } }, /^AUTHORIZATION_MAX_COST: cost /); }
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
    const first = await settle(query, request(r, at, fill)) as any; expect(first).toMatchObject({ ok: true });
    // An exact retry returns the committed receipt (no second booking); a changed request is a duplicate.
    expect(await settle(query, request(r, at, fill))).toEqual(first);
    expect(await query(`SELECT 1 FROM positions`)).toHaveLength(1);
    expect((await settle(query, { ...request(r, at, fill), report: { ...r, stopLoss: r.stopLoss * 0.99 } }) as any).reason)
      .toMatch(/^DUPLICATE: order .* already FILLED$/);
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

  it('refuses a decision whose stored evidence no longer verifies, like SQLite, and writes nothing', async () => {
    const report = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now(), pgRequest = request(report, at, { price: last, impactBps: 1, basis: 'BOOK' });
    // The stored decision row is altered after the decision was committed: neither store may book it.
    const altered = JSON.stringify({ ...JSON.parse(String(get<Row>('SELECT report FROM decisions WHERE id=?', report.id)!.report)), regime: 'RANGE' });
    run('UPDATE decisions SET report=? WHERE id=?', altered, report.id);
    await query('UPDATE decisions SET report=$1 WHERE id=$2', [altered, report.id]);
    const coid = `entry-${report.candidateId}`, journalRows = (await query('SELECT 1 FROM journal')).length;
    const sqlite = submitEntry(report, 'bot', at, fence) as any;
    expect(sqlite).toMatchObject({ ok: false, reason: 'DECISION_COMMITTED_EVIDENCE_UNVERIFIED' });
    expect(await settle(query, pgRequest)).toEqual({ ok: false, reason: sqlite.reason });
    expect(all('SELECT 1 FROM orders WHERE client_order_id=?', coid)).toHaveLength(0);
    expect(await query('SELECT 1 FROM orders WHERE client_order_id=$1', [coid])).toHaveLength(0);
    expect(await query('SELECT 1 FROM journal')).toHaveLength(journalRows);
  });

  it('journals a fill and a recorded refusal with the same kind, reference and summary as SQLite', async () => {
    const filled = entryReport(instrument, last), refused = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now(), fill = { price: last, impactBps: 1, basis: 'BOOK' };
    const since = Number(get<Row>('SELECT COALESCE(MAX(ts),0) AS ts FROM journal')!.ts);
    const pgSince = Number((await query('SELECT COALESCE(MAX(ts),0)::text AS ts FROM journal'))[0].ts);
    // Both PostgreSQL requests are authorized before SQLite books, as each store sees the same starting account.
    const fillGate = request(filled, at, fill), g = request(refused, at, fill);
    const sqliteFill = submitEntry(filled, 'bot', at, fence) as any;
    expect(sqliteFill).toMatchObject({ ok: true });
    // The same executable fill SQLite took, so the summaries (price, slippage) can be compared exactly.
    const payload = JSON.parse(get<{ detail: string }>(LAST_FILL)!.detail).payload;
    const pgFill = await settle(query, { ...fillGate, priceEntry: () => priced(instrument, { price: payload.price, impactBps: payload.impactBps, basis: 'BOOK' }) }) as any;
    expect(pgFill).toMatchObject({ ok: true });
    const expired = { ...refused, consensus: { ...refused.consensus, expiresAt: new Date(at - 1).toISOString() } } as DecisionReport;
    expect(submitEntry(expired, 'bot', at, fence)).toMatchObject({ ok: false });
    expect(await settle(query, { ...g, report: expired, authorization: { ...g.authorization, expiresAt: at + 60_000 } })).toMatchObject({ recorded: true });
    const shape = (rows: Row[], positionId: string) => rows.map(r => ({ kind: r.kind, summary: r.summary,
      ref: r.ref === positionId ? 'position' : r.ref, decisionId: r.detail == null ? null : JSON.parse(String(r.detail)).decisionId ?? null }));
    const sqliteRows = shape(all<Row>('SELECT kind, ref, summary, detail FROM journal WHERE ts>? AND kind IN (\'FILL\',\'ORDER\') ORDER BY kind', since), sqliteFill.positionId);
    const pgRows = shape(await query(`SELECT kind, ref, summary, detail FROM journal WHERE ts>$1 AND kind IN ('FILL','ORDER') ORDER BY kind`, [pgSince]), pgFill.positionId);
    expect(pgRows).toEqual(sqliteRows);
    expect(pgRows.map(r => r.kind)).toEqual(['FILL', 'ORDER']);
    expect(pgRows[0]).toMatchObject({ ref: 'position', decisionId: filled.id });
    expect(pgRows[1]).toMatchObject({ ref: refused.id });
  });

  it('applies the ceiling to real session bookings, owner control, a bound authorization and a BOOK-only fill', async () => {
    const other = seedInstrument('SOLUSDT', { seed: 4 }), next = seedInstrument('ADAUSDT', { seed: 5 });
    const first = entryReport(instrument, last), second = entryReport(next.inst.id, next.last);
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
    expect((await settle(query, request(second, at, { ...fill, price: next.last }, { authorization: await pgGateFor(second, at) })) as any).reason).toMatch(/^MANDATE_CAPITAL_CEILING: open [0-9.]+ \+ realized loss/);

    const third = entryReport(other.inst.id, other.last, at - 1);
    await query(`UPDATE brainos_sessions SET capital_ceiling=5000`);
    const good = request(third, at, { ...fill, price: other.last }, { authorization: await pgGateFor(third, at) });
    for (const bad of [{ ...good.authorization, decisionId: 'dec_other' }, { ...good.authorization, instrumentId: 'crypto:binance:BTCUSDT' },
      { ...good.authorization, expiresAt: at - 1 }, { ...good.authorization, qty: 0 }])
      expect(await settle(query, { ...good, authorization: bad })).toEqual({ ok: false, reason: 'ENTRY_AUTHORIZATION_UNBOUND_OR_EXPIRED' });
    for (const basis of ['QUOTE_BUFFERED', 'BOOK_PARTIAL']) {
      const fresh = entryReport(other.inst.id, other.last, at - 1);
      expect(await settle(query, { ...request(fresh, at, fill, { authorization: await pgGateFor(fresh, at) }),
        priceEntry: () => ({ price: other.last, impactBps: 1, basis }) }))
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

  it('refuses to book without the PostgreSQL gate re-run', async () => {
    const report = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now(), cash = await pgCash(query);
    const { riskGate: _omitted, ...ungated } = request(report, at, { price: last, impactBps: 1, basis: 'BOOK' });
    expect(await settle(query, ungated as unknown as PostgresEntryRequest)).toMatchObject({ ok: false, recorded: true,
      reason: 'RISK_GATE_REQUIRED: the PostgreSQL gate must re-run inside the booking unit' });
    expect(await pgCash(query)).toBe(cash);
    expect(await query(`SELECT 1 FROM positions`)).toHaveLength(0);
  });

  it('refuses to book or queue without the entry authority judged on PostgreSQL, writing nothing', async () => {
    const report = entryReport(instrument, last);
    await importSnapshot();
    const at = Date.now(), cash = await pgCash(query);
    const reason = 'STORE_AUTHORITY_REQUIRED: the entry authority must be judged on PostgreSQL inside the unit';
    const { storeAuthority: _omitted, ...unjudged } = request(report, at, { price: last, impactBps: 1, basis: 'BOOK' });
    expect(await settle(query, unjudged as unknown as PostgresEntryRequest)).toEqual({ ok: false, reason });
    expect(await settle(query, { ...unjudged, storeAuthority: {} } as unknown as PostgresEntryRequest)).toEqual({ ok: false, reason });
    expect(await pgCash(query)).toBe(cash);
    expect(await query(`SELECT 1 FROM positions`)).toHaveLength(0);
    expect(await query(`SELECT 1 FROM orders`)).toHaveLength(0);
    const approval = { ...report, decision: 'APPROVED_FOR_USER_CONFIRMATION' } as DecisionReport;
    expect(await approvals(query).queue({ fence, at, report: approval, admission: admission(approval) } as never)).toEqual({ ok: false, reason });
    expect(await query(`SELECT 1 FROM orders`)).toHaveLength(0);
  });

  it('runs the protection check online, and a caller cannot switch it off by claiming offline', async () => {
    const report = entryReport(instrument, last);
    await importSnapshot();
    // Without a protection checkpoint on this store, nothing can show the open positions are being watched.
    await query(`DELETE FROM brainos_lane_checkpoints WHERE lane='protection'`);
    const at = Date.now(), cash = await pgCash(query);
    const fill = { price: last, impactBps: 1, basis: 'BOOK' };
    const approval = { ...report, decision: 'APPROVED_FOR_USER_CONFIRMATION' } as DecisionReport;
    const refused = { ok: false, reason: 'SESSION_PROTECTION_UNVERIFIED' };
    const offlineConfig = config.offline;
    try {
      config.offline = false;
      expect(await settle(query, request(report, at, fill, { storeAuthority: { offline: false } }))).toEqual(refused);
      // With the runtime online, a request that claims offline is judged online all the same.
      expect(await settle(query, request(report, at, fill, { storeAuthority: { offline: true } }))).toEqual(refused);
      expect(await approvals(query).queue({ fence, at, report: approval, admission: admission(approval), storeAuthority: { offline: true } }))
        .toMatchObject({ ok: false });
      expect(await pgCash(query)).toBe(cash);
      expect(await query(`SELECT 1 FROM positions`)).toHaveLength(0);
      // Only an offline runtime skips it (the incumbent's rule): the same request then books.
      config.offline = true;
      expect(await settle(query, request(report, at, fill, { storeAuthority: { offline: true } }))).toMatchObject({ ok: true });
    } finally { config.offline = offlineConfig; }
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

  // ---- Owner approval lifecycle (oms.ts queueForApproval / decideApproval / expireApprovals) ----
  const approvals = (q: PgQuery) => new PostgresApprovals(new PostgresRehearsalSession(q, schema));
  const admission = (r: DecisionReport) => ({ scope: classifyEntryScope(r), strategyConfigVersion: strategyConfigVersion() });
  /** Run a SQLite OMS call at a pinned wall clock, so both stores write the same timestamps. */
  function sqliteAt<T>(at: number, fn: () => T): T {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(at);
    try { return fn(); } finally { spy.mockRestore(); }
  }
  const pendingFields = (o: Row) => ({ client_order_id: o.client_order_id, account: o.account, venue: o.venue, instrument: o.instrument, side: o.side,
    type: o.type, qty: num(o.qty), stop_price: num(o.stop_price), limit_price: num(o.limit_price), status: o.status, purpose: o.purpose, decision_id: o.decision_id,
    reject_reason: o.reject_reason, position_id: o.position_id, filled_qty: num(o.filled_qty), created_at: num(o.created_at) });
  const sqliteOrder = (coid: string) => pendingFields(get<Row>('SELECT * FROM orders WHERE client_order_id=?', coid)!);
  const pgOrder = async (coid: string) => pendingFields((await query('SELECT * FROM orders WHERE client_order_id=$1', [coid]))[0]);

  it('queues the same pending approval as SQLite and the owner executes that order into identical booked rows', async () => {
    const t0 = Date.now();
    const report = entryReport(instrument, last, t0, 'APPROVED_FOR_USER_CONFIRMATION');
    const stranger = entryReport(instrument, last, t0, 'APPROVED_FOR_USER_CONFIRMATION');
    await importSnapshot();
    const queuedAt = Date.now(), coid = `entry-${report.candidateId}`;
    // Gate outputs evaluated before anything is booked, as the incumbent runtime would supply them.
    const ownerGate = request(report, queuedAt, { price: last, impactBps: 1, basis: 'BOOK' });
    const strangerGate = request(stranger, queuedAt, { price: last, impactBps: 1, basis: 'BOOK' });
    const sqliteId = sqliteAt(queuedAt, () => queueForApproval(report, fence));
    expect(sqliteId).toBeTruthy();
    const queued = await approvals(query).queue({ fence, at: queuedAt, report, admission: admission(report) , storeAuthority: { offline: config.offline } });
    expect(queued).toMatchObject({ ok: true });
    expect(await pgOrder(coid)).toEqual(sqliteOrder(coid));
    expect(await approvals(query).queue({ fence, at: queuedAt, report, admission: admission(report) , storeAuthority: { offline: config.offline } }))
      .toEqual({ ok: false, reason: `DUPLICATE: order ${(queued as any).orderId} already PENDING_APPROVAL` });
    expect(await approvals(query).queue({ fence, at: queuedAt, report: entryReport(instrument, last, t0), admission: admission(report), storeAuthority: { offline: config.offline } }))
      .toEqual({ ok: false, reason: 'decision PAPER_TRADE does not request approval' });

    const execAt = Date.now();
    expect(sqliteAt(execAt, () => decideApproval(sqliteId!, true, fence))).toMatchObject({ ok: true });
    const payload = JSON.parse(get<{ detail: string }>(LAST_FILL)!.detail).payload;
    const owner = { ...ownerGate, at: execAt, priceEntry: () => priced(instrument, { price: payload.price, impactBps: payload.impactBps, basis: 'BOOK' }), actor: 'owner' as const };
    // Only the owner, with the stored decision, may execute the pending approval.
    expect(await settle(query, { ...owner, actor: 'bot' })).toEqual({ ok: false, reason: 'PENDING_APPROVAL_MISMATCH' });
    expect(await settle(query, { ...owner, report: { ...report, stopLoss: report.stopLoss * 0.99 } }))
      .toEqual({ ok: false, reason: 'PENDING_APPROVAL_MISMATCH' });
    expect(await settle(query, { ...strangerGate, at: execAt, actor: 'owner' }))
      .toEqual({ ok: false, reason: 'PENDING_APPROVAL_REQUIRED' });
    const settled = await settle(query, owner);
    expect(settled).toMatchObject({ ok: true, orderId: (queued as any).orderId });
    // Same owner and OMS audit actions as SQLite for the approval and its fill.
    const actions = (rows: Row[]) => rows.filter(r => r.actor === 'owner' || r.action === 'fill.recorded.v1').map(r => `${r.actor}:${r.action}`);
    expect(actions(await pgAudit(query) as Row[]).slice(-2)).toEqual(actions(all<Row>('SELECT actor, action FROM audit_log ORDER BY id')).slice(-2));
    expect(actions(await pgAudit(query) as Row[]).slice(-2)).toEqual(['owner:order.approve', 'oms:fill.recorded.v1']);
    expect(await postgresState(query, coid)).toEqual(sqliteState(coid));
    expect(await pgCash(query)).toBe(sqliteCash());
    expect(await query('SELECT 1 FROM orders WHERE client_order_id=$1', [coid])).toHaveLength(1);
    expect(await settle(query, owner)).toEqual(settled);
    expect((await settle(query, { ...owner, report: { ...report, stopLoss: report.stopLoss * 0.99 } }) as any).reason)
      .toMatch(/^DUPLICATE: order .* already FILLED$/);
    expect(verifyAuditChain(await pgAudit(query))).toMatchObject({ ok: true });
  });

  it('owner rejection, expiry and an owner execution refusal close pending approvals exactly like SQLite', async () => {
    const t0 = Date.now();
    const solo = seedInstrument('SOLUSDT', { seed: 4 });
    const [rejected, elapsed, missing, alive] = [0, 1, 2, 3].map(() => entryReport(instrument, last, t0, 'APPROVED_FOR_USER_CONFIRMATION'));
    const refused = entryReport(solo.inst.id, solo.last, t0, 'APPROVED_FOR_USER_CONFIRMATION');
    await importSnapshot();
    const queuedAt = Date.now();
    const elapsedGate = request(elapsed, queuedAt, { price: last, impactBps: 1, basis: 'BOOK' });
    const refusedGate = request(refused, queuedAt, { price: solo.last, impactBps: 1, basis: 'BOOK' });
    const ids: Record<string, string> = {};
    for (const r of [rejected, elapsed, missing, alive, refused]) {
      ids[r.candidateId] = sqliteAt(queuedAt, () => queueForApproval(r, fence))!;
      expect(await approvals(query).queue({ fence, at: queuedAt, report: r, admission: admission(r) , storeAuthority: { offline: config.offline } })).toMatchObject({ ok: true });
    }
    const cashBefore = await pgCash(query);
    const pgId = async (r: DecisionReport) => String((await query('SELECT id FROM orders WHERE client_order_id=$1', [`entry-${r.candidateId}`]))[0].id);

    // Owner rejection: CANCELLED with the same reason, audited in the same unit; a second rejection is refused.
    expect(decideApproval(ids[rejected.candidateId], false)).toEqual({ ok: true });
    const rejectedId = await pgId(rejected);
    expect(await approvals(query).ownerReject(rejectedId)).toEqual({ ok: true });
    const lastAudit = (await pgAudit(query)).at(-1)! as Row;
    expect({ actor: lastAudit.actor, action: lastAudit.action, detail: JSON.parse(String(lastAudit.detail)) })
      .toEqual({ actor: 'owner', action: 'order.reject', detail: { orderId: rejectedId } });
    expect(() => decideApproval(ids[rejected.candidateId], false)).toThrow(OmsError);
    expect(await approvals(query).ownerReject(rejectedId)).toEqual({ ok: false, reason: 'NOT_PENDING_APPROVAL: order is not pending approval' });

    // Expiry: an elapsed consensus window and a missing decision expire with SQLite's reasons; a valid approval stays.
    const pastReport = JSON.stringify({ ...elapsed, consensus: { ...elapsed.consensus, expiresAt: new Date(t0 - 1).toISOString() } });
    run('UPDATE decisions SET report=? WHERE id=?', pastReport, elapsed.id);
    await query('UPDATE decisions SET report=$1 WHERE id=$2', [pastReport, elapsed.id]);
    run('DELETE FROM decisions WHERE id=?', missing.id);
    await query('DELETE FROM decisions WHERE id=$1', [missing.id]);
    const expireAt = Date.now();
    sqliteAt(expireAt, () => expireApprovals(fence));
    const expired = await approvals(query).expire(fence, expireAt);
    expect(expired).toMatchObject({ ok: true });
    expect([...(expired as any).expired].sort()).toEqual([await pgId(elapsed), await pgId(missing)].sort());
    for (const r of [rejected, elapsed, missing, alive]) expect(await pgOrder(`entry-${r.candidateId}`)).toEqual(sqliteOrder(`entry-${r.candidateId}`));
    expect((await pgOrder(`entry-${alive.candidateId}`)).status).toBe('PENDING_APPROVAL');
    expect(await pgCash(query)).toBe(cashBefore);
    expect(await query('SELECT 1 FROM fills')).toHaveLength(0);
    expect(await approvals(query).expire(fence, Date.now() + 60_000)).toEqual({ ok: false, reason: 'ENTRY_CLOCK_UNVERIFIED' });
    expect((await settle(query, { ...elapsedGate, at: Date.now(), actor: 'owner' }) as any).reason)
      .toMatch(/^DUPLICATE: order .* already EXPIRED$/);

    // An owner execution refusal is recorded on the pending order itself (no second row); a retry answers DUPLICATE.
    const owner = { ...refusedGate, at: Date.now(), actor: 'owner' as const, priceEntry: () => ({ reason: 'BOOK_STALE' }) };
    expect(await settle(query, owner)).toEqual({ ok: false, reason: 'BOOK_STALE', recorded: true });
    expect(await query('SELECT status, reject_reason, qty FROM orders WHERE client_order_id=$1', [`entry-${refused.candidateId}`]))
      .toEqual([{ status: 'REJECTED', reject_reason: 'BOOK_STALE', qty: num(refused.positionSize?.qty ?? 0) }]);
    expect((await settle(query, owner) as any).reason).toMatch(/^DUPLICATE: order .* already REJECTED$/);
    expect(await query(`SELECT 1 FROM positions`)).toHaveLength(0);
    expect(verifyAuditChain(await pgAudit(query))).toMatchObject({ ok: true });
  });

  it('approval mode, a changed approval policy and an approval with execution evidence behave as in SQLite', async () => {
    const t0 = Date.now();
    // One pending approval per coin: the re-run gate refuses an entry while another approval waits on the same coin.
    const coins = [{ id: instrument, last }, ...(['SOLUSDT', 'ADAUSDT', 'XRPUSDT', 'DOGEUSDT'] as const)
      .map((symbol, i) => { const seeded = seedInstrument(symbol, { seed: 4 + i }); return { id: seeded.inst.id, last: seeded.last }; })];
    const [approved, changed, evidenced, tampered, pricey] = coins.map(c => entryReport(c.id, c.last, t0, 'APPROVED_FOR_USER_CONFIRMATION'));
    const bot = entryReport(instrument, last, t0);
    await importSnapshot();
    const at = Date.now(), fill = { price: last, impactBps: 1, basis: 'BOOK' };
    const at2 = (r: DecisionReport) => ({ ...fill, price: coins.find(c => c.id === r.instrumentId)!.last });
    const gates = { approved: request(approved, at, fill), changed: request(changed, at, at2(changed)), evidenced: request(evidenced, at, at2(evidenced)), bot: request(bot, at, fill) };
    const tamperedGate = request(tampered, at, at2(tampered)), priceyGate = request(pricey, at, at2(pricey));
    // APPROVAL mode: approvals queue and the owner executes; automatic entries are halted and write nothing.
    const control = String((await query(`SELECT value FROM settings WHERE key='control'`))[0].value);
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [JSON.stringify({ ...JSON.parse(control), mode: 'APPROVAL' })]);
    for (const r of [approved, changed, evidenced]) expect(await approvals(query).queue({ fence, at, report: r, admission: admission(r) , storeAuthority: { offline: config.offline } })).toMatchObject({ ok: true });
    expect(await settle(query, gates.bot)).toEqual({ ok: false, reason: 'SESSION_OWNER_ENTRY_HALT' });
    expect(await query('SELECT 1 FROM orders WHERE client_order_id=$1', [`entry-${bot.candidateId}`])).toHaveLength(0);
    expect(await settle(query, { ...gates.approved, at: Date.now(), actor: 'owner' })).toMatchObject({ ok: true });

    // The owner approved under another policy version: recorded on the pending order, as SQLite does.
    // As SQLite's acceptPolicy: a new policy version is accepted (and the session mandate follows it) after the
    // approval was queued, so the stored, verified approval no longer matches the current policy.
    const current = (await query('SELECT version::text AS version, policy FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0];
    const next = Number(current.version) + 1;
    await query(`INSERT INTO risk_policy_versions(version, policy, created_at, accepted_by) VALUES($1,$2,$3,'owner')`, [next, current.policy, Date.now()]);
    await query('UPDATE brainos_sessions SET risk_policy_version=$1', [next]);
    expect(await settle(query, { ...gates.changed, at: Date.now(), actor: 'owner' }))
      .toEqual({ ok: false, reason: 'APPROVAL_POLICY_VERSION_CHANGED: re-evaluate under the current risk policy', recorded: true });
    expect((await pgOrder(`entry-${changed.candidateId}`)).status).toBe('REJECTED');
    // Back to the policy the remaining approvals were queued under.
    await query('DELETE FROM risk_policy_versions WHERE version=$1', [next]);
    await query('UPDATE brainos_sessions SET risk_policy_version=$1', [next - 1]);

    // The approval's recorded ceilings bind execution (PR #147): a tampered pending quantity is refused without a
    // row change, and a fill above the approved limit price is recorded as a refusal on the pending order.
    for (const r of [tampered, pricey]) expect(await approvals(query).queue({ fence, at, report: r, admission: admission(r) , storeAuthority: { offline: config.offline } })).toMatchObject({ ok: true });
    const pendingQty = Number((await query('SELECT qty FROM orders WHERE client_order_id=$1', [`entry-${tampered.candidateId}`]))[0].qty);
    expect(pendingQty).toBeGreaterThan(0);
    expect(Number((await query('SELECT limit_price FROM orders WHERE client_order_id=$1', [`entry-${tampered.candidateId}`]))[0].limit_price)).toBeGreaterThan(0);
    await query('UPDATE orders SET qty=$1 WHERE client_order_id=$2', [pendingQty * 2, `entry-${tampered.candidateId}`]);
    const tamperedOut = await settle(query, { ...tamperedGate, at: Date.now(), actor: 'owner' });
    expect(tamperedOut)
      .toEqual({ ok: false, reason: 'APPROVAL_BOUNDS_UNVERIFIED: re-evaluate before approving this entry' });
    expect((await pgOrder(`entry-${tampered.candidateId}`)).status).toBe('PENDING_APPROVAL');
    const limit = Number((await query('SELECT limit_price FROM orders WHERE client_order_id=$1', [`entry-${pricey.candidateId}`]))[0].limit_price);
    const priceyAt = Date.now();
    expect(await settle(query, { ...priceyGate, at: priceyAt, actor: 'owner', authorization: await pgGateFor(pricey, priceyAt),
      priceEntry: () => priced(pricey.instrumentId, { price: limit * 1.01, impactBps: 1, basis: 'BOOK' }) }))
      .toEqual({ ok: false, reason: 'APPROVAL_PRICE_EXCEEDED: re-evaluate before approving a higher entry price', recorded: true });
    expect((await pgOrder(`entry-${pricey.candidateId}`)).status).toBe('REJECTED');

    // A pending approval that carries execution evidence is never closed: it stays for reconciliation.
    await query(`UPDATE orders SET filled_qty=1 WHERE client_order_id=$1`, [`entry-${evidenced.candidateId}`]);
    const evidencedId = String((await query('SELECT id FROM orders WHERE client_order_id=$1', [`entry-${evidenced.candidateId}`]))[0].id);
    expect(await approvals(query).ownerReject(evidencedId)).toEqual({ ok: false, reason: 'ORDER_STATE_CHANGED: entry is no longer pending approval' });
    await query('DELETE FROM decisions WHERE id=$1', [evidenced.id]);
    expect(await approvals(query).expire(fence, Date.now())).toEqual({ ok: true, expired: [] });
    expect((await pgOrder(`entry-${evidenced.candidateId}`)).status).toBe('PENDING_APPROVAL');
    expect(verifyAuditChain(await pgAudit(query))).toMatchObject({ ok: true });
  });

  // Codex V1: independently challenge the F1 owner-approval path at its actual SQL write boundaries.
  async function approvalFinancialSnapshot() {
    return {
      orders: await query('SELECT * FROM orders ORDER BY id'), fills: await query('SELECT * FROM fills ORDER BY id'),
      positions: await query('SELECT * FROM positions ORDER BY id'), ledger: await query('SELECT * FROM ledger_entries ORDER BY id'),
      audit: await pgAudit(query), cash: await pgCash(query),
    };
  }

  it('rolls back the entire approved entry after its final audit insert fails, then settles it exactly once', async () => {
    const report = entryReport(instrument, last, Date.now(), 'APPROVED_FOR_USER_CONFIRMATION');
    await importSnapshot();
    const at = Date.now(), owner = request(report, at, { price: last, impactBps: 1, basis: 'BOOK' }, { actor: 'owner' });
    const queued = await approvals(query).queue({ fence, at, report, admission: admission(report) , storeAuthority: { offline: config.offline } });
    if (!queued.ok) throw new Error(queued.reason);
    const before = await approvalFinancialSnapshot();
    // Throw after the fill event itself has been inserted, i.e. every financial write AND both audits exist
    // inside the transaction. A rollback must restore the exact original pending order and the audit chain.
    const failAfterFillAudit: PgQuery = async (sql, params) => {
      const rows = await query(sql, params);
      if (/^INSERT INTO audit_log/.test(sql) && params?.[2] === 'fill.recorded.v1') throw new Error('injected failure after fill audit');
      return rows;
    };
    await expect(settle(failAfterFillAudit, owner)).rejects.toThrow('injected failure after fill audit');
    expect(await approvalFinancialSnapshot()).toEqual(before);
    expect(verifyAuditChain(await pgAudit(query))).toMatchObject({ ok: true });

    const settled = await settle(query, { ...owner, at: Date.now() });
    expect(settled).toMatchObject({ ok: true, orderId: queued.orderId });
    const committed = await approvalFinancialSnapshot();
    expect(committed.orders).toHaveLength(before.orders.length + 1); // only a protective stop is new
    expect(committed.positions).toHaveLength(before.positions.length + 1);
    expect(committed.fills).toHaveLength(before.fills.length + 1);
    expect(committed.ledger).toHaveLength(before.ledger.length + 2);
    expect((committed.audit as Row[]).slice(before.audit.length).map(r => r.action)).toEqual(['order.approve', 'fill.recorded.v1']);
    expect(await settle(query, { ...owner, at: Date.now() })).toEqual(settled);
    expect(await approvalFinancialSnapshot()).toEqual(committed);
    expect(verifyAuditChain(committed.audit)).toMatchObject({ ok: true });
  });

  it('poisons an approval session after a lost commit acknowledgement without replaying its financial writes', async () => {
    const report = entryReport(instrument, last, Date.now(), 'APPROVED_FOR_USER_CONFIRMATION');
    await importSnapshot();
    const at = Date.now(), owner = request(report, at, { price: last, impactBps: 1, basis: 'BOOK' }, { actor: 'owner' });
    const queued = await approvals(query).queue({ fence, at, report, admission: admission(report) , storeAuthority: { offline: config.offline } });
    if (!queued.ok) throw new Error(queued.reason);
    const before = await approvalFinancialSnapshot();
    let commits = 0;
    const lostAck: PgQuery = async (sql, params) => {
      const rows = await query(sql, params);
      if (sql === 'COMMIT') { commits++; throw new Error('injected lost acknowledgement after approval commit'); }
      return rows;
    };
    await expect(settle(lostAck, owner)).rejects.toThrow(/transaction outcome unconfirmed/);
    // A second adapter using the same query function must share its poisoned connection guard.
    await expect(settle(lostAck, owner)).rejects.toThrow(/session outcome unconfirmed/);
    await expect(approvals(lostAck).ownerReject(queued.orderId)).rejects.toThrow(/session outcome unconfirmed/);
    expect(commits).toBe(1);

    // PGlite is an embedded test database: the original query observes the committed state directly.
    // This models acknowledgement loss, not a real network disconnect/reconnect.
    const committed = await approvalFinancialSnapshot();
    expect(committed.orders).toHaveLength(before.orders.length + 1);
    expect(committed.orders.find(r => r.id === queued.orderId)).toMatchObject({ status: 'FILLED' });
    expect(committed.positions).toHaveLength(before.positions.length + 1);
    expect(committed.fills).toHaveLength(before.fills.length + 1);
    expect(committed.ledger).toHaveLength(before.ledger.length + 2);
    expect(committed.cash).toBeLessThan(before.cash);
    expect((committed.audit as Row[]).slice(before.audit.length).map(r => r.action)).toEqual(['order.approve', 'fill.recorded.v1']);
    expect(await settle(query, { ...owner, at: Date.now() })).toEqual({ ok: true, orderId: queued.orderId,
      positionId: committed.positions.at(-1)?.id, costUnits: before.cash - committed.cash });
    expect(await approvalFinancialSnapshot()).toEqual(committed);
    expect(verifyAuditChain(committed.audit)).toMatchObject({ ok: true });
  });

  it('fails closed when an apparently unfilled pending approval already has an execution fill', async () => {
    const report = entryReport(instrument, last, Date.now(), 'APPROVED_FOR_USER_CONFIRMATION');
    await importSnapshot();
    const at = Date.now(), owner = request(report, at, { price: last, impactBps: 1, basis: 'BOOK' }, { actor: 'owner' });
    const queued = await approvals(query).queue({ fence, at, report, admission: admission(report) , storeAuthority: { offline: config.offline } });
    if (!queued.ok) throw new Error(queued.reason);
    // Individual order summary columns still look unfilled; only the fill table carries execution evidence.
    await query(`INSERT INTO fills(id,order_id,qty,price,fee,liquidity,ts) VALUES($1,$2,$3,$4,$5,'TAKER',$6)`,
      ['fil_existing_approval', queued.orderId, 0.001, last, last * 0.001 * 0.001, at]);
    const before = await approvalFinancialSnapshot();
    expect(before.orders.find(r => r.id === queued.orderId)).toMatchObject({ status: 'PENDING_APPROVAL', filled_qty: 0, position_id: null });
    await expect(settle(query, { ...owner, at: Date.now() })).rejects.toThrow(/ORDER_STATE_CHANGED/);
    expect(await approvalFinancialSnapshot()).toEqual(before);
    expect(verifyAuditChain(before.audit)).toMatchObject({ ok: true });
  });

  it('refuses decision evidence created after the execution time, as the SQLite session admission does', async () => {
    await importSnapshot();
    const at = Date.now();
    const report = entryReport(instrument, last, at - 1);
    const late = { ...report, createdAt: new Date(at + 1_000).toISOString() } as DecisionReport;
    expect(await settle(query, { ...request(report, at, { price: last, impactBps: 1, basis: 'BOOK' }), report: late })).toEqual({ ok: false, reason: 'ENTRY_EVIDENCE_OUTSIDE_SESSION' });
    expect(await query(`SELECT 1 FROM orders WHERE client_order_id=$1`, [`entry-${late.candidateId}`])).toHaveLength(0);
  });
});
