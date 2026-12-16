// Durable lane tick orchestration without PostgreSQL: ordering, budget, gating and report shape.
import { describe, it, expect } from 'vitest';
import { BRAINOS_LANES, type BrainosLane, type LaneClaim } from '../src/ops/laneCheckpointContract.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import type { LaneCadences, LaneDispatch, LaneGroup } from '../src/ops/postgresLaneCheckpoint.js';
import { runDurableLaneTick, type DurableLaneTickInput } from '../src/ops/postgresLaneTick.js';

const fence: LeaseFence = { name: 'engine', holder: 'h', acquired_at: 1, epoch: 1 };
const cadences = Object.fromEntries(BRAINOS_LANES.map(l => [l, 1000])) as LaneCadences;
const GROUPS: Record<LaneGroup, BrainosLane[]> = {
  protection: ['protection'], positionBooks: ['positionBooks'], entry: ['ticker', 'scan'], background: ['background', 'research'],
};

function fakeCheckpoints(opts: { claimNull?: BrainosLane[]; leaseLostOnClaim?: BrainosLane; finishFalse?: BrainosLane } = {}) {
  const queue = new Map<BrainosLane, LaneDispatch>();
  const calls: string[] = [];
  const checkpoints: DurableLaneTickInput['checkpoints'] = {
    async scheduleDueGroup(group, f) {
      calls.push(`schedule:${group}`);
      for (const lane of GROUPS[group]) queue.set(lane, { lane, attempt: 1, fence: f, queuedAt: 1 });
      return GROUPS[group].map(l => queue.get(l)!);
    },
    async pending() { calls.push('pending'); return [...queue.values()]; },
    async claim(lane, f, attempt): Promise<LaneClaim | null> {
      calls.push(`claim:${lane}`);
      if (opts.leaseLostOnClaim === lane) throw new Error('Engine lease lost');
      if (opts.claimNull?.includes(lane) || queue.get(lane)?.attempt !== attempt) return null;
      queue.delete(lane);
      return { lane, attempt, fence: f };
    },
    async finish(claim, result) { calls.push(`finish:${claim.lane}:${result}`); return opts.finishFalse !== claim.lane; },
  };
  return { checkpoints, calls };
}

