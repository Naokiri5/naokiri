import { pollWatchdog, watchdogQualificationBreaches, WATCHDOG_MAX_AGE_MS, type WatchdogObservation } from './watchdogProtocol.js';

/** External monitoring state only. This store is never a financial ledger,
 * a readiness authority, an OMS, or a source of execution permission. */
export const WATCHDOG_INCIDENT_KEY = 'mia.watchdog.incident.v1';
const MAX_SCHEDULE_DELAY_MS = 120_000;
// The external observer should sample every minute. Missing more than two
// minutes of observations is a monitoring-continuity failure, even if the
// next signed runtime sample looks healthy. This is NOT an OMS readiness rule.
const MAX_OBSERVATION_GAP_MS = 120_000;
const validClock = (n: number) => Number.isSafeInteger(n) && n > 0;

interface Incident {
  id: string;
  openedAt: number;
  lastFailureAt: number;
  failures: number;
  reasons: string[];
  recovery: { protectionAt: number; integrityAt: number } | null;
}
export interface WatchdogIncidentState {
  schema: typeof WATCHDOG_INCIDENT_KEY;
  lastSlot: number;
  observedAt: number;
  status: 'HEALTHY' | 'UNHEALTHY' | 'UNKNOWN' | 'RECOVERING';
  active: Incident | null;
  lastResolved: { id: string; openedAt: number; resolvedAt: number; failures: number } | null;
  tradingAuthority: false;
}
export interface WatchdogIncidentTransaction {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}
export interface WatchdogIncidentStore {
  transaction<T>(callback: (tx: WatchdogIncidentTransaction) => Promise<T>): Promise<T>;
}

/** One atomic state update per schedule slot. External I/O occurs before this
 * transaction; a storage retry never repeats a probe or notification. */
export async function recordWatchdogIncident(store: WatchdogIncidentStore, slot: number, at: number,
  observation: WatchdogObservation): Promise<WatchdogIncidentState> {
  if (!validClock(slot) || !validClock(at) || slot > at || at - slot > MAX_SCHEDULE_DELAY_MS)
    throw new Error('Invalid watchdog schedule clock');
  // The probe verifies receipt freshness before durable storage is updated.
  // A delayed invocation must not use an already expired signed sample to
  // certify health or close an incident.
  const sample: WatchdogObservation = observation.status !== 'UNKNOWN' && (!validClock(observation.health.generatedAt) ||
      observation.health.generatedAt > at || at - observation.health.generatedAt > WATCHDOG_MAX_AGE_MS)
    ? { status: 'UNKNOWN', reason: 'UNVERIFIED_RESPONSE', tradingAuthority: false } : observation;
  return store.transaction(async tx => {
    const previous = await tx.get<WatchdogIncidentState>(WATCHDOG_INCIDENT_KEY);
    if (previous && (previous.schema !== WATCHDOG_INCIDENT_KEY || !validClock(previous.lastSlot) ||
        !validClock(previous.observedAt) || previous.lastSlot > previous.observedAt ||
        previous.observedAt - previous.lastSlot > MAX_SCHEDULE_DELAY_MS || previous.tradingAuthority !== false))
      throw new Error('Invalid persisted watchdog incident state');
    if (previous && slot <= previous.lastSlot) return previous;
    if (previous && at < previous.observedAt) throw new Error('Regressing watchdog observation clock');

    const observationGap = !!previous && (at - previous.observedAt > MAX_OBSERVATION_GAP_MS ||
      slot - previous.lastSlot > MAX_OBSERVATION_GAP_MS);
    const next: WatchdogIncidentState = {
      schema: WATCHDOG_INCIDENT_KEY, lastSlot: slot, observedAt: at,
      status: sample.status, active: previous?.active ?? null,
      lastResolved: previous?.lastResolved ?? null, tradingAuthority: false,
    };
    const reasons = sample.status === 'UNKNOWN' ? [sample.reason] :
      [...(sample.status === 'UNHEALTHY' ? ['RUNTIME_NOT_READY'] : []), ...sample.qualificationBreaches,
        ...watchdogQualificationBreaches(sample.health, at)];
    if (observationGap) reasons.push('WATCHDOG_OBSERVATION_GAP');
    if (reasons.length) {
      const prior = next.active;
      next.active = {
        id: prior?.id ?? 'watchdog:' + slot, openedAt: prior?.openedAt ?? at,
        lastFailureAt: at, failures: (prior?.failures ?? 0) + 1,
        reasons: [...new Set(reasons)].sort(), recovery: null,
      };
      next.status = sample.status === 'UNKNOWN' ? 'UNKNOWN' : 'UNHEALTHY';
    } else if (next.active) {
      // An authenticated ready response alone is insufficient to prove recovery.
      // Both independent checkpoints must advance after the last failure and
      // again on a later schedule slot. A stale-but-signed response cannot close it.
      next.status = 'RECOVERING';
      if (sample.status === 'HEALTHY') {
        const { protectionAt, integrityAt } = sample.health;
        const incident = next.active;
        if (protectionAt !== null && integrityAt !== null &&
            protectionAt > incident.lastFailureAt && integrityAt > incident.lastFailureAt &&
            protectionAt <= at && integrityAt <= at) {
          const prior = incident.recovery;
          if (!prior) next.active = { ...incident, recovery: { protectionAt, integrityAt } };
          else if (protectionAt > prior.protectionAt && integrityAt > prior.integrityAt) {
            next.lastResolved = { id: incident.id, openedAt: incident.openedAt, resolvedAt: at, failures: incident.failures };
            next.active = null;
            next.status = 'HEALTHY';
          }
        }
      }
    }
    await tx.put(WATCHDOG_INCIDENT_KEY, next);
    return next;
  });
}

/** Uses the existing nonce-bound signed HTTPS probe, not a new protocol. */
export async function runWatchdogIncidentProbe(store: WatchdogIncidentStore, slot: number, url: string, key: string,
  fetcher: typeof fetch = fetch, clock = Date.now): Promise<WatchdogIncidentState> {
  const started = clock();
  if (!validClock(slot) || !validClock(started) || slot > started || started - slot > MAX_SCHEDULE_DELAY_MS)
    throw new Error('Invalid watchdog schedule clock');
  const observation = await pollWatchdog(url, key, fetcher, clock);
  return recordWatchdogIncident(store, slot, clock(), observation);
}
