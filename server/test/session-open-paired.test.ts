// BrainOS G3: the owner's spot paper session open on the PostgreSQL rehearsal store follows the incumbent SQLite open
// (ops/durableSession.ts authorizePaperSpotSession): the same transition, event, mandate and audit, and the same refusals.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { all, closeDb, get, run } from '../src/db/db.js';
import { config } from '../src/config.js';
import { setupOwner } from '../src/api/auth.js';
import { updateControl } from '../src/core/mode.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { authorizePaperSpotSession, finishDurableClose, openPaperSpotSession, requestPaperSpotClose } from '../src/ops/durableSession.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { PostgresDurableSessions } from '../src/ops/postgresDurableSession.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import type { EngineView } from '../src/ops/readiness.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { paperSpotPreflightEvidence, paperSpotSessionPreflight } from '../src/ops/sessionPreflight.js';
import { postgresPaperSpotPreflight, postgresPaperSpotPreflightOn } from '../src/ops/postgresSessionPreflight.js';
import { stepUpMethod } from '../src/security/stepUp.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';

const key = Buffer.alloc(32, 95);
const evidence = Buffer.alloc(32, 97);
const schema = 'mia_rehearsal_session_open';
type Row = Record<string, unknown>;

/** The session row without times and owner identity, which differ between the two opens by construction. */
const sessionShape = (s: Row | undefined) => s && ({
  state: s.state, environment: s.environment, mind: s.mind, version: Number(s.version), fence_epoch: Number(s.fence_epoch),
  lease_holder: s.lease_holder, lease_epoch: s.lease_epoch == null ? null : Number(s.lease_epoch), suspend_reason: s.suspend_reason,
  market_scope: s.market_scope, capital_ceiling: s.capital_ceiling == null ? null : Number(s.capital_ceiling),
  risk_policy_version: s.risk_policy_version == null ? null : Number(s.risk_policy_version), authorized_by: s.authorized_by,
  strategy_config_version: s.strategy_config_version, closed: s.closed_at != null,
  durationMs: s.expires_at == null ? null : Number(s.expires_at) - Number(s.authorized_at),
});
const eventShape = (rows: Row[]) => rows.map(r => ({ version: Number(r.version), from: r.from_state, to: r.to_state, kind: r.kind }));

