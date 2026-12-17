// BrainOS G2: the owner session's halts, close request and drain close on the PostgreSQL rehearsal store follow the
// same transitions, events and refusals as the incumbent SQLite session (ops/durableSession.ts). Not wired to the runtime.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { all, closeDb, get, run } from '../src/db/db.js';
import { config } from '../src/config.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { closePosition, submitEntry } from '../src/exec/oms.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { finishDurableClose, openPaperSpotSession, requestPaperSpotClose, suspendDurableEntries } from '../src/ops/durableSession.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { PostgresDurableSessions } from '../src/ops/postgresDurableSession.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import type { EngineView } from '../src/ops/readiness.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';

const key = Buffer.alloc(32, 91);
const evidence = Buffer.alloc(32, 93);
const schema = 'mia_rehearsal_session';
type Row = Record<string, unknown>;

function entryReport(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return seedFixtureEntryEvidence({ createdAt: new Date().toISOString(), id: `dec_${cid}`, candidateId: cid, traceId: 'tr-session',
    asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport);
}

/** Session state and its event trail in a store-neutral shape. */
const sessionShape = (s: Row | undefined) => s && ({ state: s.state, suspend_reason: s.suspend_reason, version: Number(s.version),
  lease_holder: s.lease_holder ?? null, closed: s.closed_at != null });
const eventShape = (rows: Row[]) => rows.map(r => ({ version: Number(r.version), from: r.from_state, to: r.to_state, kind: r.kind }));

describe('owner session: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence, instrument: string, last: number;
  const offline = config.offline;
  beforeEach(async () => {
    freshDb(); market.reset();
    ({ inst: { id: instrument }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    setupOwner('session paired fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'pg-session-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    const monitorAt = Number(laneCheckpoint('protection')!.finished_at);
    const now = Date.now();
    const engine: EngineView = { running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now, lastMonitorAt: monitorAt, monitorFailing: false };
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    try { config.offline = false; expect(openPaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' }); }
    finally { config.offline = offline; }
    root = mkdtempSync(join(tmpdir(), 'mia-session-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined; config.offline = offline; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const sessions = () => new PostgresDurableSessions(new PostgresRehearsalSession(query, schema));
  const sqliteSession = () => sessionShape(get<Row>('SELECT * FROM brainos_sessions'));
  const pgSession = async () => sessionShape((await query('SELECT * FROM brainos_sessions'))[0]);
  const sqliteEvents = () => eventShape(all<Row>('SELECT * FROM brainos_session_events ORDER BY version'));
  const pgEvents = async () => eventShape(await query('SELECT * FROM brainos_session_events ORDER BY version'));
  const agree = async () => {
    expect(await pgSession()).toEqual(sqliteSession());
    expect(await pgEvents()).toEqual(sqliteEvents());
  };

  it('halts entries for risk, then emergency, with the same transitions and no repeat events', async () => {
    await importSnapshot();
    suspendDurableEntries('RISK_HALT');
    expect(await sessions().suspendEntries('RISK_HALT')).toMatchObject({ state: 'ENTRY_SUSPENDED_RISK_HALT', suspend_reason: 'RISK_HALT' });
    await agree();
    // A repeated halt writes nothing in either store.
    suspendDurableEntries('RISK_HALT');
    await sessions().suspendEntries('RISK_HALT');
    await agree();
    suspendDurableEntries('EMERGENCY_HALT');
    expect(await sessions().suspendEntries('EMERGENCY_HALT')).toMatchObject({ state: 'EMERGENCY_KILL_SWITCH' });
    await agree();
    // Nothing lifts the kill switch from here: an owner close request leaves it in place.
    suspendDurableEntries('OWNER_CLOSE_REQUESTED');
    expect(await sessions().suspendEntries('OWNER_CLOSE_REQUESTED')).toMatchObject({ state: 'EMERGENCY_KILL_SWITCH' });
    await agree();
  });

  it('a close request drains like SQLite, cancels unfilled approvals, and escalates under an emergency stop', async () => {
    await importSnapshot();
    requestPaperSpotClose();
    expect(await sessions().requestClose()).toMatchObject({ state: 'CLOSING_DRAINING_ENTRIES', suspend_reason: 'OWNER_CLOSE_REQUESTED' });
    await agree();
    requestPaperSpotClose();
    await sessions().requestClose();
    await agree();
    // The owner's emergency stop turns a close request into the kill switch in both stores.
    updateControl('owner', { emergency: true });
    const control = String(get<Row>(`SELECT value FROM settings WHERE key='control'`)!.value);
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [control]);
    requestPaperSpotClose();
    expect(await sessions().requestClose()).toMatchObject({ state: 'EMERGENCY_KILL_SWITCH', suspend_reason: 'EMERGENCY_HALT' });
    await agree();
  });

  it('closes a draining session only once everything reconciles, and refuses otherwise like SQLite', async () => {
    expect(submitEntry(entryReport(instrument, last), 'bot', Date.now(), fence)).toMatchObject({ ok: true });
    await importSnapshot();
    expect(() => finishDurableClose()).toThrow('SESSION_NOT_DRAINING');
    await expect(sessions().finishClose()).rejects.toThrow('SESSION_NOT_DRAINING');
    requestPaperSpotClose();
    await sessions().requestClose();
    // An open position keeps the session draining in both stores.
    expect(() => finishDurableClose(Date.now(), fence)).toThrow('SESSION_DRAIN_RECONCILIATION_INCOMPLETE');
    await expect(sessions().finishClose(fence)).rejects.toThrow('SESSION_DRAIN_RECONCILIATION_INCOMPLETE');
    await agree();

    // Close the position in SQLite, then mirror the same close into PostgreSQL by re-importing.
    const positionId = openPositions()[0].id;
    expect(closePosition('owner', positionId)).toMatchObject({ closed: true });
    await pg?.close(); await importSnapshot();
    expect(finishDurableClose(Date.now(), fence)).toMatchObject({ state: 'CLOSED' });
    // PostgreSQL holds the pre-close session (it was imported before SQLite closed): it closes the same way.
    expect(await sessions().finishClose(fence)).toMatchObject({ state: 'CLOSED', lease_holder: null, suspend_reason: 'NONE' });
    await agree();
    expect((await pgSession())!.closed).toBe(true);
  });

  it('refuses the drain close under a foreign fence, and a damaged ledger keeps it draining', async () => {
    requestPaperSpotClose();
    await importSnapshot();
    const foreign = { ...fence, holder: 'someone-else' };
    await expect(sessions().finishClose(foreign)).rejects.toThrow();
    expect(await pgSession()).toMatchObject({ state: 'CLOSING_DRAINING_ENTRIES' });
    // Ledger units that disagree with their amounts break reconciliation in both stores.
    run(`UPDATE ledger_entries SET amount_units=amount_units*2 WHERE account=?`, PAPER_ACCOUNT);
    await query(`UPDATE ledger_entries SET amount_units=amount_units*2 WHERE account=$1`, [PAPER_ACCOUNT]);
    expect(() => finishDurableClose(Date.now(), fence)).toThrow('SESSION_DRAIN_RECONCILIATION_INCOMPLETE');
    await expect(sessions().finishClose(fence)).rejects.toThrow('SESSION_DRAIN_RECONCILIATION_INCOMPLETE');
    await agree();
  });
});
