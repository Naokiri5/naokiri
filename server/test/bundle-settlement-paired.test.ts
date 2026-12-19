// PHOENIX PH04 (F1): the PostgreSQL rehearsal bundle must book exactly what the incumbent SQLite OMS books for the same
// verified snapshot and the same gate outputs, and must roll every leg back together.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { setupOwner } from '../src/api/auth.js';
import { config } from '../src/config.js';
import { verifyAuditChain } from '../src/core/audit.js';
import { updateControl } from '../src/core/mode.js';
import { all, closeDb, get } from '../src/db/db.js';
import { decide, type DecisionReport } from '../src/decision/engine.js';
import { budgetUnits } from '../src/choice/bundlePlanner.js';
import { recordOpportunity } from '../src/ditas/memory.js';
import { issueEntryAuthorization } from '../src/exec/authorization.js';
import { paperSettlementCursor } from '../src/exec/fillEvents.js';
import { submitPaperBundle } from '../src/exec/oms.js';
import { PostgresBundleSettlement, type PostgresBundleLeg, type PostgresBundleRequest } from '../src/exec/postgresBundle.js';
import { bookFreshForExecution, walkBook } from '../src/market/quality.js';
import { ScanLedger } from '../src/market/scanLedger.js';
import { buildContext } from '../src/market/scanner.js';
import { market } from '../src/market/store.js';
import { freezeWorkerContext } from '../src/market/workerContext.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { openPaperSpotSession } from '../src/ops/durableSession.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { storageStatus } from '../src/ops/storage.js';
import { classifyEntryScope, strategyConfigVersion } from '../src/ops/tradingMandate.js';
import { reconcile } from '../src/portfolio/calendar.js';
import { cashBalance, ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { fromUnits, toUnits } from '../src/portfolio/money.js';
import { PostgresPaperReconciliation } from '../src/portfolio/postgresReconciliation.js';
import { commitConsensus } from '../src/qci/committedEvidence.js';
import { runConsensus } from '../src/qci/coordinator.js';
import { evaluateRisk, type RiskDecision } from '../src/risk/gate.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import type { Candidate } from '../src/workers/types.js';

const key = Buffer.alloc(32, 61);
const evidence = Buffer.alloc(32, 63);
const schema = 'mia_rehearsal_bundle_pg';

/** A real scanner -> QCI -> decision PAPER_TRADE for one instrument, bound to its current 1h scan checkpoint. */
async function eligibleDecision(asset: ReturnType<typeof seedInstrument>, now: number) {
  const { inst, last } = asset;
  const candidate: Candidate = {
    id: `bundle-pg-${inst.symbol}`, traceId: `bundle-pg-trace-${inst.symbol}`, eventId: `bundle-pg-event-${inst.symbol}`,
    instrumentId: inst.id, symbol: inst.symbol, base: inst.base, market: 'crypto', venue: 'binance',
    strategyId: 'trend_pullback', strategyVersion: '1.0.0', interval: '1h', regime: 'TREND_UP', createdAt: now,
    signal: { direction: 'long', entryRef: last, stop: last * 0.95, targets: [{ r: 2, fraction: 1 }],
      maxHoldBars: 48, trailAfterR: 1, trigger: 'fixture entry', invalidation: 'stop hit', reasons: ['fixture signal'] },
  };
  const captured = buildContext(candidate);
  const proposal = recordOpportunity({ kind: 'PROPOSAL', instrumentId: inst.id, strategyId: candidate.strategyId,
    dedupeKey: 'proposal:' + candidate.id, reason: 'synthetic fixture proposal', candidate, ctx: captured });
  const context = freezeWorkerContext({ ...captured, memorySnapshotId: proposal.snapshotId! });
  const observed = await runConsensus(context);
  const favorable = { ...observed, state: 'STRONG_CONSENSUS' as const, expires_at: new Date(now + 60_000).toISOString(),
    weighted_opposition: 0, domains: observed.domains.map(d => ({ ...d, score: 1, support: 1, oppose: 0, abstain: 0 })),
    consensus_id: observed.consensus_id + '_fixture' };
  favorable.commit_receipt = commitConsensus(favorable, []);
  const candle = market.deep.get(inst.id)!.engines['1h'].last!.t;
  const checkpoint = new ScanLedger().checkpoint(`${inst.id}:trend_pullback:${candle}`, paperSettlementCursor(), now + 60_000);
  const report = decide(candidate, context, favorable, { trades: 100, expectancyR: 0.2 }, 0, undefined, checkpoint);
  expect(report).toMatchObject({ decision: 'PAPER_TRADE', risk: { decision: 'ALLOW' } });
  return report;
}

const gate = (report: DecisionReport, at: number, reduction?: { maxCost: number; maxLoss: number }) => evaluateRisk({
  instrumentId: report.instrumentId, strategyId: report.strategy.id, strategyVersion: report.strategy.version, side: 'buy',
  entryPrice: report.entryRef, stopPrice: report.stopLoss, idempotencyKey: `entry-${report.candidateId}`, traceId: report.traceId,
  ...(reduction ? { reduction } : {}) }, at);

/** Bind one gate decision to its leg exactly as oms.ts issueEntryAuthorization does. */
function authorizationFor(report: DecisionReport, fresh: RiskDecision, at: number): PostgresBundleLeg['authorization'] {
  const expiresAt = Date.parse(report.consensus.expiresAt);
  const issued = issueEntryAuthorization(fresh, { account: PAPER_ACCOUNT, instrumentId: report.instrumentId, decisionId: report.id,
    actor: 'bot', mode: 'PAPER', issuedAt: at, expiresAt });
  if ('reason' in issued || !fresh.sizing) throw new Error(`fixture authorization refused: ${fresh.reasonCodes.join(', ')}`);
  return { decisionId: report.id, instrumentId: report.instrumentId, expiresAt, qty: issued.authorization.qty,
    policyVersion: fresh.policyVersion!, sizing: fresh.sizing, limitPrice: issued.authorization.limitPrice, maxCost: issued.authorization.maxCost };
}

type Row = Record<string, unknown>;
const num = (v: unknown) => (v == null ? v : Number(v));
/** Financial rows without generated ids, so the two stores can be compared field for field. */
function normalizeLeg(order: Row, fill: Row, position: Row, stop: Row, ledgerRows: Row[]) {
  return {
    order: { client_order_id: order.client_order_id, side: order.side, type: order.type, qty: num(order.qty), status: order.status,
      purpose: order.purpose, filled_qty: num(order.filled_qty), avg_price: num(order.avg_price), fees: num(order.fees),
      decision_id: order.decision_id, created_at: num(order.created_at), updated_at: num(order.updated_at), venue: order.venue, account: order.account },
    fill: { qty: num(fill.qty), price: num(fill.price), fee: num(fill.fee), liquidity: fill.liquidity, ts: num(fill.ts) },
    position: { instrument: position.instrument, direction: position.direction, strategy: position.strategy, qty: num(position.qty),
      entry_price: num(position.entry_price), stop_price: num(position.stop_price), targets: JSON.parse(String(position.targets)),
      status: position.status, opened_at: num(position.opened_at), realized_pnl: num(position.realized_pnl), fees: num(position.fees),
      max_hold_ms: num(position.max_hold_ms), decision_id: position.decision_id, planned_risk: num(position.planned_risk) },
    stop: { side: stop.side, type: stop.type, qty: num(stop.qty), stop_price: num(stop.stop_price), status: stop.status, purpose: stop.purpose },
    ledger: ledgerRows.map(l => ({ kind: l.kind, amount: num(l.amount), amount_units: num(l.amount_units), note: l.note, ts: num(l.ts) })),
  };
}
function sqliteLeg(decisionId: string) {
  const order = get<Row>(`SELECT * FROM orders WHERE decision_id=? AND purpose='ENTRY'`, decisionId)!;
  const position = get<Row>('SELECT * FROM positions WHERE id=?', order.position_id)!;
  return normalizeLeg(order, get<Row>('SELECT * FROM fills WHERE order_id=?', order.id)!, position,
    get<Row>('SELECT * FROM orders WHERE client_order_id=?', `stop-${position.id}`)!,
    all<Row>('SELECT * FROM ledger_entries WHERE ref=? ORDER BY kind', order.id));
}
async function postgresLeg(query: PgQuery, decisionId: string) {
  const [order] = await query(`SELECT * FROM orders WHERE decision_id=$1 AND purpose='ENTRY'`, [decisionId]);
  const [position] = await query('SELECT * FROM positions WHERE id=$1', [order.position_id]);
  return normalizeLeg(order, (await query('SELECT * FROM fills WHERE order_id=$1', [order.id]))[0], position,
    (await query('SELECT * FROM orders WHERE client_order_id=$1', [`stop-${position.id}`]))[0],
    await query('SELECT kind, amount, amount_units::text AS amount_units, note, ts::text AS ts FROM ledger_entries WHERE ref=$1 ORDER BY kind', [order.id]));
}
const pgCash = async (query: PgQuery) => Number((await query(`SELECT COALESCE(SUM(amount_units),0)::text AS s FROM ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].s);
const pgAudit = async (query: PgQuery) => (await query('SELECT id::text AS id, ts::text AS ts, actor, action, detail, prev_hash, hash FROM audit_log ORDER BY id'))
  .map(r => ({ ...r, id: Number(r.id), ts: Number(r.ts) }));

describe('PAPER bundles: SQLite OMS and PostgreSQL rehearsal agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence, now: number;
  let decisions: DecisionReport[], plan: { thesisId: string; decisionIds: string[]; capitalUnits: number; riskUnits: number; expiresAt: number };
  const offline = config.offline;

  beforeEach(async () => {
    // Freeze the JavaScript clock at the real time so both stores book identical timestamps; the database clock agrees.
    now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now);
    freshDb(); market.reset();
    seedInstrument('BTCUSDT');
    const assets = [seedInstrument('ETHUSDT', { seed: 2 }), seedInstrument('SOLUSDT', { seed: 4 })];
    setupOwner('postgres bundle fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'pg-bundle-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    const monitorAt = Number(laneCheckpoint('protection')!.finished_at);
    try {
      config.offline = false;
      expect(openPaperSpotSession({ running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now,
        lastMonitorAt: monitorAt, monitorFailing: false }, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' });
    } finally { config.offline = offline; }
    decisions = [];
    for (const asset of assets) decisions.push(await eligibleDecision(asset, now));
    plan = { thesisId: 'pg-fixture-thesis', decisionIds: decisions.map(d => d.id), capitalUnits: toUnits(1800), riskUnits: toUnits(1000), expiresAt: now + 30_000 };
    root = mkdtempSync(join(tmpdir(), 'mia-pg-bundle-'));
  });
  afterEach(async () => {
    vi.useRealTimers();
    await pg?.close(); pg = undefined;
    config.offline = offline; closeDb(); market.reset();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: now });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }

  const exitDepth = (report: DecisionReport) => (qty: number, at: number) => {
    const book = market.deep.get(report.instrumentId)?.book;
    return bookFreshForExecution(book, at) && !!walkBook(book, 'sell', qty)?.filledFully;
  };
  const bookPrice = (report: DecisionReport): PostgresBundleLeg['priceEntry'] => (qty, at) => {
    const book = market.deep.get(report.instrumentId)?.book;
    const fill = bookFreshForExecution(book, at) ? walkBook(book, 'buy', qty) : null;
    if (!book || !fill?.filledFully) return { reason: 'FIXTURE_BOOK_NOT_EXECUTABLE' };
    return { price: fill.avgPrice, impactBps: fill.impactBps, basis: 'BOOK', bookAt: book.ts };
  };
  /** Each leg authorized by the canonical gate under the same equal-share ceiling the bundle applies. */
  function request(overrides: Partial<PostgresBundleRequest> = {}): PostgresBundleRequest {
    const sizing = gate(decisions[0], now).sizing!;
    const riskUnits = Math.min(plan.riskUnits, budgetUnits(Math.min(sizing.riskBudget, sizing.remainingOpenRisk)));
    const capitalUnits = Math.min(plan.capitalUnits, budgetUnits(cashBalance()));
    const reduction = { maxCost: fromUnits(Math.floor(capitalUnits / 2)), maxLoss: fromUnits(Math.floor(riskUnits / 2)) };
    return {
      fence, at: now, plan,
      riskBudget: { riskBudget: sizing.riskBudget, remainingOpenRisk: sizing.remainingOpenRisk, decisionId: decisions[0].id,
        policyVersion: gate(decisions[0], now).policyVersion!, evaluatedAt: now },
      legs: decisions.map(report => ({
        authorization: authorizationFor(report, gate(report, now, reduction), now),
        admission: { scope: classifyEntryScope(report), strategyConfigVersion: strategyConfigVersion() },
        priceEntry: bookPrice(report), exitDepthVerified: exitDepth(report), quoteFresh: () => true,
        lastCandleAt: market.deep.get(report.instrumentId)?.engines['1h'].last?.t, riskGate: { storage: storageStatus }, storeAuthority: { offline: config.offline },
      })),
      ...overrides,
    };
  }
  const settle = (r: PostgresBundleRequest) => new PostgresBundleSettlement(new PostgresRehearsalSession(query, schema)).settle(r);
  const pgFinancialRows = async () => ({
    orders: await query('SELECT * FROM orders ORDER BY id'), fills: await query('SELECT * FROM fills ORDER BY id'),
    positions: await query('SELECT * FROM positions ORDER BY id'), ledger: await query('SELECT * FROM ledger_entries ORDER BY id'),
    receipts: await query('SELECT * FROM paper_bundle_receipts'), legs: await query('SELECT * FROM paper_bundle_legs'),
    audit: (await pgAudit(query)).length,
  });

  it('books the same legs, receipt and exact cash as SQLite, and replays its verified receipt', async () => {
    await importSnapshot();
    const base = request();
    const sqlite = submitPaperBundle(plan, fence);
    if (!sqlite.ok) throw new Error(sqlite.reason);
    // The incumbent OMS journals each leg's exact gate decision; bind the same decisions to the PostgreSQL legs.
    const legs = decisions.map((report, i) => {
      const journaled = all<{ detail: string }>(`SELECT detail FROM journal WHERE kind='FILL' AND ref=?`, sqlite.receipt.legs[i].positionId);
      expect(journaled).toHaveLength(1);
      const { risk, fill } = JSON.parse(journaled[0].detail) as { risk: RiskDecision; fill: { price: number; impactBps: number } };
      return { ...base.legs[i], authorization: authorizationFor(report, risk, now),
        priceEntry: () => ({ price: fill.price, impactBps: fill.impactBps, basis: 'BOOK', bookAt: market.deep.get(report.instrumentId)!.book!.ts }) };
    });
    const result = await settle({ ...base, legs });
    expect(result).toMatchObject({ ok: true, replayed: false });
    if (!result.ok) throw new Error(result.reason);
    const { legs: pgLegs, bundleId: _b, ...pgTotals } = result.receipt;
    const { legs: sqliteLegs, bundleId: _s, ...sqliteTotals } = sqlite.receipt;
    expect(pgTotals).toEqual(sqliteTotals);
    expect(pgLegs.map(l => [l.decisionId, l.costUnits, l.plannedLossUnits])).toEqual(sqliteLegs.map(l => [l.decisionId, l.costUnits, l.plannedLossUnits]));
    for (const report of decisions) expect(await postgresLeg(query, report.id)).toEqual(sqliteLeg(report.id));
    expect(await pgCash(query)).toBe(toUnits(cashBalance()));
    expect(verifyAuditChain(await pgAudit(query))).toMatchObject({ ok: true });
    expect((await query(`SELECT detail FROM audit_log WHERE action='paper.bundle.committed.v1'`)).map(r => JSON.parse(String(r.detail))))
      .toEqual([result.receipt]);
    expect(await new PostgresPaperReconciliation(new PostgresRehearsalSession(query, schema)).check())
      .toMatchObject({ ok: true, ledger: reconcile(), unresolvedOrders: 0, missingProtection: 0, fillEvidenceMismatches: 0 });

    const before = await pgFinancialRows();
    expect(await settle({ ...base, legs })).toEqual({ ok: true, replayed: true, receipt: result.receipt });
    expect(await settle({ ...base, legs, plan: { ...plan, capitalUnits: plan.capitalUnits - 1 } }))
      .toEqual({ ok: false, reason: 'BUNDLE_INTENT_CONFLICT' });
    expect(await pgFinancialRows()).toEqual(before);
  }, 60_000);

  it('re-runs the PostgreSQL risk gate for every leg, with its bundle reduction', async () => {
    await importSnapshot();
    const before = await pgFinancialRows();
    const base = request();
    const gated = { ...base, legs: base.legs.map(leg => ({ ...leg, riskGate: { storage: storageStatus } })) };
    // A failed runtime integrity record only in PostgreSQL: the unit's own admission does not read it, the gate does.
    const integrity = String((await query(`SELECT value FROM settings WHERE key='ops.runtimeIntegrity'`))[0].value);
    await query(`UPDATE settings SET value=$1 WHERE key='ops.runtimeIntegrity'`, [JSON.stringify({ ...JSON.parse(integrity), ok: false })]);
    expect(await settle(gated)).toMatchObject({ ok: false, reason: expect.stringMatching(/^LAST_MOMENT_RISK_DENY: .*INTEGRITY/) });
    expect(await pgFinancialRows()).toEqual(before);
    await query(`UPDATE settings SET value=$1 WHERE key='ops.runtimeIntegrity'`, [integrity]);
    // With the gate allowing each leg under its equal-share reduction, the bundle books.
    expect(await settle(gated)).toMatchObject({ ok: true, replayed: false });
    expect(await query('SELECT 1 FROM positions')).toHaveLength(2);
  }, 60_000);

  it('rolls back the first leg, its ledger debits and fill evidence when a later leg is refused', async () => {
    await importSnapshot();
    const before = await pgFinancialRows(), cash = await pgCash(query);
    const base = request();
    const refused = await settle({ ...base, legs: [base.legs[0], { ...base.legs[1], exitDepthVerified: () => false }] });
    expect(refused).toEqual({ ok: false, reason: 'BUNDLE_EXIT_DEPTH_UNVERIFIED' });
    const unpriced = await settle({ ...base, legs: [base.legs[0], { ...base.legs[1], priceEntry: () => ({ reason: 'BOOK_STALE' }) }] });
    expect(unpriced).toEqual({ ok: false, reason: 'BOOK_STALE' });
    // Unlike a single entry, a refused bundle leg leaves no REJECTED order: the bundle is one unit.
    expect(await pgFinancialRows()).toEqual(before);
    expect(await pgCash(query)).toBe(cash);
    // The same plan still settles once the market supports both legs.
    expect(await settle(base)).toMatchObject({ ok: true, replayed: false });
    expect(await query('SELECT 1 FROM positions')).toHaveLength(2);
  }, 60_000);

  it('denies invalid, expired, superseded or over-budget bundles without writing', async () => {
    await importSnapshot();
    const before = await pgFinancialRows();
    const base = request();
    expect(await settle({ ...base, plan: { ...plan, decisionIds: [plan.decisionIds[0], plan.decisionIds[0]] } }))
      .toEqual({ ok: false, reason: 'INVALID_BUNDLE_INTENT' });
    expect(await settle({ ...base, legs: [base.legs[1], base.legs[0]] })).toEqual({ ok: false, reason: 'BUNDLE_LEGS_MISMATCH' });
    expect(await settle({ ...base, plan: { ...plan, expiresAt: now } })).toEqual({ ok: false, reason: 'BUNDLE_EXPIRED' });
    expect(await settle({ ...base, legs: [base.legs[0], { ...base.legs[1], lastCandleAt: Number(base.legs[1].lastCandleAt) + 3_600_000 }] }))
      .toEqual({ ok: false, reason: 'BUNDLE_DECISION_SUPERSEDED' });
    expect(await settle({ ...base, legs: [base.legs[0], { ...base.legs[1], admission: { ...base.legs[1].admission, scope: 'FUTURES' } }] }))
      .toEqual({ ok: false, reason: 'BUNDLE_DECISION_INVALID_OR_EXPIRED' });
    expect(await settle({ ...base, plan: { ...plan, capitalUnits: 1 } })).toEqual({ ok: false, reason: 'BUNDLE_BUDGET_EXHAUSTED' });
    // A leg sized beyond its equal share of the bundle budget is refused even though the gate allowed it alone: the
    // re-run gate issues the reduced share first (BUNDLE_ALLOCATION_EXCEEDED stays behind it as a backstop).
    const unreduced = decisions.map(report => authorizationFor(report, gate(report, now), now));
    expect(await settle({ ...base, plan: { ...plan, capitalUnits: toUnits(300) },
      legs: base.legs.map((leg, i) => ({ ...leg, authorization: unreduced[i] })) }))
      .toEqual({ ok: false, reason: expect.stringMatching(/^AUTHORIZATION_EXCEEDS_POSTGRES_GATE: /) });
    for (const riskBudget of [{ ...base.riskBudget, riskBudget: 0 }, { ...base.riskBudget, decisionId: plan.decisionIds[1] },
      { ...base.riskBudget, policyVersion: base.riskBudget.policyVersion + 1 }, { ...base.riskBudget, evaluatedAt: now - 10 * 60_000 },
      { ...base.riskBudget, evaluatedAt: now + 60_000 }])
      expect(await settle({ ...base, riskBudget })).toEqual({ ok: false, reason: 'BUNDLE_RISK_BUDGET_UNAVAILABLE' });
    // A stale ticker at commit refuses the bundle even when every book is fresh (oms.ts quoteAgeOk).
    expect(await settle({ ...base, legs: [base.legs[0], { ...base.legs[1], quoteFresh: () => false }] }))
      .toEqual({ ok: false, reason: 'BUNDLE_MARKET_EXPIRED_BEFORE_COMMIT' });
    // The scope is judged from the stored decision: a caller cannot relabel a non-Binance-spot decision.
    await query(`UPDATE decisions SET report=jsonb_set(report::jsonb, '{venue}', '"binance-usdm"')::text WHERE id=$1`, [plan.decisionIds[1]]);
    expect(await settle(base)).toEqual({ ok: false, reason: 'BUNDLE_DECISION_INVALID_OR_EXPIRED' });
    await query(`UPDATE decisions SET report=jsonb_set(report::jsonb, '{venue}', '"binance"')::text WHERE id=$1`, [plan.decisionIds[1]]);
    await query(`UPDATE settings SET value=jsonb_set(value::jsonb, '{mode}', '"APPROVAL"')::text WHERE key='control'`);
    expect(await settle(base)).toEqual({ ok: false, reason: 'BUNDLE_PAPER_AUTHORITY_REQUIRED' });
    expect(await pgFinancialRows()).toEqual(before);
  }, 60_000);

  it('refuses a stale fence and a replay whose canonical settlement evidence changed, without spending again', async () => {
    await importSnapshot();
    const base = request();
    await expect(settle({ ...base, fence: { ...fence, holder: 'someone-else' } })).rejects.toThrow('Engine lease lost');
    await expect(settle({ ...base, fence: { ...fence, epoch: fence.epoch + 1 } })).rejects.toThrow('Engine lease lost');
    const committed = await settle(base);
    if (!committed.ok) throw new Error(committed.reason);
    const cash = await pgCash(query);
    await query('UPDATE fills SET fee=fee+1 WHERE order_id=$1', [committed.receipt.legs[0].orderId]);
    await expect(settle(base)).rejects.toThrow('BUNDLE_RECEIPT_INTEGRITY');
    expect(await pgCash(query)).toBe(cash);
    expect(await query('SELECT 1 FROM positions')).toHaveLength(2);
  }, 60_000);
});
