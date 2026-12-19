// BrainOS G3: what the scanner reads from the store (context inputs, correlated open positions, the scan ledger's
// settlement cursor and stored decision history, skipped-signal records) read on the PostgreSQL rehearsal store
// agrees with the incumbent SQLite reads (market/scanner.ts, market/scanLedger.ts). Not wired to the runtime.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedBacktestFixture, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { all, closeDb, J, run } from '../src/db/db.js';
import { config } from '../src/config.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { recordPostgresScanOutcome } from '../src/decision/postgresDecision.js';
import { postgresCapacityDenials, postgresCorrelatedOpen, postgresDenialReader, postgresScanInputs, postgresSettlementCursor } from '../src/decision/postgresScanInputs.js';
import { recordOpportunity } from '../src/ditas/memory.js';
import { closePosition, submitEntry } from '../src/exec/oms.js';
import { paperSettlementCursor } from '../src/exec/fillEvents.js';
import { ScanLedger, storedCapacityDenials } from '../src/market/scanLedger.js';
import { buildCandidateContext, correlatedOpenCount, sqliteScanInputs } from '../src/market/scanner.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { openPaperSpotSession } from '../src/ops/durableSession.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import type { EngineView } from '../src/ops/readiness.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, currentPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import type { Candidate } from '../src/workers/types.js';

const key = Buffer.alloc(32, 51);
const evidence = Buffer.alloc(32, 53);
const schema = 'mia_rehearsal_scan_inputs';
type Row = Record<string, unknown>;

function entryReport(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-scan-inputs',
    asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}

function candidate(id: string, instrumentId: string, last: number, strategyId = 'trend_pullback'): Candidate {
  return { id, eventId: `${id}-event`, traceId: `${id}-trace`, instrumentId, symbol: instrumentId.split(':')[2], base: 'ETH', market: 'crypto', venue: 'binance',
    strategyId, strategyVersion: '1.0.0', interval: '1h', regime: 'TREND_UP', createdAt: Date.now(),
    signal: { direction: 'long', entryRef: last, stop: last * 0.95, targets: [{ r: 2, fraction: 1 }], maxHoldBars: 48, trailAfterR: 1,
      trigger: 'deterministic test fixture', invalidation: 'stop hit', reasons: ['fixture signal'] } };
}