describe('owner session open: PostgreSQL rehearsal and SQLite agree', () => {
  let root: string, pg: PGlite | undefined, query: PgQuery, fence: LeaseFence, engine: EngineView;
  const offline = config.offline;
  const request = { capitalCeiling: 4_000, durationHours: 12, authorizedBy: 'owner' };
  beforeEach(() => {
    freshDb(); market.reset();
    seedInstrument('ETHUSDT', { seed: 2 });
    setupOwner('session open paired fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    const lease = acquireOrRenewLease('engine', 'pg-open-holder', 3_600_000)!;
    fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    const now = Date.now();
    engine = { running: true, role: 'LEADER', startedAt: now - 1_000, lastTickerAt: now, lastScanAt: now,
      lastMonitorAt: Number(laneCheckpoint('protection')!.finished_at), monitorFailing: false };
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', now, fence);
    config.offline = false;
    // A first session that the owner then closes: both stores start from a CLOSED session with history.
    expect(openPaperSpotSession(engine, fence, { capitalCeiling: 5_000, durationHours: 24 }, now)).toMatchObject({ state: 'RUNNING' });
    requestPaperSpotClose();
    expect(finishDurableClose(Date.now(), fence)).toMatchObject({ state: 'CLOSED' });
    root = mkdtempSync(join(tmpdir(), 'mia-session-open-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined; config.offline = offline; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    // The staged restore runs offline; the session preflight then needs the online integrity check again.
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    config.offline = true;
    try { stageBackupRestore(join(root, backup.file), stage, key, evidence); } finally { config.offline = false; }
    pg = new PGlite();
    const db = pg;
    query = async (sql, params = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const sessions = () => new PostgresDurableSessions(new PostgresRehearsalSession(query, schema));
  const ready = { preflight: (at: number) => paperSpotSessionPreflight(engine, at) };
  const pgState = async () => ({ session: sessionShape((await query('SELECT * FROM brainos_sessions'))[0]),
    events: eventShape(await query('SELECT * FROM brainos_session_events ORDER BY version')) });
  const lastAudit = (rows: Row[]) => { const a = rows.at(-1)!; return { actor: a.actor, action: a.action, detail: JSON.parse(String(a.detail)) }; };

  it('opens with the same transition, event, mandate and audit row', async () => {
    await importSnapshot();
    // PostgreSQL first: the in-process preflight reads the incumbent store, which must still show the session closed.
    const postgres = await sessions().openSpotSession(fence, request, ready);
    authorizePaperSpotSession(engine, fence, request);
    expect(postgres).toMatchObject({ state: 'RUNNING', mind: 'SPOT_PAPER', capital_ceiling: 4_000, lease_holder: fence.holder });
    expect(await pgState()).toEqual({ session: sessionShape(get<Row>('SELECT * FROM brainos_sessions')),
      events: eventShape(all<Row>('SELECT * FROM brainos_session_events ORDER BY version')) });
    const pgAudit = lastAudit(await query('SELECT * FROM audit_log ORDER BY id'));
    const sqliteAudit = lastAudit(all<Row>('SELECT * FROM audit_log ORDER BY id'));
    expect({ ...pgAudit, detail: { ...pgAudit.detail, expiresAt: undefined } })
      .toEqual({ ...sqliteAudit, detail: { ...sqliteAudit.detail, expiresAt: undefined } });
    expect(pgAudit.detail.expiresAt).toBe(postgres.expires_at);
  });

  it('refuses a session that is already open, an unready engine, a foreign fence and capital beyond paper cash', async () => {
    await importSnapshot();
    const before = await pgState();
    await expect(sessions().openSpotSession(fence, request, { preflight: () => ({ canRun: false }) })).rejects.toThrow('PAPER_SPOT_SESSION_PREFLIGHT_BLOCKED');
    await expect(sessions().openSpotSession({ ...fence, holder: 'someone-else' }, request, ready)).rejects.toThrow();
    await expect(sessions().openSpotSession(fence, request, { ...ready, instanceId: 'another-instance' })).rejects.toThrow('SESSION_LEADER_FENCE_REQUIRED');
    expect(() => openPaperSpotSession(engine, fence, { ...request, capitalCeiling: 20_000 })).toThrow('MANDATE_CAPITAL_EXCEEDS_FUNDS');
    await expect(sessions().openSpotSession(fence, { ...request, capitalCeiling: 20_000 }, ready)).rejects.toThrow('MANDATE_CAPITAL_EXCEEDS_FUNDS');
    await expect(sessions().openSpotSession(fence, { ...request, durationHours: 0 }, ready)).rejects.toThrow('MANDATE_DURATION_INVALID');
    expect(await pgState()).toEqual(before);
    await sessions().openSpotSession(fence, request, ready);
    await expect(sessions().openSpotSession(fence, request, ready)).rejects.toThrow('SESSION_NOT_CLOSED');
  });

  it("refuses when this store's own owner controls halt paper entries, or its ledger units do not verify", async () => {
    await importSnapshot();
    const before = await pgState();
    const control = String((await query(`SELECT value FROM settings WHERE key='control'`))[0].value);
    for (const patch of [{ emergency: true }, { pausedNewOrders: true }, { mode: 'OFF' }]) {
      await query(`UPDATE settings SET value=$1 WHERE key='control'`, [JSON.stringify({ ...JSON.parse(control), ...patch })]);
      await expect(sessions().openSpotSession(fence, request, ready)).rejects.toThrow('PAPER_SPOT_SESSION_PREFLIGHT_BLOCKED');
    }
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, ['not json']);
    await expect(sessions().openSpotSession(fence, request, ready)).rejects.toThrow('PAPER_SPOT_SESSION_PREFLIGHT_BLOCKED');
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [control]);
    await query(`UPDATE ledger_entries SET amount_units=NULL WHERE account=$1`, [PAPER_ACCOUNT]);
    await expect(sessions().openSpotSession(fence, request, ready)).rejects.toThrow('CASH_UNITS_UNVERIFIED');
    expect(await pgState()).toEqual(before);
  });

  it('creates the CLOSED paper-spot session row once when none exists', async () => {
    await importSnapshot();
    await query('TRUNCATE brainos_session_events, brainos_sessions');
    const created = await sessions().requirePaperSpot();
    expect(created).toMatchObject({ state: 'CLOSED', mind: 'SPOT_PAPER', version: 1 });
    expect(await sessions().requirePaperSpot()).toMatchObject({ version: 1 });
    expect(eventShape(await query('SELECT * FROM brainos_session_events'))).toEqual([{ version: 1, from: 'CLOSED', to: 'CLOSED', kind: 'PAPER_SPOT_SESSION_REQUIRED' }]);
    // A brand-new row opens like any closed session.
    expect(await sessions().openSpotSession(fence, request, ready)).toMatchObject({ state: 'RUNNING', version: 2, fence_epoch: 1 });
  });

  const pgContext = () => ({ stepUp: stepUpMethod(), offline: false });

  it('reaches the same preflight checks from PostgreSQL as from SQLite, before and after the open', async () => {
    await importSnapshot();
    const pg = new PostgresRehearsalSession(query, schema);
    const TIMES = ['authorized_at', 'expires_at', 'started_at', 'updated_at'] as const;
    const timeless = (m: object | null) => m && Object.fromEntries(Object.entries(m).filter(([k]) => !(TIMES as readonly string[]).includes(k)));
    const compare = async () => {
      const at = Date.now();
      const postgres = await postgresPaperSpotPreflight(pg, engine, at, pgContext());
      const sqlite = paperSpotPreflightEvidence(engine, at);
      expect(postgres.preflight.checks).toEqual(sqlite.preflight.checks);
      expect({ ...postgres.preflight, checks: undefined, mandate: timeless(postgres.preflight.mandate) })
        .toEqual({ ...sqlite.preflight, checks: undefined, mandate: timeless(sqlite.preflight.mandate) });
      return postgres.preflight;
    };
    expect((await compare()).canRun).toBe(true);
    // Opened in both stores with the PostgreSQL preflight on the open's own unit.
    await sessions().openSpotSession(fence, request, { preflight: (t, q) => postgresPaperSpotPreflightOn(q, engine, t, pgContext()).then(r => r.preflight) });
    authorizePaperSpotSession(engine, fence, request);
    const running = await compare();
    expect(running).toMatchObject({ state: 'RUNNING', canRun: false });
    expect(running.mandate).toMatchObject({ verified: true, capital_ceiling: 4_000 });
    // A stored mandate for a different strategy set: both stores deny the running session for the same reason.
    run(`UPDATE brainos_sessions SET strategy_config_version='retired_strategy@0.9.0'`);
    await query(`UPDATE brainos_sessions SET strategy_config_version='retired_strategy@0.9.0'`);
    const changed = await compare();
    expect(changed.checks.find(c => c.id === 'execution-lane')).toMatchObject({ status: 'BLOCKED',
      detail: 'The deployed strategy set changed after authorization. Close the session and authorize a new one.' });
  });

  it("blocks the open on PostgreSQL's own facts: an unfunded ledger, a halted control or an expired lease", async () => {
    await importSnapshot();
    const pg = new PostgresRehearsalSession(query, schema);
    const blocked = async (id: string) => {
      const { preflight } = await postgresPaperSpotPreflight(pg, engine, Date.now(), pgContext());
      expect(preflight.canRun).toBe(false);
      expect(preflight.checks.find(c => c.id === id)?.status).toBe('BLOCKED');
    };
    const control = String((await query(`SELECT value FROM settings WHERE key='control'`))[0].value);
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [JSON.stringify({ ...JSON.parse(control), emergency: true })]);
    await blocked('owner-control');
    await query(`UPDATE settings SET value=$1 WHERE key='control'`, [control]);
    await query(`UPDATE runtime_leases SET expires_at=1 WHERE name='engine'`);
    await blocked('execution-lane');
    await expect(sessions().openSpotSession(fence, request, { preflight: (t, q) => postgresPaperSpotPreflightOn(q, engine, t, pgContext()).then(r => r.preflight) }))
      .rejects.toThrow();
  });
});
