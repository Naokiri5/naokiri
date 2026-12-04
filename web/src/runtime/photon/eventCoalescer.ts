/**
 * PHOTON event coalescer (Project REFINEMENT PH-05).
 *
 * Stream topics trigger authoritative refetches. A plain trailing debounce restarts on every event, so sustained
 * traffic (for example ticker updates more often than the quiet period) could postpone a refresh indefinitely and
 * leave a view showing old state. This coalescer still merges a burst into one refresh after `quietMs` without
 * events, but never waits longer than `maxWaitMs` from the first event of the burst.
 *
 * Display scheduling only: it never drops the refresh itself, and it never decides anything about trading.
 */
export interface CoalescerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

export const DEFAULT_QUIET_MS = 600;
export const DEFAULT_MAX_WAIT_MS = 2_000;

const browserClock: CoalescerClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (id) => window.clearTimeout(id),
};

export interface EventCoalescer {
  /** Record one event; the flush runs at most once per burst. */
  signal(): void;
  /** Drop any pending flush (unmount or scope change). */
  cancel(): void;
  readonly pending: boolean;
}

export function createEventCoalescer(flush: () => void, opts: { quietMs?: number; maxWaitMs?: number; clock?: CoalescerClock } = {}): EventCoalescer {
  const quietMs = opts.quietMs ?? DEFAULT_QUIET_MS;
  const maxWaitMs = Math.max(opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS, quietMs);
  const clock = opts.clock ?? browserClock;
  let timer: number | null = null;
  let burstStartedAt: number | null = null;
  const fire = () => {
    timer = null;
    burstStartedAt = null;
    flush();
  };
  return {
    signal() {
      const now = clock.now();
      if (burstStartedAt === null) burstStartedAt = now;
      if (timer !== null) clock.clearTimeout(timer);
      const untilDeadline = burstStartedAt + maxWaitMs - now;
      timer = clock.setTimeout(fire, Math.max(0, Math.min(quietMs, untilDeadline)));
    },
    cancel() {
      if (timer !== null) clock.clearTimeout(timer);
      timer = null;
      burstStartedAt = null;
    },
    get pending() { return timer !== null; },
  };
}
