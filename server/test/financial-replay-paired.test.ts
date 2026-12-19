// F2 / PHOENIX PH07 prerequisite: replay one PAPER lifecycle on the incumbent SQLite OMS and on the PostgreSQL rehearsal
// from the same verified snapshot, and require identical financial end states: a filled entry, a recorded rejection, a
// committed-entry retry, a partial exit, a stale exit retry, and a closing exit whose COMMIT acknowledgement is lost.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { setupOwner } from '../src/api/auth.js';
import { config } from '../src/config.js';
import { verifyAuditChain } from '../src/core/audit.js';
import { updateControl } from '../src/core/mode.js';
import { all, closeDb, get, run } from '../src/db/db.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { issueEntryAuthorization } from '../src/exec/authorization.js';
import { executeExit, submitEntry } from '../src/exec/oms.js';
import { PostgresEntrySettlement, PostgresExitSettlement, type PostgresEntryRequest, type PostgresExitRequest } from '../src/exec/postgresSettlement.js';
import { bookFreshForExecution, walkBook } from '../src/market/quality.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { openPaperSpotSession } from '../src/ops/durableSession.js';
import { resolveFinancialWriter } from '../src/ops/financialWriter.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { classifyEntryScope, strategyConfigVersion } from '../src/ops/tradingMandate.js';
import { reconcile } from '../src/portfolio/calendar.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { PostgresPaperReconciliation } from '../src/portfolio/postgresReconciliation.js';
import { evaluateRisk } from '../src/risk/gate.js';
import { storageStatus } from '../src/ops/storage.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';

const key = Buffer.alloc(32, 81);
const evidence = Buffer.alloc(32, 83);
const schema = 'mia_rehearsal_replay';
const FEE_RATE = DEFAULT_POLICY.feeRate;

function entryReport(id: string, last: number, createdAt: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date(createdAt).toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-replay',
    asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}
function authorization(report: DecisionReport, at: number): PostgresEntryRequest['authorization'] {
  const fresh = evaluateRisk({ instrumentId: report.instrumentId, strategyId: report.strategy.id, strategyVersion: report.strategy.version,
    side: 'buy', entryPrice: report.entryRef, stopPrice: report.stopLoss, idempotencyKey: `entry-${report.candidateId}`, traceId: report.traceId }, at);
  const issued = issueEntryAuthorization(fresh, { account: PAPER_ACCOUNT, instrumentId: report.instrumentId, decisionId: report.id,
    actor: 'bot', mode: 'PAPER', issuedAt: at, expiresAt: Date.parse(report.consensus.expiresAt) });
  if ('reason' in issued || !fresh.sizing) throw new Error('fixture authorization refused');
  return { decisionId: report.id, instrumentId: report.instrumentId, expiresAt: Date.parse(report.consensus.expiresAt), qty: issued.authorization.qty,
    policyVersion: fresh.policyVersion!, sizing: fresh.sizing, limitPrice: issued.authorization.limitPrice, maxCost: issued.authorization.maxCost };
}

type Row = Record<string, unknown>;
const num = (v: unknown) => (v == null ? null : Number(v));
/**
 * The whole financial state, keyed by decision rather than by store-generated ids: per decision its entry order (or
 * recorded rejection), position, protective stop, exit orders in sequence, their fills and ledger rows. Rejection
 * timestamps come from each store's own clock and are left out.
 */
