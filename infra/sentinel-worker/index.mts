import { runWatchdogIncidentProbe, type WatchdogIncidentStore } from '../../server/src/ops/watchdogIncident.js';

/** Source-only adapter for a separately authorized external monitoring Worker.
 * No public fetch handler, venue credentials, trading methods or deployment
 * configuration. Bind one SQLite-backed Durable Object per monitored runtime. */
interface SentinelEnvironment {
  MIA_WATCHDOG_URL: string;
  MIA_WATCHDOG_KEY: string;
  SENTINEL_COORDINATOR: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(input: string, init: RequestInit): Promise<Response> };
  };
}

export class SentinelCoordinatorDO {
  constructor(private readonly state: { storage: WatchdogIncidentStore }, private readonly env: SentinelEnvironment) {}
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/tick')
      return new Response(null, { status: 404 });
    const raw = await request.text();
    if (!/^[0-9]{1,16}$/.test(raw)) return new Response(null, { status: 400 });
    try {
      await runWatchdogIncidentProbe(this.state.storage, Number(raw), this.env.MIA_WATCHDOG_URL, this.env.MIA_WATCHDOG_KEY);
      return new Response(null, { status: 204 });
    } catch {
      // No raw exception, URL, signature or key is exposed.
      return new Response(null, { status: 503 });
    }
  }
}

export default {
  async scheduled(event: { scheduledTime: number }, env: SentinelEnvironment) {
    const stub = env.SENTINEL_COORDINATOR.get(env.SENTINEL_COORDINATOR.idFromName('brainos-watchdog-v1'));
    const result = await stub.fetch('https://sentinel.internal/tick', { method: 'POST', body: String(event.scheduledTime) });
    if (!result.ok) throw new Error('External watchdog incident tick failed');
  },
};
