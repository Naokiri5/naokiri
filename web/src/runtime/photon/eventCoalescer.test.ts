import { describe, expect, it, vi } from 'vitest';
import { createEventCoalescer, type CoalescerClock } from './eventCoalescer';

/** Deterministic fake clock: timers fire only when `advance` passes their due time. */
function fakeClock() {
  let now = 0, next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: CoalescerClock = {
    now: () => now,
    setTimeout: (fn, ms) => { const id = next++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]); now = due[1].at; due[1].fn();
    }
    now = end;
  };
  return { clock, advance };
}

describe('createEventCoalescer', () => {
  it('merges a burst into one flush after the quiet period', () => {
    const { clock, advance } = fakeClock();
    let flushes = 0;
    const c = createEventCoalescer(() => flushes++, { quietMs: 600, maxWaitMs: 2000, clock });
    c.signal(); advance(100); c.signal(); advance(100); c.signal();
    advance(599); expect(flushes).toBe(0);
    advance(1); expect(flushes).toBe(1);
    expect(c.pending).toBe(false);
  });

  it('never postpones a refresh beyond maxWait under sustained traffic', () => {
    const { clock, advance } = fakeClock();
    const at: number[] = [];
    const c = createEventCoalescer(() => at.push(clock.now()), { clock });
    // An event every 300 ms for 7 s: a plain trailing debounce would never fire.
    for (let t = 0; t < 7000; t += 300) { c.signal(); advance(300); }
    expect(at).toEqual([2000, 4100, 6200]);
    advance(300);
    expect(at).toEqual([2000, 4100, 6200, 7500]);
  });

  it('leaves a deadline timer in place when more events reach the same cap', () => {
    const { clock, advance } = fakeClock();
    const setTimeout = vi.spyOn(clock, 'setTimeout');
    const flush = vi.fn();
    const c = createEventCoalescer(flush, { clock });
    c.signal();
    for (let i = 0; i < 3; i++) { advance(500); c.signal(); }
    expect(setTimeout).toHaveBeenCalledTimes(4);
    advance(499); c.signal(); c.signal();
    expect(setTimeout).toHaveBeenCalledTimes(4);
    expect(flush).not.toHaveBeenCalled();
    advance(1);
    expect(flush).toHaveBeenCalledOnce();
  });

  it('starts a new burst window after each flush', () => {
    const { clock, advance } = fakeClock();
    let flushes = 0;
    const c = createEventCoalescer(() => flushes++, { quietMs: 600, maxWaitMs: 2000, clock });
    c.signal(); advance(600); expect(flushes).toBe(1);
    advance(5000);
    c.signal(); advance(599); expect(flushes).toBe(1);
    advance(1); expect(flushes).toBe(2);
  });

  it('cancel drops a pending flush and resets the burst', () => {
    const { clock, advance } = fakeClock();
    let flushes = 0;
    const c = createEventCoalescer(() => flushes++, { quietMs: 600, maxWaitMs: 2000, clock });
    c.signal(); advance(300); c.cancel();
    advance(10_000); expect(flushes).toBe(0);
    expect(c.pending).toBe(false);
    c.signal(); advance(599); expect(flushes).toBe(0);
    advance(1); expect(flushes).toBe(1);
  });

  it('treats a maxWait shorter than the quiet period as the quiet period', () => {
    const { clock, advance } = fakeClock();
    let flushes = 0;
    const c = createEventCoalescer(() => flushes++, { quietMs: 600, maxWaitMs: 100, clock });
    c.signal(); advance(599); expect(flushes).toBe(0);
    advance(1); expect(flushes).toBe(1);
  });
});