function financialState(rows: { orders: Row[]; fills: Row[]; positions: Row[]; ledger: Row[] }) {
  const byOrder = (id: unknown) => ({
    fills: rows.fills.filter(f => f.order_id === id).map(f => ({ qty: num(f.qty), price: num(f.price), fee: num(f.fee), liquidity: f.liquidity, ts: num(f.ts) })),
    ledger: rows.ledger.filter(l => l.ref === id).map(l => ({ kind: l.kind, amount: num(l.amount), amount_units: num(l.amount_units), note: l.note, ts: num(l.ts) }))
      .sort((a, b) => String(a.kind).localeCompare(String(b.kind))),
  });
  const order = (o: Row) => ({ client_order_id: String(o.client_order_id).replace(String(o.position_id), '<position>'), side: o.side, type: o.type,
    qty: num(o.qty), status: o.status, purpose: o.purpose, filled_qty: num(o.filled_qty), avg_price: num(o.avg_price), fees: num(o.fees),
    stop_price: num(o.stop_price), reject_reason: o.reject_reason, ...(o.status === 'REJECTED' ? {} : { created_at: num(o.created_at), updated_at: num(o.updated_at) }),
    ...byOrder(o.id) });
  const decisions = [...new Set(rows.orders.filter(o => o.purpose === 'ENTRY').map(o => String(o.decision_id)))].sort();
  return decisions.map(decisionId => {
    const entry = rows.orders.find(o => o.purpose === 'ENTRY' && o.decision_id === decisionId)!;
    const position = rows.positions.find(p => p.id === entry.position_id);
    const related = position ? rows.orders.filter(o => o.position_id === position.id && o.id !== entry.id)
      .sort((a, b) => String(a.client_order_id).localeCompare(String(b.client_order_id))) : [];
    return { decisionId, entry: order(entry), related: related.map(order), position: position && {
      instrument: position.instrument, qty: num(position.qty), entry_price: num(position.entry_price), stop_price: num(position.stop_price),
      status: position.status, opened_at: num(position.opened_at), closed_at: num(position.closed_at), exit_price: num(position.exit_price),
      exit_reason: position.exit_reason, realized_pnl: num(position.realized_pnl), fees: num(position.fees), planned_risk: num(position.planned_risk),
      targets: JSON.parse(String(position.targets)) } };
  });
}
const sqliteRows = () => ({ orders: all<Row>('SELECT * FROM orders'), fills: all<Row>('SELECT * FROM fills'),
  positions: all<Row>('SELECT * FROM positions'), ledger: all<Row>('SELECT * FROM ledger_entries') });
const sqliteCash = () => Number(get<{ s: number }>('SELECT SUM(amount_units) s FROM ledger_entries WHERE account=?', PAPER_ACCOUNT)!.s);