describe('scan inputs: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence, eth: string, btc: string, sol: string, last: number;
  const offline = config.offline;
  beforeEach(() => {
    freshDb(); market.reset();
    ({ inst: { id: btc } } = seedInstrument('BTCUSDT') as any);
    ({ inst: { id: sol } } = seedInstrument('SOLUSDT', { seed: 5 }) as any);
    ({ inst: { id: eth }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    setupOwner('scan inputs paired fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'pg-scan-inputs', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    const now = Date.now();
    const engine: EngineView = { running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now,
      lastMonitorAt: Number(laneCheckpoint('protection')!.finished_at), monitorFailing: false };
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    try { config.offline = false; expect(openPaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' }); }
    finally { config.offline = offline; }
    root = mkdtempSync(join(tmpdir(), 'mia-scan-inputs-'));
  });
  afterEach(async () => { vi.useRealTimers(); await pg?.close(); pg = undefined; config.offline = offline; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    await pg?.close();
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Row>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const session = () => new PostgresRehearsalSession(query, schema);
  const read = <T>(fn: (q: PgQuery) => Promise<T>) => session().readSnapshot(fn);

  it('reads the same policy, account and strategy stats, and builds the same worker context', async () => {
    for (const s of ['trend_pullback', 'range_reversion', 'donchian_breakout']) seedBacktestFixture(s, { id: `bt_scan_${s}` });
    expect(submitEntry(entryReport(eth, last), 'bot', Date.now(), fence)).toMatchObject({ ok: true });
    await importSnapshot();
    for (const strategyId of ['trend_pullback', 'range_reversion', 'donchian_breakout']) {
      const cand = candidate(`cand-inputs-${strategyId}`, sol, market.tickers.get(sol)!.last, strategyId);
      // One instant for both: the account is marked on the live book at that time.
      const at = Date.now();
      vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(at);
      try {
        const pgInputs = await postgresScanInputs(session(), cand, at);
        const sqliteInputs = sqliteScanInputs(cand);
        expect(pgInputs).toEqual(sqliteInputs);
        expect(pgInputs.strategyStats).not.toBeNull();
        expect(pgInputs.account.equity).toBeGreaterThan(0);
        expect(buildCandidateContext(cand, pgInputs)).toEqual(buildCandidateContext(cand));
      } finally { vi.useRealTimers(); }
    }
  });

  it('counts the same correlated open positions and the same settlement cursor before and after a close', async () => {
    await importSnapshot();
    expect(await read(postgresSettlementCursor)).toBe(paperSettlementCursor());
    expect(paperSettlementCursor()).toBe(0);
    expect(submitEntry(entryReport(eth, last), 'bot', Date.now(), fence)).toMatchObject({ ok: true });
    await importSnapshot();
    const threshold = currentPolicy()!.policy.correlationThreshold;
    for (const id of [eth, btc, sol]) {
      expect(await read(q => postgresCorrelatedOpen(q, id))).toBe(correlatedOpenCount(openPositions(), id, threshold));
    }
    expect(await read(q => postgresCorrelatedOpen(q, eth))).toBeGreaterThan(0);
    expect(closePosition('owner', openPositions()[0].id)).toMatchObject({ closed: true });
    await importSnapshot();
    expect(paperSettlementCursor()).toBeGreaterThan(0);
    expect(await read(postgresSettlementCursor)).toBe(paperSettlementCursor());
    expect(await read(q => postgresCorrelatedOpen(q, eth))).toBe(0);
  });

  it('reads the same stored decision history for the scan ledger', async () => {
    const since = 1_000;
    const capacity = { decision: 'DENY', reasonCodes: ['MAX_CONCURRENT_POSITIONS'] };
    const checkpoint = (key: string, cursor: number) => ({ version: 1, key, settlementCursor: cursor, expiresAt: 9_000_000_000_000, waitEligible: true });
    const insert = (id: string, instrument: string, strategy: string, risk: string | null, at: number, report: unknown) =>
      run(`INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, `c_${id}`, instrument, 'crypto', 'LONG', strategy, 'REJECTED', 50, risk, null, at,
        typeof report === 'string' ? report : J(report));
    // trend_pullback on ETH: two capacity-only denials (one with a checkpoint) and a MANUAL approval that never counts.
    insert('d1', eth, 'trend_pullback', 'DENY', 2_000, { risk: capacity });
    insert('d2', eth, 'trend_pullback', 'DENY', 3_000, { risk: capacity, scanCheckpoint: checkpoint(`${eth}:trend_pullback:1`, 0) });
    insert('d3', eth, 'trend_pullback', 'ALLOW', 3_500, { source: 'MANUAL', risk: { decision: 'ALLOW', reasonCodes: [] } });
    insert('d0', eth, 'trend_pullback', 'DENY', 500, { risk: { decision: 'DENY', reasonCodes: ['SAFETY'] } }); // before the candle
    // range_reversion on ETH: a non-capacity denial ends the key.
    insert('d4', eth, 'range_reversion', 'DENY', 2_000, { risk: { decision: 'DENY', reasonCodes: ['EMERGENCY_STOP_ACTIVE'] } });
    // breakout_momentum on ETH: an unreadable report counts as automated and ends the key.
    insert('d5', eth, 'breakout_momentum', 'DENY', 2_000, '{not json');
    // trend_pullback on BTC: an automated approval is terminal.
    insert('d6', btc, 'trend_pullback', 'ALLOW', 2_000, { risk: { decision: 'ALLOW', reasonCodes: [] } });
    // Edge shapes, one key each: array and scalar reports, a numeric or null source, a MANUAL denial, a future row.
    const edge = (n: number) => `crypto:binance:EDGE${n}USDT`;
    insert('e1', edge(1), 'trend_pullback', 'DENY', 2_000, '[1,2]');
    insert('e2', edge(2), 'trend_pullback', 'DENY', 2_000, '42');
    insert('e3', edge(3), 'trend_pullback', 'ALLOW', 2_000, { source: 7, risk: { decision: 'ALLOW', reasonCodes: [] } });
    insert('e4', edge(4), 'trend_pullback', 'ALLOW', 2_000, { source: null, risk: { decision: 'ALLOW', reasonCodes: [] } });
    insert('e5', edge(5), 'trend_pullback', 'DENY', 2_000, { source: 'MANUAL', risk: { decision: 'DENY', reasonCodes: ['SAFETY'] } });
    insert('e6', edge(5), 'trend_pullback', 'DENY', 2_500, { risk: capacity });
    insert('e7', edge(6), 'trend_pullback', 'DENY', 8_000_000_000_000, { risk: capacity, scanCheckpoint: checkpoint(`${edge(6)}:trend_pullback:1`, 0) });
    await importSnapshot();
    for (let n = 1; n <= 6; n++) {
      expect(await read(q => postgresCapacityDenials(q, edge(n), 'trend_pullback', since))).toEqual(storedCapacityDenials(edge(n), 'trend_pullback', since));
      const k = `${edge(n)}:trend_pullback:1`, a = new ScanLedger(), b = new ScanLedger();
      a.restore(k, { instrumentId: edge(n), strategyId: 'trend_pullback' }, since, 9_000_000_000_000, 5_000, 0);
      b.restore(k, { instrumentId: edge(n), strategyId: 'trend_pullback' }, since, 9_000_000_000_000, 5_000, 0,
        await read(q => postgresDenialReader(q, edge(n), 'trend_pullback', since)));
      expect([b.verdict(k, 5_000, 1), b.waitingList(5_000)]).toEqual([a.verdict(k, 5_000, 1), a.waitingList(5_000)]);
    }
    expect(storedCapacityDenials(edge(5), 'trend_pullback', since)).toHaveLength(1); // the MANUAL denial is ignored
    for (const instrument of [eth, btc, sol]) for (const strategy of ['trend_pullback', 'range_reversion', 'breakout_momentum']) {
      expect(await read(q => postgresCapacityDenials(q, instrument, strategy, since))).toEqual(storedCapacityDenials(instrument, strategy, since));
    }
    expect(storedCapacityDenials(eth, 'trend_pullback', since)).toHaveLength(2);
    expect(storedCapacityDenials(eth, 'range_reversion', since)).toBeNull();
    // The ledger restores the same waiting key from either store.
    const keyName = `${eth}:trend_pullback:1`;
    const fromSqlite = new ScanLedger(), fromPg = new ScanLedger();
    fromSqlite.restore(keyName, { instrumentId: eth, strategyId: 'trend_pullback' }, since, 9_000_000_000_000, 5_000, 0);
    fromPg.restore(keyName, { instrumentId: eth, strategyId: 'trend_pullback' }, since, 9_000_000_000_000, 5_000, 0,
      await read(q => postgresDenialReader(q, eth, 'trend_pullback', since)));
    expect(fromPg.waitingList(5_000)).toEqual(fromSqlite.waitingList(5_000));
    expect(fromSqlite.waitingList(5_000)).toHaveLength(1);
  });

  it('records a skipped signal once, with a snapshot of the same shape as SQLite', async () => {
    const incumbent = recordOpportunity({ kind: 'NO_SIGNAL', instrumentId: eth, strategyId: 'trend_pullback', dedupeKey: 'scan:sqlite-key', reason: 'Strategy: no entry condition' });
    await importSnapshot();
    const before = Number((await query('SELECT COUNT(*)::int AS n FROM ditas_events'))[0].n);
    const first = await recordPostgresScanOutcome(session(), { kind: 'NO_SIGNAL', instrumentId: eth, strategyId: 'trend_pullback', dedupeKey: 'scan:pg-key', reason: 'Strategy: no entry condition' });
    expect(await recordPostgresScanOutcome(session(), { kind: 'NO_SIGNAL', instrumentId: eth, strategyId: 'trend_pullback', dedupeKey: 'scan:pg-key', reason: 'Strategy: no entry condition' })).toEqual(first);
    expect(Number((await query('SELECT COUNT(*)::int AS n FROM ditas_events'))[0].n)).toBe(before + 1);
    const event = (await query('SELECT kind,strategy,snapshot_id FROM ditas_events WHERE id=$1', [first.eventId]))[0];
    expect(event).toEqual({ kind: 'NO_SIGNAL', strategy: 'trend_pullback', snapshot_id: first.snapshotId });
    const pgPayload = JSON.parse(String((await query('SELECT payload FROM ditas_snapshots WHERE id=$1', [first.snapshotId]))[0].payload));
    const sqlitePayload = JSON.parse(String(all<Row>('SELECT payload FROM ditas_snapshots WHERE id=?', incumbent.snapshotId)[0].payload));
    expect(Object.keys(pgPayload).sort()).toEqual(Object.keys(sqlitePayload).sort());
    expect(pgPayload.control).toEqual(sqlitePayload.control);
    expect(pgPayload.recall).toBeNull();
    // An existing key on the other instrument is refused, as on SQLite.
    await expect(recordPostgresScanOutcome(session(), { kind: 'NO_SIGNAL', instrumentId: btc, dedupeKey: 'scan:pg-key', reason: 'x' }))
      .rejects.toThrow('invalid original snapshot reference');
  });
});
