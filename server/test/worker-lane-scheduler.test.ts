import { describe, expect, it } from 'vitest';
import { WorkerLaneScheduler } from '../src/workers/laneScheduler.js';

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
describe('canonical analytical lane scheduling', () => {
  it('reserves HOT capacity when WARM work saturates the shared pool', async () => {
    const scheduler = new WorkerLaneScheduler(4, 2, 10);
    const gate = deferred();
    const entered: string[] = [];
    const warm = Array.from({ length: 4 }, (_, i) => scheduler.schedule('WARM', async () => {
      entered.push('warm' + i);
      await gate.promise;
    }));
    try {
      await scheduler.schedule('HOT', () => { entered.push('hot'); });
      expect(entered).toEqual(['warm0', 'warm1', 'hot']);
    } finally { gate.release(); await Promise.all(warm); }
    expect(entered).toEqual(['warm0', 'warm1', 'hot', 'warm2', 'warm3']);
  });
  it('bounds waiting work and admits HOT despite WARM queue backpressure', async () => {
    const scheduler = new WorkerLaneScheduler(2, 1, 1);
    const gate = deferred();
    const a = scheduler.schedule('WARM', () => gate.promise);
    const b = scheduler.schedule('WARM', () => gate.promise);
    try {
      await expect(scheduler.schedule('WARM', () => 0)).rejects.toThrow('QUEUE_FULL');
      await expect(scheduler.schedule('HOT', () => 42)).resolves.toBe(42);
    } finally { gate.release(); await Promise.all([a, b]); }
  });
});