describe('F2 paired replay: one PAPER lifecycle ends identically on SQLite and PostgreSQL', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence, instrument: string, last: number;
  let other: { id: string; last: number };
  const offline = config.offline;
  beforeEach(async () => {
    freshDb(); market.reset();
    ({ inst: { id: instrument }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    { const sol = seedInstrument('SOLUSDT', { seed: 4 }); other = { id: sol.inst.id, last: sol.last }; }
    setupOwner('paired replay fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'pg-replay-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    const monitorAt = Number(laneCheckpoint('protection')!.finished_at), now = Date.now();
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    try {
      config.offline = false;
      expect(openPaperSpotSession({ running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now,
        lastMonitorAt: monitorAt, monitorFailing: false }, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' });
    } finally { config.offline = offline; }
    root = mkdtempSync(join(tmpdir(), 'mia-replay-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined; config.offline = offline; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  /** The last fill the SQLite OMS priced from the live book, replayed so both stores settle the same execution. */
  const sqliteFill = () => {
    const payload = JSON.parse(get<{ detail: string }>(`SELECT detail FROM audit_log WHERE action='fill.recorded.v1' ORDER BY id DESC LIMIT 1`)!.detail).payload;
    return { price: payload.price as number, impactBps: payload.impactBps as number, basis: 'BOOK' };
  };
  const entryRequest = (report: DecisionReport, at: number, fill: { price: number; impactBps: number; basis: string },
    auth = authorization(report, at)): PostgresEntryRequest => ({
    fence, at, report, actor: 'bot', authorization: auth, storeAuthority: { offline: config.offline },
    admission: { scope: classifyEntryScope(report), strategyConfigVersion: strategyConfigVersion() },
    priceEntry: () => ({ ...fill, bookAt: market.deep.get(report.instrumentId)!.book!.ts }),
    riskGate: { storage: storageStatus },
  });
  const pgPosition = async (decisionId: string) => (await query(`SELECT id, qty FROM positions WHERE decision_id=$1`, [decisionId]))[0];
  const exitRequest = (positionId: string, wantQty: number, expectedQty: number, at: number, fill: { price: number; impactBps: number; basis: string } | null,
    reason: string): PostgresExitRequest => ({ positionId, wantQty, expectedQty, reason, feeRate: FEE_RATE, fence, at, priceExit: () => fill,
    lot: { stepSize: market.instruments.get(instrument)!.stepSize, minQty: market.instruments.get(instrument)!.minQty } });

  it('replays entry, rejection, retries, partial exit and a lost-ACK close to the same orders, fills, positions and ledger', async () => {
    const t0 = Date.now();
    const filled = entryReport(instrument, last, t0 - 1), refused = entryReport(other.id, other.last, t0 - 1);
    await importSnapshot();
    const session = new PostgresRehearsalSession(query, schema);
    const entries = new PostgresEntrySettlement(session), exits = new PostgresExitSettlement(session);
    // Gate outputs are taken before either store books anything, as the incumbent runtime evaluates them pre-fill.
    const filledAuth = authorization(filled, t0);
    const refusedRequest = (): PostgresEntryRequest => ({ ...entryRequest(refused, t0, { price: other.last, impactBps: 0, basis: 'BOOK' }),
      // Priced by the same depth walk the SQLite OMS uses, so the recorded refusal names the same entry cost.
      priceEntry: (qty, at) => {
        const book = market.deep.get(refused.instrumentId)!.book!, fill = walkBook(book, 'buy', qty);
        return fill?.filledFully && bookFreshForExecution(book, at)
          ? { price: fill.avgPrice, impactBps: fill.impactBps, basis: 'BOOK', bookAt: book.ts } : { reason: 'FIXTURE_BOOK_NOT_EXECUTABLE' };
      } });
    const filledRequest = () => ({ ...entryRequest(filled, t0, sqliteFill(), filledAuth) });

    // 1. A filled entry.
    expect(submitEntry(filled, 'bot', t0, fence)).toMatchObject({ ok: true });
    expect(await entries.settle(filledRequest())).toMatchObject({ ok: true });

    // 2. A recorded rejection: the session capital ceiling refuses an entry on a second instrument in both stores.
    run('UPDATE brainos_sessions SET capital_ceiling=1');
    await query('UPDATE brainos_sessions SET capital_ceiling=1');
    // Its gate output is read on the state both stores now share (one open ETH position), before either refuses it.
    const refusal = refusedRequest();
    const sqliteRefusal = submitEntry(refused, 'bot', t0, fence);
    const pgRefusal = await entries.settle(refusal);
    expect(sqliteRefusal).toMatchObject({ ok: false, reason: expect.stringMatching(/^MANDATE_CAPITAL_CEILING/) });
    expect(pgRefusal).toMatchObject({ ok: false, recorded: true, reason: expect.stringMatching(/^MANDATE_CAPITAL_CEILING/) });
    run('UPDATE brainos_sessions SET capital_ceiling=5000');
    await query('UPDATE brainos_sessions SET capital_ceiling=5000');

    // 3. Retries write nothing: the rejected candidate answers DUPLICATE in both; the filled one is recovered in PostgreSQL.
    expect((submitEntry(refused, 'bot', t0, fence) as { reason?: string }).reason).toMatch(/^DUPLICATE/);
    expect((await entries.settle(refusal) as { reason?: string }).reason).toMatch(/^DUPLICATE/);
    expect((submitEntry(filled, 'bot', t0, fence) as { reason?: string }).reason).toMatch(/^DUPLICATE/);
    const filledPg = await pgPosition(filled.id);
    expect(await entries.settle(filledRequest())).toMatchObject({ ok: true, positionId: filledPg.id });

    // 4. A partial exit, then a stale retry of it (the observed quantity changed): nothing more is sold.
    const openQty = openPositions()[0].qty, half = openQty / 2, t1 = t0 + 1;
    expect(executeExit(openPositions()[0].id, half, 'TP1', FEE_RATE, t1)).toMatchObject({ closed: false });
    expect(await exits.settle(exitRequest(String(filledPg.id), half, openQty, t1, sqliteFill(), 'TP1'))).toMatchObject({ closed: false });
    expect(await exits.settle(exitRequest(String(filledPg.id), half, openQty, t1, sqliteFill(), 'TP1'))).toBeNull();

    // 5. The closing exit commits but its acknowledgement is lost. A fresh session reconciles instead of resending.
    const rest = openPositions()[0].qty, t2 = t0 + 2;
    expect(executeExit(openPositions()[0].id, rest, 'TP2', FEE_RATE, t2)).toMatchObject({ closed: true });
    const lostAck: PgQuery = async (sql, params) => { const rows = await query(sql, params); if (sql === 'COMMIT') throw new Error('lost ack'); return rows; };
    const close = exitRequest(String(filledPg.id), rest, rest, t2, sqliteFill(), 'TP2');
    await expect(new PostgresExitSettlement(new PostgresRehearsalSession(lostAck, schema)).settle(close)).rejects.toThrow(/outcome unconfirmed/);
    expect(await exits.settle(close)).toBeNull();

    // The two stores now agree on every financial row, on exact cash, and on reconciliation.
    const pgRows = { orders: await query('SELECT * FROM orders'), fills: await query('SELECT * FROM fills'),
      positions: await query('SELECT * FROM positions'), ledger: await query('SELECT * FROM ledger_entries') };
    expect(financialState(pgRows)).toEqual(financialState(sqliteRows()));
    expect(financialState(pgRows)).toHaveLength(2);
    expect(Number((await query(`SELECT SUM(amount_units)::text AS s FROM ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].s)).toBe(sqliteCash());
    // Exact facts must agree; the floating-point sum of REAL flows may differ in its last bits by summation order.
    const { cash, closedPositions, mismatchedClosedPositions, orphanPrincipalEntries, unitsDivergence } = reconcile();
    expect(await new PostgresPaperReconciliation(session).check()).toMatchObject({ ok: true, unresolvedOrders: 0, missingProtection: 0,
      fillEvidenceMismatches: 0, ledger: { ok: true, cash, closedPositions, mismatchedClosedPositions, orphanPrincipalEntries, unitsDivergence } });
    expect(verifyAuditChain(await query('SELECT id::int AS id, ts::text AS ts, actor, action, detail, prev_hash, hash FROM audit_log ORDER BY id')
      .then(rows => rows.map(r => ({ ...r, ts: Number(r.ts) }))))).toMatchObject({ ok: true });
  }, 60_000);

  it('re-runs the canonical risk gate on PostgreSQL inside the booking unit', async () => {
    const t0 = Date.now();
    const report = entryReport(instrument, last, t0 - 1);
    await importSnapshot();
    const entries = new PostgresEntrySettlement(new PostgresRehearsalSession(query, schema));
    const gated = (auth = authorization(report, t0)): PostgresEntryRequest => ({ ...entryRequest(report, t0, { price: last, impactBps: 0, basis: 'BOOK' }, auth),
      riskGate: { storage: storageStatus } });
    const pgCount = async (sql: string) => Number((await query(sql))[0].n);

    // An authorization wider than the PostgreSQL gate allows is refused and recorded, and nothing is booked.
    const wide = authorization(report, t0);
    expect(await entries.settle(gated({ ...wide, qty: wide.qty * 2 }))).toMatchObject({ ok: false, recorded: true,
      reason: expect.stringMatching(/^AUTHORIZATION_EXCEEDS_POSTGRES_GATE/) });
    expect(await pgCount(`SELECT COUNT(*)::int AS n FROM positions`)).toBe(0);
    await query(`DELETE FROM orders WHERE client_order_id=$1`, [`entry-${report.candidateId}`]);

    // A failed runtime integrity record that exists only in PostgreSQL is not part of the unit's own admission: only
    // the gate, reading PostgreSQL under the unit's locks, refuses it.
    const integrity = String((await query(`SELECT value FROM settings WHERE key='ops.runtimeIntegrity'`))[0].value);
    await query(`UPDATE settings SET value=$1 WHERE key='ops.runtimeIntegrity'`, [JSON.stringify({ ...JSON.parse(integrity), ok: false })]);
    expect(await entries.settle(gated())).toMatchObject({ ok: false, recorded: true, reason: expect.stringMatching(/^LAST_MOMENT_RISK_DENY: .*INTEGRITY/) });
    expect(await pgCount(`SELECT COUNT(*)::int AS n FROM positions`)).toBe(0);
    await query(`UPDATE settings SET value=$1 WHERE key='ops.runtimeIntegrity'`, [integrity]);
    await query(`DELETE FROM orders WHERE client_order_id=$1`, [`entry-${report.candidateId}`]);

    // With the gate allowing it, the entry books exactly as without the re-check, and the unit keeps its locks and
    // transaction: the gate's savepoint is rolled back, so its statement timeout does not outlive it.
    expect(await entries.settle(gated())).toMatchObject({ ok: true });
    expect(await pgCount(`SELECT COUNT(*)::int AS n FROM positions WHERE status='OPEN'`)).toBe(1);
  });

  it('keeps SQLite as the only authorized financial writer', () => {
    expect(config.financialWriter).toBe('sqlite');
    expect(resolveFinancialWriter(undefined)).toBe('sqlite');
    expect(resolveFinancialWriter(' SQLite ')).toBe('sqlite');
    expect(() => resolveFinancialWriter('postgres')).toThrow(/not authorized/);
    expect(() => resolveFinancialWriter('postgresql')).toThrow(/not authorized/);
    expect(() => resolveFinancialWriter('both')).toThrow(/only authorized financial writer/);
  });
});
