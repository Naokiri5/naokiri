/**
 * BrainOS G3: the engine's paper spot preflight (ops/sessionPreflight.ts paperSpotPreflightEvidence) gathered from the
 * PostgreSQL rehearsal store. The checks themselves are the shared pure projection (paperSpotPreflightFrom), and a RUNNING
 * session's entry denial is the shared rule (paperSpotEntry.ts entryDenialFrom) over this store's facts.
 * Not wired to the runtime: SQLite stays the only authoritative writer.
 *
 * The owner's step-up method is not in the trading database and is supplied by the caller (the identity store); the
 * deployed strategy set is read in process, as the incumbent does. Per-position protection judges this store's stops against the
 * in-process market, exactly as protectPositions does.
 */
import { config } from '../config.js';
import { controlAuthorityFrom, type ControlState } from '../core/mode.js';
import { positionProtectionFrom } from '../exec/oms.js';
import { paperRecoveryQueries } from '../exec/recoveryContract.js';
import { PAPER_STOP_TYPE, VENUE } from '../exec/paperOrders.js';
import { postgresBookings } from '../exec/postgresSettlement.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { postgresReconciliationFacts } from '../portfolio/postgresReconciliation.js';
import { foldSessionCapital } from '../portfolio/sessionCapital.js';
import { postgresOpenPositions } from '../risk/postgresGate.js';
import { postgresCurrentPolicy } from '../risk/postgresPolicy.js';
import type { stepUpMethod } from '../security/stepUp.js';
import { ownsFenceAt, type LeaseFence } from './leaseContract.js';
import { entryDenialFrom } from './paperSpotEntry.js';
import { readSessionRow } from './postgresDurableSession.js';
import { readPostgresCheckpoint } from './postgresLaneCheckpoint.js';
import { readPostgresLease } from './postgresLease.js';
import type { PgQuery } from './postgresMigration.js';
import type { PostgresRehearsalSession } from './postgresRehearsalSession.js';
import { postgresRuntimeIntegrity } from './postgresRuntimeIntegrity.js';
import { currentProtectionCheckpoint, protectionCheckpointMatchesMonitor } from './protectionHealth.js';
import type { EngineView } from './readiness.js';
import { paperMonitoring, paperSpotPreflightFrom, type PaperSpotFacts } from './sessionPreflight.js';
import { mandateCapitalFrom, mandateEntryDenialWith, sessionMandate, strategyConfigVersion } from './tradingMandate.js';

export interface PostgresPreflightContext {
  /** The owner's step-up method; held by the identity store, not the trading database. */
  stepUp: ReturnType<typeof stepUpMethod>;
  /** Market time for the per-position protection verdict (protectPositions' asOf); defaults to `at`. */
  positionAsOf?: number;
  /** Defaults to config.offline. */
  offline?: boolean;
}

const recovery = paperRecoveryQueries('postgres');

/** The preflight on the caller's query (a read-only snapshot, or a unit such as openSpotSession that holds its locks). */
export async function postgresPaperSpotPreflightOn(query: PgQuery, engine: EngineView, at: number, ctx: PostgresPreflightContext) {
  const offline = ctx.offline ?? config.offline;
  const session = await readSessionRow(query, false);
  const controlRow = (await query(`SELECT value FROM settings WHERE key='control'`))[0];
  // A missing control setting is the default (OBSERVE); malformed JSON throws, as the incumbent getSetting did.
  const control = controlAuthorityFrom(controlRow ? JSON.parse(String(controlRow.value)) as Partial<ControlState> : {}).control;
  const policyVersion = (await postgresCurrentPolicy(query))?.version ?? null;
  const lease = await readPostgresLease(query, 'engine');
  const integrity = !offline && lease ? await postgresRuntimeIntegrity(query, at, lease) : null;
  const recon = await postgresReconciliationFacts(query);
  const account = { ledger: recon.ledger, unresolved: recon.unresolvedOrders, fillGaps: recon.fillEvidenceMismatches };
  const checkpoint = await readPostgresCheckpoint(query, 'protection');
  /** hasCurrentProtection on this store: the fence still owns the lease and its protection checkpoint is current. */
  const protectionCurrent = (fence: LeaseFence, monitorAt?: number) => !!lease && ownsFenceAt(lease, fence, at) &&
    currentProtectionCheckpoint(checkpoint, fence, at) && (monitorAt === undefined || protectionCheckpointMatchesMonitor(checkpoint, monitorAt));
  const monitoring = paperMonitoring(engine, at, lease, !!lease && protectionCurrent(lease, engine.lastMonitorAt), offline);

  let protection: PaperSpotFacts['protection'] = null;
  if (monitoring) {
    const positions = await postgresOpenPositions(query, PAPER_ACCOUNT);
    const stops = new Map<string, { exists: boolean; canonical: boolean }>();
    for (const p of positions) {
      const exists = (await query(`SELECT 1 FROM orders WHERE position_id=$1 AND purpose='PROTECTIVE_STOP' AND status='ACTIVE' LIMIT 1`, [p.id])).length > 0;
      const canonical = (await query(recovery.activeStop, [PAPER_ACCOUNT, p.id, VENUE, PAPER_STOP_TYPE])).length > 0;
      stops.set(p.id, { exists, canonical });
    }
    protection = positionProtectionFrom(positions, id => stops.get(id)!, ctx.positionAsOf ?? at);
  }

  const mandate = session ? sessionMandate(session) : null;
  let capital: PaperSpotFacts['capital'] = null;
  if (mandate) {
    // A failed read aborts this transaction, so it propagates (the caller refuses); a fold that does not verify is unverified.
    const bookings = await postgresBookings(query, mandate.authorized_at);
    capital = mandateCapitalFrom(() => foldSessionCapital(bookings, mandate.authorized_at, at));
  }
  const [exposure] = await query(`SELECT COALESCE(SUM(qty * entry_price),0) AS e FROM positions WHERE account=$1 AND status='OPEN'`, [PAPER_ACCOUNT]);
  const openExposure = Number(exposure?.e ?? 0);

  const activeDenial = session?.state === 'RUNNING' ? entryDenialFrom({
    session: () => session,
    offline: () => offline,
    unreconciled: () => recon.unresolvedOrders,
    ledger: () => recon.ledger,
    fillGaps: () => recon.fillEvidenceMismatches,
    mandateDenial: s => mandateEntryDenialWith(s, at, undefined, { policyVersion, strategyConfigVersion: strategyConfigVersion() }),
    leaseOwned: f => ownsFenceAt(lease, f, at),
    control: () => control,
    policyPresent: () => policyVersion !== null,
    protectionCurrent: f => protectionCurrent(f),
    // Integrity was measured for the current lease; any other fence has none.
    integrityOk: f => integrity?.ok === true && !!lease && f.holder === lease.holder && f.epoch === lease.epoch && f.acquired_at === lease.acquired_at,
  }, lease, at) : null;

  const facts: PaperSpotFacts = { session, control, policyVersion, stepUp: ctx.stepUp, lease, offline, integrity, activeDenial,
    account, monitoring, protection, capital, openExposure };
  return { ...paperSpotPreflightFrom(engine, at, facts), facts };
}

/** The preflight under one read-only snapshot at the given time. */
export async function postgresPaperSpotPreflight(session: PostgresRehearsalSession, engine: EngineView, at: number, ctx: PostgresPreflightContext) {
  return session.readSnapshot(query => postgresPaperSpotPreflightOn(query, engine, at, ctx));
}
