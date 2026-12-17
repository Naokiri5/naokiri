// BrainOS G2: the owner's manual close (one position, or all) on the PostgreSQL rehearsal store reaches the same
// positions, ledger, incidents, audit and journal rows as the incumbent SQLite OMS, and the recovery reads (order
// quarantine, missing protective stops) agree with exec/recovery.ts. Not wired to the runtime.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument } from './helpers.js';
import { all, closeDb, get, run } from '../src/db/db.js';
import { updateControl } from '../src/core/mode.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { closeAllPositions, closePosition, OmsError, submitEntry } from '../src/exec/oms.js';
import { CLOSE_ALL_PHRASE, NOT_CLOSABLE, OWNER_ONLY, PostgresManualClose, type ManualCloseMarket } from '../src/exec/postgresManualClose.js';
import { NO_EXECUTABLE_EXIT_REASON } from '../src/exec/postgresProtectedExit.js';
import { canonicalActiveStopPostgres, readPaperRecoveryPostgres } from '../src/exec/postgresRecovery.js';
import { canonicalActiveStop, missingPaperStops, unreconciledPaperOrders } from '../src/exec/recovery.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';

const key = Buffer.alloc(32, 81);
const evidence = Buffer.alloc(32, 83);
const schema = 'mia_rehearsal_manual_close';
type Row = Record<string, unknown>;
type Fill = { price: number; impactBps: number; basis: string } | null;

function entryReport(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-manual-close',
    asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}

const incidentShape = (i: Row | undefined) => i && ({ instrument: i.instrument, status: i.status, reason: i.reason, occurrences: Number(i.occurrences) });
/** Positions, exits, stops and incidents in a store-neutral shape, keyed by instrument (ids differ between stores). */
const positionShape = (rows: Row[]) => rows.map(r => ({ instrument: r.instrument, status: r.status, qty: Number(r.qty), exit_reason: r.exit_reason,
  exit_price: r.exit_price == null ? null : Number(r.exit_price), realized_pnl: Number(r.realized_pnl) })).sort((a, b) => String(a.instrument).localeCompare(String(b.instrument)));
const journalShape = (rows: Row[], positions: Map<string, string>) => rows.map(r => ({ kind: r.kind, summary: r.summary,
  ref: positions.get(String(r.ref)) ?? r.ref }));

