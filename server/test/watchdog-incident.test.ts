import { describe, expect, it, vi } from 'vitest';
import sentinelWorker, { SentinelCoordinatorDO } from '../../infra/sentinel-worker/index.mjs';
import { recordWatchdogIncident, runWatchdogIncidentProbe, type WatchdogIncidentStore,
  type WatchdogIncidentTransaction } from '../src/ops/watchdogIncident.js';
import { signWatchdogHealth, WATCHDOG_NONCE_HEADER, WATCHDOG_PATH, WATCHDOG_SCHEMA,
  type WatchdogObservation } from '../src/ops/watchdogProtocol.js';

const T = 1_800_000_000_000;
const failed: WatchdogObservation = { status: 'UNKNOWN', reason: 'TRANSPORT_FAILED', tradingAuthority: false };
const healthy = (at: number, protectionAt = at - 100, integrityAt = at - 100): WatchdogObservation & { status: 'HEALTHY' } => ({
  status: 'HEALTHY', tradingAuthority: false, qualificationBreaches: [],
  health: { schema: WATCHDOG_SCHEMA, nonce: 'cd'.repeat(32), generatedAt: at, role: 'LEADER',
    ready: true, paperControl: true, protectionAt, integrityAt },
});

// Serialized transaction fixture; not a claim of a deployed Durable Object.
function storeFixture() {
  const rows = new Map<string, unknown>();
  let tail: Promise<unknown> = Promise.resolve();
  let writes = 0;
  const store: WatchdogIncidentStore = {
    transaction<T>(callback: (tx: WatchdogIncidentTransaction) => Promise<T>): Promise<T> {
      const operation = tail.then(async () => {
        const staged = new Map(rows);
        const result = await callback({
          async get<V>(key: string) { return structuredClone(staged.get(key)) as V | undefined; },
          async put<V>(key: string, value: V) { staged.set(key, structuredClone(value)); writes++; },
        });
        rows.clear(); for (const [key, value] of staged) rows.set(key, value);
        return result;
      });
      tail = operation.catch(() => undefined);
      return operation;
    },
  };
  return { store, writes: () => writes };
}

