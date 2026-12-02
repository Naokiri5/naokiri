import { record } from '../core/latency.js';

export type ComputeLane = 'HOT' | 'WARM';

/**
 * One process-wide bounded analytical scheduler. HOT can use unused WARM
 * capacity; WARM can never borrow reserved HOT capacity. This is cooperative
 * scheduling, not CPU-thread isolation: synchronous evaluators cannot be
 * interrupted by JavaScript timers. Yield before each job to let protection
 * and I/O progress; discard computations that complete beyond their budget.
 */
export class WorkerLaneScheduler {
  private readonly queues: Record<ComputeLane, Array<() => void>> = { HOT: [], WARM: [] };
  private active = 0;
  private warm = 0;
  constructor(private readonly max = 16, private readonly reservedHot = 6, private readonly queueLimit = 256) {
    if (![max, reservedHot, queueLimit].every(Number.isSafeInteger) ||
        max < 2 || reservedHot < 1 || reservedHot >= max || queueLimit < 1) throw new Error('INVALID_LANE_LIMIT');
  }

  schedule<T>(lane: ComputeLane, work: () => Promise<T> | T): Promise<T> {
    if (this.queues[lane].length >= this.queueLimit) return Promise.reject(new Error('QUEUE_FULL'));
    const enqueued = performance.now();
    return new Promise<T>((resolve, reject) => {
      this.queues[lane].push(() => {
        this.active++;
        if (lane === 'WARM') this.warm++;
        setImmediate(() => {
          const started = performance.now();
          record(`qci.worker.${lane.toLowerCase()}.queue`, started - enqueued);
          Promise.resolve().then(work).then(resolve, reject).finally(() => {
            record(`qci.worker.${lane.toLowerCase()}.execute`, performance.now() - started);
            this.active--;
            if (lane === 'WARM') this.warm--;
            this.pump();
          });
        });
      });
      this.pump();
    });
  }

  private pump() {
    while (this.active < this.max) {
      const job = this.queues.HOT.shift() ??
        (this.warm < this.max - this.reservedHot ? this.queues.WARM.shift() : undefined);
      if (!job) break;
      job();
    }
  }
}
