import type { BrainosLane, LaneClaim } from './laneCheckpointContract.js';
import type { LeaseFence } from './leaseContract.js';
import type { LaneCadences, LaneDispatch, LaneGroup, PostgresLaneCheckpoints } from './postgresLaneCheckpoint.js';

/**
 * Transport-only bounded tick over the durable PostgreSQL lane checkpoints. An external scheduler may call
 * it once per invocation. It owns no table, timer, route or authority: it can neither grant entry permission
 * nor touch the OMS, ledger or risk gate. Executors are injected; a lane without one is never marked done.
 * Report vocabulary mirrors bot.ts BoundedTickReport (COMPLETED | FAILED | SKIPPED).
 */
export const MAX_DURABLE_TICK_BUDGET_MS = 300_000;

export type DurableLaneExecutor = (claim: LaneClaim) => Promise<void>;
export type DurableLaneExecutors = Partial<Record<BrainosLane, DurableLaneExecutor>>;
export type DurableLaneRun = {
  lane: BrainosLane;
  status: 'COMPLETED' | 'FAILED' | 'SKIPPED';
  attempt?: number;
  reason: string | null;
  ms: number;
};
export interface DurableLaneTickReport {
  lanes: DurableLaneRun[];
  /** True only when this tick's own protection lane ran and its completion was durably recorded. */
  protectionCompleted: boolean;
  budgetExhausted: boolean;
}
export interface DurableLaneTickInput {
  checkpoints: Pick<PostgresLaneCheckpoints, 'scheduleDueGroup' | 'pending' | 'claim' | 'finish'>;
  fence: LeaseFence;
  cadences: LaneCadences;
  executors: DurableLaneExecutors;
  budgetMs: number;
  /** Monotonic millisecond clock for the budget and durations (injectable for tests). */
  now?: () => number;
}

const ENTRY_LANES: readonly BrainosLane[] = ['ticker', 'scan'];
const BACKGROUND_LANES: readonly BrainosLane[] = ['background', 'research'];
const isLeaseLost = (error: unknown) => error instanceof Error && /Engine lease lost/.test(error.message);
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300) || 'executor_error';

export async function runDurableLaneTick(input: DurableLaneTickInput): Promise<DurableLaneTickReport> {
  const { checkpoints, fence, cadences, executors, budgetMs } = input;
  const clock = input.now ?? (() => performance.now());
  if (!Number.isFinite(budgetMs) || budgetMs <= 0 || budgetMs > MAX_DURABLE_TICK_BUDGET_MS) throw new Error('INVALID_TICK_BUDGET');
  const deadline = clock() + budgetMs;
  const report: DurableLaneTickReport = { lanes: [], protectionCompleted: false, budgetExhausted: false };
  let leaseLost = false;
  const overBudget = () => clock() >= deadline;
  const record = (lane: BrainosLane, t0: number, status: DurableLaneRun['status'], reason: string | null, attempt?: number) => {
    report.lanes.push({ lane, status, ...(attempt === undefined ? {} : { attempt }), reason, ms: Math.max(0, Math.round(clock() - t0)) });
    return status === 'COMPLETED';
  };
  const skipAll = (lanes: readonly BrainosLane[], reason: string) => {
    for (const lane of lanes) record(lane, clock(), 'SKIPPED', reason);
  };

  /** Persist due intents for one group in its own commit. Returns false when the lease is gone. */
  const schedule = async (group: LaneGroup): Promise<boolean> => {
    if (leaseLost) return false;
    try { await checkpoints.scheduleDueGroup(group, fence, cadences); return true; }
    catch (error) { if (!isLeaseLost(error)) throw error; leaseLost = true; return false; }
  };
  const readPending = async (): Promise<LaneDispatch[] | null> => {
    if (leaseLost) return null;
    try { return await checkpoints.pending(fence); }
    catch (error) { if (!isLeaseLost(error)) throw error; leaseLost = true; return null; }
  };

  const runOne = async (lane: BrainosLane, dispatch: LaneDispatch | undefined): Promise<boolean> => {
    const t0 = clock();
    if (leaseLost) return record(lane, t0, 'SKIPPED', 'lease_lost');
    if (!dispatch) return record(lane, t0, 'SKIPPED', 'not_due');
    const executor = executors[lane];
    if (!executor) return record(lane, t0, 'SKIPPED', 'no_executor', dispatch.attempt);
    let claim: LaneClaim | null;
    try { claim = await checkpoints.claim(lane, fence, dispatch.attempt); }
    catch (error) {
      if (!isLeaseLost(error)) throw error;
      leaseLost = true;
      return record(lane, t0, 'SKIPPED', 'lease_lost', dispatch.attempt);
    }
    if (!claim) return record(lane, t0, 'SKIPPED', 'claim_unavailable', dispatch.attempt);
    let outcome: 'COMPLETED' | 'FAILED' = 'COMPLETED';
    let reason: string | null = null;
    try { await executor(claim); }
    catch (error) { outcome = 'FAILED'; reason = describe(error); }
    try {
      if (!(await checkpoints.finish(claim, outcome))) return record(lane, t0, 'FAILED', 'finish_rejected', claim.attempt);
    } catch (error) {
      if (!isLeaseLost(error)) throw error;
      leaseLost = true;
      return record(lane, t0, 'FAILED', 'lease_lost_before_finish', claim.attempt);
    }
    return record(lane, t0, outcome, reason, claim.attempt);
  };
  const runLanes = async (lanes: readonly BrainosLane[], pending: LaneDispatch[] | null, gate: () => string | null) => {
    const outcomes = new Map<BrainosLane, boolean>();
    for (const lane of lanes) {
      const blocked = gate();
      if (blocked) { skipAll([lane], blocked); outcomes.set(lane, false); continue; }
      outcomes.set(lane, await runOne(lane, pending?.find(d => d.lane === lane)));
    }
    return outcomes;
  };

  // Protective groups: each is its own commit and is never skipped for budget.
  await schedule('protection');
  await schedule('positionBooks');
  const protective = await readPending();
  await runLanes(['positionBooks'], protective, () => null);
  const protection = await runLanes(['protection'], protective, () => null);
  report.protectionCompleted = protection.get('protection') === true;

  // Entry lanes: only after this tick's protection completed, and only while budget remains.
  const entryGate = () => (!report.protectionCompleted ? 'protection_not_completed' : overBudget() ? 'budget' : null);
  if (entryGate() === null && (await schedule('entry'))) {
    await runLanes(ENTRY_LANES, await readPending(), entryGate);
  } else {
    skipAll(ENTRY_LANES, leaseLost ? 'lease_lost' : entryGate() ?? 'lease_lost');
  }

  // Background/research: strictly budget-bounded and independent of protection outcome.
  if (!leaseLost && !overBudget() && (await schedule('background'))) {
    await runLanes(BACKGROUND_LANES, await readPending(), () => (overBudget() ? 'budget' : null));
  } else {
    skipAll(BACKGROUND_LANES, leaseLost ? 'lease_lost' : 'budget');
  }
  report.budgetExhausted = overBudget();
  return report;
}