describe('durable external watchdog incidents', () => {
  it('deduplicates repeated and reordered schedule deliveries without replacing the incident', async () => {
    const { store, writes } = storeFixture();
    const [first, duplicate] = await Promise.all([
      recordWatchdogIncident(store, T, T + 10, failed),
      recordWatchdogIncident(store, T, T + 20, failed),
    ]);
    expect(duplicate).toEqual(first);
    const again = await recordWatchdogIncident(store, T + 60_000, T + 60_010, failed);
    expect(again.active).toMatchObject({ id: first.active?.id, failures: 2 });
    expect(await recordWatchdogIncident(store, T, T + 60_020, healthy(T + 60_020))).toEqual(again);
    expect(writes()).toBe(2);
  });

  it('requires two advancing post-failure checkpoints and resets recovery on failure', async () => {
    const { store } = storeFixture();
    const first = await recordWatchdogIncident(store, T, T, failed);
    const one = await recordWatchdogIncident(store, T + 60_000, T + 60_000, healthy(T + 60_000));
    expect(one.status).toBe('RECOVERING');
    const unchanged = await recordWatchdogIncident(store, T + 65_000, T + 65_000,
      healthy(T + 65_000, T + 59_900, T + 59_900));
    expect(unchanged.active?.id).toBe(first.active?.id);
    const reset = await recordWatchdogIncident(store, T + 180_000, T + 180_000, failed);
    expect(reset.active?.recovery).toBeNull();
    const stale = await recordWatchdogIncident(store, T + 185_000, T + 185_000,
      healthy(T + 185_000, T + 179_999, T + 179_999));
    expect(stale.active?.recovery).toBeNull();
    await recordWatchdogIncident(store, T + 300_000, T + 300_000, healthy(T + 300_000));
    const resolved = await recordWatchdogIncident(store, T + 360_000, T + 360_000, healthy(T + 360_000));
    expect(resolved).toMatchObject({ status: 'HEALTHY', active: null, tradingAuthority: false,
      lastResolved: { id: first.active?.id, failures: 2, resolvedAt: T + 360_000 } });
  });

  it('records signed readiness with a qualification breach as an unresolved incident', async () => {
    const { store } = storeFixture();
    const key = 'ab'.repeat(32);
    const fetcher: typeof fetch = async (_url, init) => Response.json(await signWatchdogHealth(key, {
      schema: WATCHDOG_SCHEMA, nonce: new Headers(init?.headers).get(WATCHDOG_NONCE_HEADER)!,
      generatedAt: T, role: 'LEADER', ready: true, paperControl: true,
      protectionAt: T - 15_001, integrityAt: T - 1,
    }));
    const result = await runWatchdogIncidentProbe(store, T, 'https://monitor.example' + WATCHDOG_PATH, key, fetcher, () => T);
    expect(result).toMatchObject({ status: 'UNHEALTHY', active: { reasons: ['PROTECTION_15S_UNVERIFIED'] },
      tradingAuthority: false });
  });

  it('opens a monitoring continuity incident after a scheduled or observed gap even when the runtime reports healthy', async () => {
    // Check both observed-time and slot-time gaps. Delayed delivery can hide a
    // skipped schedule when only response arrival times are compared.
    for (const clocks of [
      { firstAt: T, nextSlot: T + 120_000, nextAt: T + 120_001 },
      { firstAt: T + 120_000, nextSlot: T + 180_000, nextAt: T + 180_000 },
    ]) {
      const { store } = storeFixture();
      const initial = await recordWatchdogIncident(store, T, clocks.firstAt, healthy(clocks.firstAt));
      expect(initial).toMatchObject({ status: 'HEALTHY', active: null });
      const gap = await recordWatchdogIncident(store, clocks.nextSlot, clocks.nextAt, healthy(clocks.nextAt));
      expect(gap).toMatchObject({ status: 'UNHEALTHY', tradingAuthority: false, lastResolved: null,
        active: { failures: 1, reasons: ['WATCHDOG_OBSERVATION_GAP'], recovery: null, lastFailureAt: clocks.nextAt } });
      const duplicate = await recordWatchdogIncident(store, clocks.nextSlot, clocks.nextAt + 1, healthy(clocks.nextAt + 1));
      expect(duplicate).toEqual(gap);
      const firstRecoverySlot = clocks.nextSlot + 60_000;
      const firstRecoveryAt = clocks.nextAt + 60_000;
      const one = await recordWatchdogIncident(store, firstRecoverySlot, firstRecoveryAt, healthy(firstRecoveryAt));
      expect(one.status).toBe('RECOVERING');
      // An observed gap during recovery invalidates the previous confirmation.
      const interruptedAt = firstRecoveryAt + 180_000;
      const interruptedSlot = firstRecoverySlot + 180_000;
      const interrupted = await recordWatchdogIncident(store, interruptedSlot, interruptedAt, healthy(interruptedAt));
      expect(interrupted).toMatchObject({ status: 'UNHEALTHY', active: { id: gap.active?.id,
        failures: 2, reasons: ['WATCHDOG_OBSERVATION_GAP'], recovery: null }, lastResolved: null });
      const again = await recordWatchdogIncident(store, interruptedSlot + 60_000, interruptedAt + 60_000,
        healthy(interruptedAt + 60_000));
      expect(again.status).toBe('RECOVERING');
      const resolved = await recordWatchdogIncident(store, interruptedSlot + 120_000, interruptedAt + 120_000,
        healthy(interruptedAt + 120_000));
      expect(resolved).toMatchObject({ status: 'HEALTHY', active: null, tradingAuthority: false,
        lastResolved: { id: gap.active?.id, failures: 2 } });
    }
    // Exactly at the continuity threshold is still within the observation budget.
    const { store } = storeFixture();
    await recordWatchdogIncident(store, T, T, healthy(T));
    expect(await recordWatchdogIncident(store, T + 120_000, T + 120_000, healthy(T + 120_000)))
      .toMatchObject({ status: 'HEALTHY', active: null });
  });

  it('does not certify a signed sample that expires between probe verification and durable recording', async () => {
    const { store } = storeFixture();
    await recordWatchdogIncident(store, T, T, failed);
    const firstRecovery = await recordWatchdogIncident(store, T + 60_000, T + 60_000, healthy(T + 60_000));
    expect(firstRecovery.status).toBe('RECOVERING');
    const expiredSlot = T + 120_000;
    const key = 'ab'.repeat(32);
    const delayedRecord = async (slot: number, delay: number, protectionAge: number, integrityAge = 100) => {
      const fetcher: typeof fetch = async (_url, init) => Response.json(await signWatchdogHealth(key, {
        ...healthy(slot, slot - protectionAge, slot - integrityAge).health,
        nonce: new Headers(init?.headers).get(WATCHDOG_NONCE_HEADER)!,
      }));
      const clocks = [slot, slot, slot + delay];
      return runWatchdogIncidentProbe(store, slot, 'https://monitor.example' + WATCHDOG_PATH, key, fetcher, () => clocks.shift()!);
    };
    const stale = await delayedRecord(expiredSlot, 30_001, 100);
    expect(stale).toMatchObject({ status: 'UNKNOWN', tradingAuthority: false, lastResolved: null,
      active: { id: firstRecovery.active?.id, failures: 2, reasons: ['UNVERIFIED_RESPONSE'], recovery: null } });
    // The signature is still fresh, but the protection/integrity checkpoints
    // expired after the probe. Neither may count as recovery evidence.
    const breached = await delayedRecord(T + 150_000, 2_000, 14_000, 119_000);
    expect(breached).toMatchObject({ status: 'UNHEALTHY', tradingAuthority: false, lastResolved: null,
      active: { id: firstRecovery.active?.id, failures: 3,
        reasons: ['INTEGRITY_120S_UNVERIFIED', 'PROTECTION_15S_UNVERIFIED'], recovery: null } });
    const futureSlot = T + 180_000;
    expect(await recordWatchdogIncident(store, futureSlot, futureSlot, healthy(futureSlot + 1)))
      .toMatchObject({ status: 'UNKNOWN', active: { reasons: ['UNVERIFIED_RESPONSE'], failures: 4 } });
  });

  it('routes a scheduled slot only to the internal Durable Object binding', async () => {
    const requests: { input: string; init: RequestInit }[] = [];
    const env = { MIA_WATCHDOG_URL: '', MIA_WATCHDOG_KEY: '',
      SENTINEL_COORDINATOR: { idFromName: (name: string) => name, get: (id: unknown) => {
        expect(id).toBe('brainos-watchdog-v1');
        return { fetch: async (input: string, init: RequestInit) => {
          requests.push({ input, init }); return new Response(null, { status: 204 });
        } };
      } },
    };
    await sentinelWorker.scheduled({ scheduledTime: T }, env);
    expect(requests).toEqual([{ input: 'https://sentinel.internal/tick', init: { method: 'POST', body: String(T) } }]);
    const { store } = storeFixture();
    const coordinator = new SentinelCoordinatorDO({ storage: store }, env);
    expect((await coordinator.fetch(new Request('https://sentinel.internal/tick'))).status).toBe(404);
    expect((await coordinator.fetch(new Request('https://sentinel.internal/tick', { method: 'POST', body: 'not-a-slot' }))).status).toBe(400);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(T);
      expect((await coordinator.fetch(new Request('https://sentinel.internal/tick', { method: 'POST', body: String(T) }))).status).toBe(204);
      expect(await recordWatchdogIncident(store, T, T, healthy(T))).toMatchObject({
        status: 'UNKNOWN', active: { reasons: ['INVALID_CONFIG'] }, tradingAuthority: false,
      });
    } finally { vi.useRealTimers(); }
  });

  it('refuses invalid schedule times and regressing observation clocks without overwriting state', async () => {
    const { store, writes } = storeFixture();
    await recordWatchdogIncident(store, T, T + 100, failed);
    await expect(recordWatchdogIncident(store, T + 1, T + 2, failed)).rejects.toThrow(/Regressing/);
    await expect(recordWatchdogIncident(store, T + 1000, T, failed)).rejects.toThrow(/schedule clock/);
    await expect(recordWatchdogIncident(store, T, T + 120_001, failed)).rejects.toThrow(/schedule clock/);
    expect(writes()).toBe(1);
  });
});
