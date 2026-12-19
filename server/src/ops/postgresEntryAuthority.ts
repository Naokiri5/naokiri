/**
 * BrainOS G3: the entry authority (ops/paperSpotEntry.ts paperSpotEntryDenial) on the PostgreSQL rehearsal store: this
 * store's facts fed to the shared rule (entryDenialFrom), so both stores reach the same denial in the same order. Used by
 * the PostgreSQL preflight and, under the booking unit's locks, by the PostgreSQL entry settlement.
 */
import { controlAuthorityFrom, type ControlState } from '../core/mode.js';
import { postgresReconciliationFacts } from '../portfolio/postgresReconciliation.js';
import { postgresCurrentPolicy } from '../risk/postgresPolicy.js';
import { ownsFenceAt, type LeaseFence } from './leaseContract.js';
import { entryDenialFrom, type SessionEntry } from './paperSpotEntry.js';
import { readSessionRow } from './postgresDurableSession.js';
import { readPostgresCheckpoint } from './postgresLaneCheckpoint.js';
import { readPostgresLease } from './postgresLease.js';
import type { PgQuery } from './postgresMigration.js';
import { config } from '../config.js';
import { postgresRuntimeIntegrity } from './postgresRuntimeIntegrity.js';
import { currentProtectionCheckpoint, protectionCheckpointMatchesMonitor } from './protectionHealth.js';
import { mandateEntryDenialWith, strategyConfigVersion } from './tradingMandate.js';

/** The entry-authority facts of this store at `at` (session, owner control, policy, lease, integrity, reconciliation, checkpoint). */
export async function readPostgresAuthorityFacts(query: PgQuery, at: number, requestedOffline: boolean) {
  // A caller can only make the checks stricter: offline skips protection and integrity, so it holds only when the
  // runtime itself is offline (config.offline, as the incumbent reads it at the gate).
  const offline = requestedOffline && config.offline;
  const session = await readSessionRow(query, false);
  const controlRow = (await query(`SELECT value FROM settings WHERE key='control'`))[0];
  // A missing control setting is the default (OBSERVE); malformed JSON throws, as the incumbent getSetting did.
  const control = controlAuthorityFrom(controlRow ? JSON.parse(String(controlRow.value)) as Partial<ControlState> : {}).control;
  const policyVersion = (await postgresCurrentPolicy(query))?.version ?? null;
  const lease = await readPostgresLease(query, 'engine');
  const integrity = !offline && lease ? await postgresRuntimeIntegrity(query, at, lease) : null;
  const recon = await postgresReconciliationFacts(query);
  const checkpoint = await readPostgresCheckpoint(query, 'protection');
  /** hasCurrentProtection on this store: the fence still owns the lease and its protection checkpoint is current. */
  const protectionCurrent = (fence: LeaseFence, monitorAt?: number) => !!lease && ownsFenceAt(lease, fence, at) &&
    currentProtectionCheckpoint(checkpoint, fence, at) && (monitorAt === undefined || protectionCheckpointMatchesMonitor(checkpoint, monitorAt));
  return { at, offline, session, control, policyVersion, lease, integrity, recon, protectionCurrent };
}
export type PostgresAuthorityFacts = Awaited<ReturnType<typeof readPostgresAuthorityFacts>>;

/** paperSpotEntryDenial on this store's facts: the shared rule, the same order and reasons. */
export function postgresEntryDenial(f: PostgresAuthorityFacts, fence: LeaseFence | null, entryCreatedAt?: number, entry?: SessionEntry) {
  const { at, lease, integrity, recon } = f;
  return entryDenialFrom({
    session: () => f.session,
    offline: () => f.offline,
    unreconciled: () => recon.unresolvedOrders,
    ledger: () => recon.ledger,
    fillGaps: () => recon.fillEvidenceMismatches,
    mandateDenial: s => mandateEntryDenialWith(s, at, entry, { policyVersion: f.policyVersion, strategyConfigVersion: strategyConfigVersion() }),
    leaseOwned: fc => ownsFenceAt(lease, fc, at),
    control: () => f.control,
    policyPresent: () => f.policyVersion !== null,
    protectionCurrent: fc => f.protectionCurrent(fc),
    // Integrity was measured for the current lease; any other fence has none.
    integrityOk: fc => integrity?.ok === true && !!lease && fc.holder === lease.holder && fc.epoch === lease.epoch && fc.acquired_at === lease.acquired_at,
  }, fence, at, entryCreatedAt);
}
