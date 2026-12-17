// BrainOS G2: the PostgreSQL rehearsal of the canonical risk gate must reach the incumbent SQLite gate's decision
// exactly (decision, reason codes in order, evaluated fields, sizing, policy version) on the same snapshot, market data
// and clock: allowed and sized entries, every family of denial, and fail-closed read errors.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument } from './helpers.js';
import { closeDb, run } from '../src/db/db.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { storageStatus } from '../src/ops/storage.js';
import { market } from '../src/market/store.js';
import { FeatureEngine } from '../src/features/indicators.js';
import { evaluateRisk, type RiskProposal } from '../src/risk/gate.js';
import { evaluateRiskPostgres, readRiskPostgres } from '../src/risk/postgresGate.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { setSetting } from '../src/core/settings.js';
import { RUNTIME_INTEGRITY_KEY } from '../src/ops/runtimeIntegrity.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { PAPER_STOP_TYPE, VENUE } from '../src/exec/paperOrders.js';

const key = Buffer.alloc(32, 111);
const evidence = Buffer.alloc(32, 113);
const schema = 'mia_rehearsal_gate';

describe('risk gate: SQLite and PostgreSQL rehearsal reach the same decision', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, id: string, last: number;
  beforeEach(() => {
    freshDb(); market.reset(); seedInstrument('BTCUSDT');
    ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    root = mkdtempSync(join(tmpdir(), 'mia-gate-'));
  });
  afterEach(async () => { await closePg(); closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function closePg() { const db = pg; pg = undefined; await db?.close(); }
  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    const db = new PGlite();
    pg = db;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const prop = (extra: Partial<RiskProposal> = {}): RiskProposal => ({ instrumentId: id, strategyId: 'trend_pullback', side: 'buy',
    entryPrice: last, stopPrice: last * 0.97, idempotencyKey: 'k-paired', traceId: 't', ...extra });
  /** Both gates on the same snapshot, proposal and clock; returns the shared decision. */
  async function same(p = prop(), nowTs = Date.now()) {
    await importSnapshot();
    const sqlite = evaluateRisk(p, nowTs);
    const postgres = await readRiskPostgres(new PostgresRehearsalSession(query, schema), p, nowTs, { storage: storageStatus });
    expect(postgres).toEqual(sqlite);
    return sqlite;
  }
  const funded = (policy = DEFAULT_POLICY) => { acceptPolicy('owner', policy); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000); };
  function heldExposure(value: number, instrument = 'crypto:binance:BTCUSDT') {
    const mark = market.price(instrument)!.price;
    const qty = value / mark;
    const deep = market.deep.get(instrument)!;
    deep.engines['1h'] = new FeatureEngine(); // correlation stays unknown, counted as correlated
    deep.book = { bids: [[mark, qty * 2]], asks: [[mark * 1.0001, qty * 2]], ts: market.tickers.get(instrument)!.receivedAt };
    ledger(PAPER_ACCOUNT, 'BUY', -value, 'held-fixture');
    run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,realized_pnl,fees,planned_risk)
      VALUES ('held',?,?,'crypto','LONG','trend_pullback',?,?,?,?,'[]','OPEN',?,0,0,1)`, PAPER_ACCOUNT, instrument, qty, mark, mark * 0.999, mark * 0.999, Date.now() - 1000);
    run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,stop_price,status,purpose,position_id,created_at,updated_at)
      VALUES ('held-stop','stop-held',?,?,?,'SELL',?,?,?,'ACTIVE','PROTECTIVE_STOP','held',?,?)`, PAPER_ACCOUNT, VENUE, instrument, PAPER_STOP_TYPE, qty, mark * 0.999, Date.now(), Date.now());
  }

  it('allows and sizes a valid entry identically', async () => {
    funded();
    const r = await same();
    expect(r.decision).toBe('ALLOW');
    expect(r.sizing!.qty).toBeGreaterThan(0);
  });

  it('applies cash reserves and a bundle reduction identically', async () => {
    funded({ ...DEFAULT_POLICY, minUnallocatedReservePct: 50, minSettlementReservePct: 5 });
    expect((await same(prop({ reduction: { maxCost: 400, maxLoss: 3 } }))).evaluated.bundleCostCeiling).toBe(400);
  });

  it('caps held aggregate and correlated exposure identically', async () => {
    funded();
    heldExposure(3_500);
    const r = await same();
    expect(r.evaluated.openNotionalUsd).toBeGreaterThan(0);
    expect(r.evaluated.correlatedOpenPositions).toBe(1);
  });

  it('denies a duplicate instrument position identically', async () => {
    funded();
    heldExposure(500, id);
    expect((await same()).reasonCodes).toContain('DUPLICATE_INSTRUMENT_POSITION');
  });

  it('denies without a policy, in read-only mode and unfunded', async () => {
    expect((await same()).reasonCodes[0]).toMatch(/^POLICY_NOT_ACCEPTED/);
    await closePg();
    acceptPolicy('owner', DEFAULT_POLICY);
    const r = await same();
    expect(r.reasonCodes).toContain('MODE_READ_ONLY');
    expect(r.reasonCodes.join()).toMatch(/NO_EQUITY/);
  });

  it('denies owner halts, a disabled or suspended strategy and an unknown instrument identically', async () => {
    funded();
    updateControl('owner', { emergency: true, pausedNewOrders: true, disabledStrategies: ['trend_pullback'] });
    setSetting('suspendedStrategies', ['trend_pullback']);
    const r = await same(prop({ instrumentId: 'crypto:binance:NOPEUSDT' }));
    expect(r.reasonCodes.slice(0, 2)).toEqual(['EMERGENCY_STOP_ACTIVE', 'NEW_ORDERS_PAUSED']);
    expect(r.reasonCodes).toContain('STRATEGY_DISABLED:trend_pullback');
    expect(r.reasonCodes.at(-1)).toBe('INSTRUMENT_UNKNOWN');
  });

  it('denies an unpromoted strategy, a strategy version mismatch and a bad stop identically', async () => {
    funded();
    run("UPDATE strategies SET status='SHADOW' WHERE id='range_reversion'");
    expect((await same(prop({ strategyId: 'range_reversion' }))).reasonCodes.join()).toMatch(/STRATEGY_NOT_PROMOTED/);
    await closePg();
    expect((await same(prop({ strategyVersion: 'bogus', stopPrice: last * 2 }))).reasonCodes).toEqual(expect.arrayContaining(['STRATEGY_VERSION_MISMATCH', 'STOP_DIRECTION_INVALID (long stop must be below price)']));
  });

  it('denies an invalid or corrupt stored policy and an unsupported account identically', async () => {
    funded();
    run("INSERT INTO risk_policy_versions(version,policy,created_at,accepted_by) VALUES (2,'{\"riskPerTradePct\":99}',1,'owner')");
    expect(await same()).toMatchObject({ reasonCodes: ['POLICY_INVALID: stored risk policy fails validation'], policyVersion: 2 });
    await closePg();
    run("INSERT INTO risk_policy_versions(version,policy,created_at,accepted_by) VALUES (3,'{not json',1,'owner')");
    expect((await same()).reasonCodes[0]).toMatch(/^RISK_ENGINE_EXCEPTION/);
    await closePg();
    expect((await same(prop({ account: 'LIVE' }))).reasonCodes).toEqual(['ACCOUNT_UNSUPPORTED']);
  });

  it('fails closed on the same code when a store read throws', async () => {
    funded();
    run('UPDATE ledger_entries SET amount_units=NULL');
    await importSnapshot();
    const nowTs = Date.now();
    const sqlite = evaluateRisk(prop(), nowTs);
    const postgres = await readRiskPostgres(new PostgresRehearsalSession(query, schema), prop(), nowTs, { storage: storageStatus });
    // Same decision and code; only the detail differs, because the PostgreSQL ledger check is stricter (it also refuses
    // rows whose amount and exact units diverge) and says "exact units".
    const code = (r: typeof sqlite) => ({ ...r, reasonCodes: r.reasonCodes.map(c => c.split(': ').slice(0, 2).join(': ')) });
    expect(code(postgres)).toEqual(code(sqlite));
    expect(code(sqlite).reasonCodes).toEqual(['RISK_ENGINE_EXCEPTION: LEDGER_UNITS_MISSING']);
    expect(postgres.reasonCodes[0]).toBe('RISK_ENGINE_EXCEPTION: LEDGER_UNITS_MISSING: ledger rows without exact units');
  });
  function closed(pid: string, pnl: number, closedAt: number, instrument = id) {
    run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,closed_at,realized_pnl,fees,planned_risk,exit_reason)
      VALUES (?,?,?,'crypto','LONG','trend_pullback',1,?,?,?,'[]','CLOSED',?,?,?,0,1,'STOP')`, pid, PAPER_ACCOUNT, instrument, last, last * 0.97, last * 0.97, closedAt - 60_000, closedAt, pnl);
  }

  it('applies entry throttles, a loss streak and loss budgets identically', async () => {
    funded({ ...DEFAULT_POLICY, entryFrequencyWindowMs: 3_600_000, maxEntriesPerWindow: 2, postExitCooldownMs: 600_000, stopLossCooldownMs: 600_000 });
    const now = Date.now();
    for (let i = 0; i < 4; i++) closed(`loss_${i}`, -150, now - 5_000 * (i + 1));
    run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at)
      VALUES ('reused','k-paired',?,?,?,'BUY','MARKET',1,'FILLED','ENTRY',?,?)`, PAPER_ACCOUNT, VENUE, id, now - 1_000, now - 1_000);
    const r = await same(prop(), now);
    expect(r.decision).toBe('DENY');
    expect(r.reasonCodes.join()).toMatch(/ENTRY_FREQUENCY_CAP/);
    expect(r.reasonCodes.join()).toMatch(/ASSET_POST_EXIT_COOLDOWN/);
    expect(r.reasonCodes.join()).toMatch(/LOSS_STREAK_COOLDOWN.*DUPLICATE_REQUEST/);
  });

  it('denies a failed runtime integrity check identically', async () => {
    funded();
    const t = Date.now();
    setSetting(RUNTIME_INTEGRITY_KEY, { checkedAt: t, ok: false, lastError: 'integrity_check failed', lastAttemptAt: t });
    expect((await same(prop(), t)).decision).toBe('DENY');
  });

  it('refuses to evaluate outside a snapshot transaction', async () => {
    funded();
    await importSnapshot();
    // Autocommit statements run at READ COMMITTED: reads could disagree, so the gate must deny before sizing.
    const r = await evaluateRiskPostgres(query, prop(), Date.now(), { storage: storageStatus });
    expect(r.decision).toBe('DENY');
    expect(r.reasonCodes[0]).toMatch(/RISK_READ_NOT_SNAPSHOT: isolation is read committed/);
    expect(r.sizing).toBeNull();
  });

  it('relies only on position writers that take the ledger lock first', () => {
    // Inside a READ COMMITTED write unit the gate accepts the ledger lock in place of a snapshot, because every
    // PostgreSQL position writer takes it (lockFinancialTables) before writing positions. Keep that true. The snapshot
    // import (ops/postgresMigration.ts) writes tables generically into an empty schema before any unit runs.
    const src = join(__dirname, '../src');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts') && f !== join('ops', 'postgresMigration.ts'));
    const write = /(INSERT INTO|UPDATE|DELETE FROM)\s+positions\b/;
    const writers = files.map(f => [f, readFileSync(join(src, f), 'utf8')] as const)
      .filter(([, text]) => write.test(text) && /PgQuery|query\(`/.test(text) && /\$1/.test(text));
    expect(writers.map(([f]) => f)).toContain(join('exec', 'postgresSettlement.ts'));
    for (const [f, text] of writers) {
      // Every function that writes positions takes the ledger lock before its first positions write.
      for (const fn of text.split(/\n(?=(?:export )?(?:async )?function )/).filter(part => write.test(part))) {
        const lockAt = fn.indexOf('lockFinancialTables(query)'), writeAt = fn.search(write);
        const caller = /settlePostgresEntryUnit|postgresExitUnit/.test(fn.slice(0, 200));
        expect(caller || (lockAt >= 0 && lockAt < writeAt), `${f}: ${fn.slice(0, 80)}`).toBe(true);
      }
    }
  });
});