describe('runDurableLaneTick ordering (stubbed checkpoints)', () => {
  it('schedules protective groups first, then runs books, protection, entry, background in order', async () => {
    const { checkpoints, calls } = fakeCheckpoints();
    const ran: BrainosLane[] = [];
    const executors = Object.fromEntries(BRAINOS_LANES.map(l => [l, async () => { ran.push(l); }]));
    const report = await runDurableLaneTick({ checkpoints, fence, cadences, executors, budgetMs: 1000 });
    expect(calls.slice(0, 2)).toEqual(['schedule:protection', 'schedule:positionBooks']);
    expect(ran).toEqual(['positionBooks', 'protection', 'ticker', 'scan', 'background', 'research']);
    expect(report.lanes.map(l => l.status)).toEqual(Array(6).fill('COMPLETED'));
    expect(report.lanes[0]).toMatchObject({ lane: 'positionBooks', attempt: 1, reason: null });
    expect(report).toMatchObject({ protectionCompleted: true, budgetExhausted: false });
  });

  it('skips entry lanes without scheduling them when protection fails, but still runs background', async () => {
    const { checkpoints, calls } = fakeCheckpoints();
    const ran: BrainosLane[] = [];
    const executors = {
      protection: async () => { throw new Error('book stale'); },
      ticker: async () => { ran.push('ticker'); }, scan: async () => { ran.push('scan'); },
      background: async () => { ran.push('background'); },
    };
    const report = await runDurableLaneTick({ checkpoints, fence, cadences, executors, budgetMs: 1000 });
    const by = Object.fromEntries(report.lanes.map(l => [l.lane, l]));
    expect(by.protection).toMatchObject({ status: 'FAILED', reason: 'book stale' });
    expect(by.ticker).toMatchObject({ status: 'SKIPPED', reason: 'protection_not_completed' });
    expect(by.scan).toMatchObject({ status: 'SKIPPED', reason: 'protection_not_completed' });
    expect(ran).toEqual(['background']);
    expect(calls).not.toContain('schedule:entry');
    expect(calls).toContain('finish:protection:FAILED');
    expect(report.protectionCompleted).toBe(false);
  });

  it('never skips protection or books for budget; skips entry and background once exhausted', async () => {
    const { checkpoints } = fakeCheckpoints();
    let t = 0;
    const ran: BrainosLane[] = [];
    const executors = Object.fromEntries(BRAINOS_LANES.map(l => [l, async () => { ran.push(l); t += 600; }]));
    // Budget 100 is already exhausted after the first (protective) lane.
    const report = await runDurableLaneTick({ checkpoints, fence, cadences, executors, budgetMs: 100, now: () => t });
    expect(ran).toEqual(['positionBooks', 'protection']);
    const by = Object.fromEntries(report.lanes.map(l => [l.lane, l]));
    for (const lane of ['ticker', 'scan', 'background', 'research'] as const)
      expect(by[lane]).toMatchObject({ status: 'SKIPPED', reason: 'budget' });
    expect(report).toMatchObject({ protectionCompleted: true, budgetExhausted: true });
  });

  it('skips a lane with no executor without claiming or completing it', async () => {
    const { checkpoints, calls } = fakeCheckpoints();
    const report = await runDurableLaneTick({ checkpoints, fence, cadences, executors: { protection: async () => {} }, budgetMs: 1000 });
    expect(report.lanes.find(l => l.lane === 'positionBooks')).toMatchObject({ status: 'SKIPPED', reason: 'no_executor' });
    expect(calls).not.toContain('claim:positionBooks');
    expect(calls).not.toContain('finish:positionBooks:COMPLETED');
  });

  it('skips when the claim is unavailable (redelivery) and when the lease is lost mid-tick', async () => {
    const dup = fakeCheckpoints({ claimNull: ['protection'] });
    let runs = 0;
    const first = await runDurableLaneTick({ checkpoints: dup.checkpoints, fence, cadences, executors: { protection: async () => { runs++; } }, budgetMs: 1000 });
    expect(runs).toBe(0);
    expect(first.lanes.find(l => l.lane === 'protection')).toMatchObject({ status: 'SKIPPED', reason: 'claim_unavailable' });
    expect(first.protectionCompleted).toBe(false);

    const lost = fakeCheckpoints({ leaseLostOnClaim: 'protection' });
    const executed: BrainosLane[] = [];
    const executors = Object.fromEntries(BRAINOS_LANES.map(l => [l, async () => { executed.push(l); }]));
    const second = await runDurableLaneTick({ checkpoints: lost.checkpoints, fence, cadences, executors, budgetMs: 1000 });
    expect(executed).toEqual(['positionBooks']);
    for (const lane of ['protection', 'ticker', 'scan', 'background', 'research'] as const)
      expect(second.lanes.find(l => l.lane === lane)).toMatchObject({ status: 'SKIPPED', reason: 'lease_lost' });
  });

  it('reports FAILED when the completion is rejected and rethrows unexpected storage errors', async () => {
    const rejected = fakeCheckpoints({ finishFalse: 'protection' });
    const report = await runDurableLaneTick({ checkpoints: rejected.checkpoints, fence, cadences, executors: { protection: async () => {} }, budgetMs: 1000 });
    expect(report.lanes.find(l => l.lane === 'protection')).toMatchObject({ status: 'FAILED', reason: 'finish_rejected' });
    expect(report.protectionCompleted).toBe(false);

    const broken = fakeCheckpoints();
    broken.checkpoints.scheduleDueGroup = async () => { throw new Error('connection reset'); };
    await expect(runDurableLaneTick({ checkpoints: broken.checkpoints, fence, cadences, executors: {}, budgetMs: 1000 })).rejects.toThrow('connection reset');
  });

  it('rejects an invalid budget', async () => {
    const { checkpoints } = fakeCheckpoints();
    for (const budgetMs of [0, -1, Number.NaN, 300_001])
      await expect(runDurableLaneTick({ checkpoints, fence, cadences, executors: {}, budgetMs })).rejects.toThrow('INVALID_TICK_BUDGET');
  });
});