describe('manual close: PostgreSQL rehearsal and SQLite OMS agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence;
  let eth: string, sol: string;
  beforeEach(async () => {
    freshDb(); market.reset();
    const a = seedInstrument('ETHUSDT', { seed: 5 }) as any, b = seedInstrument('SOLUSDT', { seed: 4 }) as any;
    eth = a.inst.id; sol = b.inst.id;
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    expect(submitEntry(entryReport(eth, a.last), 'bot')).toMatchObject({ ok: true });
    expect(submitEntry(entryReport(sol, b.last), 'bot')).toMatchObject({ ok: true });
    expect(openPositions()).toHaveLength(2);
    const lease = acquireOrRenewLease('engine', 'pg-manual-close-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    root = mkdtempSync(join(tmpdir(), 'mia-manual-close-'));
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

  const closer = (q: PgQuery = query) => new PostgresManualClose(new PostgresRehearsalSession(q, schema));
  const positionOf = (instrument: string) => openPositions().find(p => p.instrument === instrument)!.id;
  /** The exit fill SQLite took for an instrument, so PostgreSQL prices the same executable book. */
  const sqliteExitFill = (instrument: string): Fill => {
    const payloads = all<{ detail: string }>(`SELECT detail FROM audit_log WHERE action='fill.recorded.v1' ORDER BY id`)
      .map(r => JSON.parse(r.detail)).filter(e => e.payload.side === 'SELL' && e.instrumentId === instrument);
    const last = payloads.at(-1)?.payload;
    return last ? { price: last.price, impactBps: last.impactBps, basis: 'BOOK' } : null;
  };
  const marketFor = (fills: (instrument: string) => Fill | Error): ManualCloseMarket => ({
    lot: instrument => ({ stepSize: market.instruments.get(instrument)!.stepSize, minQty: market.instruments.get(instrument)!.minQty }),
    priceExit: instrument => () => { const f = fills(instrument); if (f instanceof Error) throw f; return f; },
  });
  const ctx = (fills: (instrument: string) => Fill | Error) => ({ fence, at: Date.now(), market: marketFor(fills) });
  const sqlitePositions = () => positionShape(all<Row>('SELECT * FROM positions'));
  const pgPositions = async () => positionShape(await query('SELECT * FROM positions'));
  const sqliteCash = () => String(get<Row>('SELECT SUM(amount_units) AS s FROM ledger_entries WHERE account=?', PAPER_ACCOUNT)!.s);
  const pgCash = async () => String((await query(`SELECT SUM(amount_units)::text AS s FROM ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].s);
  const sqliteJournal = (since: number) => all<Row>(`SELECT kind, ref, summary FROM journal WHERE rowid>? AND kind IN ('EXIT','AUTOPSY','INTERVENTION') ORDER BY rowid`, since);
  const sqliteJournalMark = () => Number(get<Row>('SELECT COALESCE(MAX(rowid),0) AS n FROM journal')!.n);
  // Journal ids are random, so rows written in one unit (same ts) are ordered by the order SQLite writes them in.
  const pgJournal = async (before: number) => (await query(`SELECT kind, ref, summary FROM journal WHERE kind IN ('EXIT','AUTOPSY','INTERVENTION')
    ORDER BY ts, CASE kind WHEN 'EXIT' THEN 0 WHEN 'AUTOPSY' THEN 1 ELSE 2 END`)).slice(before);
  const pgJournalMark = async () => (await query(`SELECT 1 FROM journal WHERE kind IN ('EXIT','AUTOPSY','INTERVENTION')`)).length;
  // The owner's close requests (the setup's policy and control audits are left out).
  const sqliteAudit = () => all<Row>(`SELECT actor, action, detail FROM audit_log WHERE actor='owner' AND action LIKE 'position%' ORDER BY id`);
  const pgAudit = async () => query(`SELECT actor, action, detail FROM audit_log WHERE actor='owner' AND action LIKE 'position%' ORDER BY id`);
  const positionIds = async () => {
    const ids = new Map<string, string>();
    for (const r of all<Row>('SELECT id, instrument FROM positions')) ids.set(String(r.id), `position:${r.instrument}`);
    for (const r of await query('SELECT id, instrument FROM positions')) ids.set(String(r.id), `position:${r.instrument}`);
    return ids;
  };

  it('closes one position with the same exit, ledger, audit and journal rows as SQLite', async () => {
    const positionId = positionOf(eth);
    const [sqliteMark, pgMark] = [sqliteJournalMark(), await pgJournalMark()];
    expect(closePosition('owner', positionId)).toMatchObject({ closed: true });
    const result = await closer().closePosition('owner', positionId, ctx(sqliteExitFill));
    expect(result).toMatchObject({ ok: true, exit: { closed: true, notice: { title: 'Paper position closed: ETHUSDT' } } });
    expect(await pgPositions()).toEqual(sqlitePositions());
    expect(await pgCash()).toBe(sqliteCash());
    expect(await pgAudit()).toEqual(sqliteAudit());
    const ids = await positionIds();
    const pgRows = journalShape(await pgJournal(pgMark), ids);
    expect(pgRows).toEqual(journalShape(sqliteJournal(sqliteMark), ids));
    expect(pgRows.map(r => r.kind)).toEqual(['EXIT', 'AUTOPSY', 'INTERVENTION']);
    expect(await query(`SELECT status FROM orders WHERE client_order_id=$1`, [`stop-${positionId}`])).toEqual([{ status: 'CANCELLED' }]);
  }, 60_000);

  it('refuses a non-owner without an audit, and audits a close of a position that is not open', async () => {
    const positionId = positionOf(eth);
    expect(() => closePosition('bot', positionId)).toThrow(OWNER_ONLY);
    expect(await closer().closePosition('bot', positionId, ctx(sqliteExitFill))).toEqual({ ok: false, reason: OWNER_ONLY });
    expect(await pgAudit()).toEqual(sqliteAudit());
    expect(() => closePosition('owner', 'pos_missing')).toThrow(NOT_CLOSABLE);
    expect(await closer().closePosition('owner', 'pos_missing', ctx(sqliteExitFill))).toEqual({ ok: false, reason: NOT_CLOSABLE });
    expect(await pgAudit()).toEqual(sqliteAudit());
    expect((await pgAudit()).map(r => r.action)).toEqual(['position.close']);
  }, 60_000);

  it('sells nothing without an executable book and opens the same incident as SQLite (never a ticker fill)', async () => {
    const positionId = positionOf(eth);
    market.deep.get(eth)!.book!.ts = Date.now() - 3_600_000;
    expect(() => closePosition('owner', positionId)).toThrow(OmsError);
    const cash = await pgCash();
    // No book, then a ticker-based quote: both are refused, and the position stays open and flagged.
    for (const fill of [null, { price: 100, impactBps: 0, basis: 'QUOTE_BUFFERED' }] as Fill[])
      expect(await closer().closePosition('owner', positionId, ctx(() => fill))).toEqual({ ok: false, reason: NOT_CLOSABLE });
    expect(await pgCash()).toBe(cash);
    expect(await pgPositions()).toEqual(sqlitePositions());
    const pgIncident = incidentShape((await query('SELECT * FROM protection_incidents WHERE position_id=$1', [positionId]))[0]);
    expect(pgIncident).toEqual({ instrument: eth, status: 'OPEN', reason: NO_EXECUTABLE_EXIT_REASON, occurrences: 2 });
    expect({ ...pgIncident, occurrences: 1 }).toEqual(incidentShape(get<Row>('SELECT * FROM protection_incidents WHERE position_id=?', positionId)));
    expect(await query(`SELECT 1 FROM journal WHERE kind='INTERVENTION'`)).toHaveLength(0);
    expect((await pgAudit()).map(r => r.action)).toEqual(['position.close', 'position.close']);
  }, 60_000);

  it('records the incident through the fenced latch when the exit itself fails, then raises the error', async () => {
    const positionId = positionOf(eth);
    const cash = await pgCash();
    await expect(closer().closePosition('owner', positionId, ctx(() => new Error('book read failed')))).rejects.toThrow('book read failed');
    expect(await pgCash()).toBe(cash);
    expect(incidentShape((await query('SELECT * FROM protection_incidents WHERE position_id=$1', [positionId]))[0]))
      .toEqual({ instrument: eth, status: 'OPEN', reason: 'exit failed: book read failed', occurrences: 1 });
    expect(await query(`SELECT status, qty FROM positions WHERE id=$1`, [positionId])).toMatchObject([{ status: 'OPEN' }]);
    expect((await pgAudit()).map(r => r.action)).toEqual(['position.close']);
  }, 60_000);

  it('closes every position like SQLite, requires the phrase, and continues past a failing position', async () => {
    expect(() => closeAllPositions('owner', 'close all')).toThrow(CLOSE_ALL_PHRASE);
    expect(await closer().closeAll('owner', 'close all', ctx(sqliteExitFill))).toEqual({ ok: false, reason: CLOSE_ALL_PHRASE });
    expect(await closer().closeAll('bot', 'CLOSE ALL', ctx(sqliteExitFill))).toEqual({ ok: false, reason: OWNER_ONLY });
    const [sqliteMark, pgMark] = [sqliteJournalMark(), await pgJournalMark()];
    expect(closeAllPositions('owner', 'CLOSE ALL')).toMatchObject({ state: 'CONFIRMED' });
    const all2 = await closer().closeAll('owner', 'CLOSE ALL', ctx(sqliteExitFill));
    expect(all2).toMatchObject({ state: 'CONFIRMED' });
    expect((all2 as any).results).toHaveLength(2);
    expect(await pgPositions()).toEqual(sqlitePositions());
    expect(await pgCash()).toBe(sqliteCash());
    expect(await pgAudit()).toEqual(sqliteAudit());
    const ids = await positionIds();
    const sort = (rows: Row[]) => [...rows].sort((a, b) => `${a.ref}${a.kind}`.localeCompare(`${b.ref}${b.kind}`));
    expect(sort(journalShape(await pgJournal(pgMark), ids))).toEqual(sort(journalShape(sqliteJournal(sqliteMark), ids)));
  }, 60_000);

  it('reports a partial close when one instrument has no executable book', async () => {
    const outcome = await closer().closeAll('owner', 'CLOSE ALL', ctx(instrument => instrument === sol ? null
      : { price: market.price(instrument)!.price * 0.999, impactBps: 1, basis: 'BOOK' }));
    expect(outcome).toMatchObject({ state: 'PARTIALLY_COMPLETED' });
    const rows = (outcome as any).results as { positionId: string; result: unknown }[];
    expect(rows.filter(r => r.result === null)).toHaveLength(1);
    expect((await query(`SELECT instrument, status FROM positions ORDER BY instrument`)).map(r => `${r.instrument}:${r.status}`))
      .toEqual([`${eth}:CLOSED`, `${sol}:OPEN`]);
    expect(incidentShape((await query(`SELECT * FROM protection_incidents`))[0])).toMatchObject({ instrument: sol, status: 'OPEN' });
  }, 60_000);

  it('still closes a position whose stored decision is malformed: the autopsy never blocks an exit', async () => {
    const positionId = positionOf(eth);
    const decisionId = String((await query('SELECT decision_id FROM positions WHERE id=$1', [positionId]))[0].decision_id);
    await query('UPDATE decisions SET report=$1 WHERE id=$2', ['{"legacy":true}', decisionId]);
    const fill = { price: market.price(eth)!.price * 0.999, impactBps: 1, basis: 'BOOK' };
    expect(await closer().closePosition('owner', positionId, ctx(() => fill))).toMatchObject({ ok: true, exit: { closed: true } });
    const autopsy = (await query(`SELECT detail FROM journal WHERE kind='AUTOPSY' AND ref=$1`, [positionId]))[0];
    expect(JSON.parse(String(autopsy.detail)).findings).toContain('decision record unavailable');
  }, 60_000);

  it('raises the incident when the policy fee rate cannot be read, and sells nothing', async () => {
    const positionId = positionOf(eth), cash = await pgCash();
    const top = (await query('SELECT version::text AS v FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0].v;
    await query('UPDATE risk_policy_versions SET policy=$1 WHERE version=$2', ['{"riskPerTradePct":1}', Number(top)]);
    await expect(closer().closePosition('owner', positionId, ctx(() => ({ price: 100, impactBps: 0, basis: 'BOOK' }))))
      .rejects.toThrow('EXIT_POLICY_UNVERIFIED');
    expect(await pgCash()).toBe(cash);
    expect(incidentShape((await query('SELECT * FROM protection_incidents WHERE position_id=$1', [positionId]))[0]))
      .toEqual({ instrument: eth, status: 'OPEN', reason: 'exit failed: EXIT_POLICY_UNVERIFIED', occurrences: 1 });
  }, 60_000);

  const recoveryOf = async () => readPaperRecoveryPostgres(new PostgresRehearsalSession(query, schema));
  const sqliteRecovery = () => ({ unresolvedOrders: unreconciledPaperOrders(),
    unprotectedPositionIds: openPositions().filter(p => !canonicalActiveStop(p.id)).map(p => p.id) });

  it('reads the same order quarantine and protective-stop state as SQLite recovery, clean and damaged', async () => {
    const session = new PostgresRehearsalSession(query, schema);
    expect(await recoveryOf()).toEqual({ unresolvedOrders: 0, unprotectedPositionIds: [] });
    expect(await recoveryOf()).toEqual(sqliteRecovery());
    for (const p of openPositions()) expect(await canonicalActiveStopPostgres(session, p.id)).toBe(true);

    // The same damage in both stores: an entry order left in a transitional state, a cancelled stop and a stop whose
    // quantity no longer matches its position.
    const [ethId, solId] = [positionOf(eth), positionOf(sol)];
    const damage: [string, unknown[]][] = [
      [`UPDATE orders SET status='SUBMITTED' WHERE position_id=? AND purpose='ENTRY'`, [ethId]],
      [`UPDATE orders SET status='CANCELLED' WHERE client_order_id=?`, [`stop-${ethId}`]],
      [`UPDATE orders SET qty=qty/2 WHERE client_order_id=?`, [`stop-${solId}`]],
    ];
    for (const [sql, params] of damage) {
      run(sql, ...params);
      let i = 0;
      await query(sql.replace(/\?/g, () => `$${++i}`), params);
    }
    const damaged = await recoveryOf();
    expect(damaged).toEqual(sqliteRecovery());
    expect(damaged.unresolvedOrders).toBe(unreconciledPaperOrders());
    expect(damaged.unprotectedPositionIds).toHaveLength(missingPaperStops());
    expect(damaged.unprotectedPositionIds).toHaveLength(2);
    expect(await canonicalActiveStopPostgres(session, ethId)).toBe(canonicalActiveStop(ethId));
    expect(await canonicalActiveStopPostgres(session, solId)).toBe(false);
  }, 60_000);

  it('fails closed with the SQLite error code when the recovery count cannot be read', async () => {
    const broken: PgQuery = async (sql, params) => /count::text FROM/.test(sql) && /status NOT IN/.test(sql)
      ? [{ count: '-1' }] : query(sql, params);
    await expect(readPaperRecoveryPostgres(new PostgresRehearsalSession(broken, schema))).rejects.toThrow('PAPER_ORDER_RECOVERY_UNAVAILABLE');
  }, 60_000);
});
