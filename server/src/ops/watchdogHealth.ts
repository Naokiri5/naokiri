import { config } from '../config.js';
import { controlAuthority } from '../core/mode.js';
import { isDbOpen, readOnlySnapshot } from '../db/db.js';
import { currentLease } from './lease.js';
import { ownsFenceAt } from './leaseContract.js';
import { laneCheckpoint } from './laneCheckpoint.js';
import { currentProtectionCheckpoint, currentProtectionHeartbeat, protectionCheckpointMatchesMonitor } from './protectionHealth.js';
import { readiness, type EngineView } from './readiness.js';
import { runtimeIntegrityStatus } from './runtimeIntegrity.js';
import { isShuttingDown } from './shutdown.js';
import { WATCHDOG_SCHEMA, validWatchdogKey, type WatchdogHealth } from './watchdogProtocol.js';

/** Separate, optional machine-monitoring secret; never reuse worker evidence keys. */
export function configuredWatchdogKey(): string | null {
  const key = process.env.MIA_WATCHDOG_KEY;
  return validWatchdogKey(key) && !Buffer.from(key, 'hex').equals(config.evidenceKey) ? key : null;
}

/** Observe the existing readiness/protection/lease evidence in one query-only
 * snapshot. No probe repairs state, opens a DB, executes an order or grants access. */
export function observeWatchdogHealth(engine: EngineView, nonce: string, at = Date.now()): WatchdogHealth {
  const base: WatchdogHealth = {schema:WATCHDOG_SCHEMA, nonce, generatedAt:at,
    role:config.offline ? 'OFFLINE' : engine.role, ready:false, paperControl:false, protectionAt:null, integrityAt:null};
  if (config.offline || isShuttingDown() || !isDbOpen() || !Number.isSafeInteger(at) || at <= 0) return base;
  try {
    return readOnlySnapshot(() => {
      const {control, unavailableMode} = controlAuthority();
      const paperControl = !unavailableMode && control.mode === 'PAPER' && control.emergency === false && control.pausedNewOrders === false;
      const lease = currentLease('engine');
      const current = !!lease && engine.running && engine.role === 'LEADER' && lease.holder === engine.instanceId && ownsFenceAt(lease,lease,at);
      if (!current || !lease) return {...base, paperControl};
      const checkpoint = laneCheckpoint('protection');
      const protectionAt = currentProtectionCheckpoint(checkpoint,lease,at) &&
        currentProtectionHeartbeat(engine.lastMonitorAt,engine.monitorFailing,at) &&
        protectionCheckpointMatchesMonitor(checkpoint,engine.lastMonitorAt) ? checkpoint!.finished_at : null;
      const integrity = runtimeIntegrityStatus(at,lease);
      const integrityAt = integrity.ok && integrity.record ? integrity.record.checkedAt : null;
      const ready = paperControl && protectionAt !== null && integrityAt !== null &&
        engine.lastTickerAt > 0 && engine.lastScanAt > 0 && readiness(engine,at).ready;
      return {...base,paperControl,protectionAt,integrityAt,ready};
    });
  } catch { return base; }
}
