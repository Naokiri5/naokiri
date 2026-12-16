import { describe, expect, it, vi } from 'vitest';
import { BRAIN_ROLES } from '../src/knowledge/cognitive/registry.js';
import { STRATEGIES } from '../src/lab/strategies.js';
import { WORKERS } from '../src/workers/registry.js';
import {
  assertRegistryPolicyInvariants, EXPECTED_DIVISION_COUNTS, EXPECTED_DOMAIN_COUNTS,
  resolveWorkerStrategyBinding, workerTaskBinding, workerTaskKey,
} from '../src/workers/taskPolicy.js';
import type { Candidate, WorkerDef } from '../src/workers/types.js';

const candidate = (overrides: Partial<Candidate> = {}): Candidate => ({
  id: 'worker-policy-candidate', eventId: 'worker-policy-event', traceId: 'worker-policy-trace',
  instrumentId: 'crypto:binance:BTCUSDT', symbol: 'BTCUSDT', base: 'BTC', market: 'crypto', venue: 'binance',
  strategyId: 'trend_pullback', strategyVersion: '1.0.0', interval: '1h', regime: 'TREND_UP', createdAt: 1_800_000_000_000,
  signal: { direction: 'long', entryRef: 100, stop: 95, targets: [{ fraction: 1, r: 2 }],
    maxHoldBars: 24, trailAfterR: null, trigger: 'test', invalidation: 'test', reasons: [] },
  ...overrides,
});

describe('canonical worker task policies', () => {
  it('retains 100 canonical roles, exact domain/division/capability counts and no execution authority', () => {
    expect(() => assertRegistryPolicyInvariants(WORKERS)).not.toThrow();
    expect(WORKERS).toHaveLength(100);
    expect(new Set(WORKERS.map(w => w.id)).size).toBe(100);
    for (const [domain, count] of Object.entries(EXPECTED_DOMAIN_COUNTS)) expect(WORKERS.filter(w => w.domain === domain)).toHaveLength(count);
    for (const [division, count] of Object.entries(EXPECTED_DIVISION_COUNTS)) expect(WORKERS.filter(w => w.policy.division === division)).toHaveLength(count);
    expect(WORKERS.filter(w => w.capability === 'DATA_DRIVEN')).toHaveLength(86);
    expect(WORKERS.filter(w => w.capability === 'PROVIDER_BLOCKED')).toHaveLength(11);
    expect(WORKERS.filter(w => w.capability === 'CONSTANT_RULE')).toHaveLength(3);
    for (const worker of WORKERS) {
      expect(worker.policy).toMatchObject({ workerId: worker.id, workerVersion: worker.version,
        capabilityStatus: worker.capability, requiredSources: worker.sourceIds,
        dependencyGroup: worker.dependencyGroup, canExecuteOrders: false, canModifyRiskPolicy: false, canAccessWalletKeys: false });
      expect(BRAIN_ROLES.find(role => role.workerId === worker.id)?.division).toBe(worker.policy.division);
      expect(worker.policy.computeBudgetMs).toBe(worker.policy.computeLane === 'HOT' ? 25 : 150);
    }
  });

  it('freezes metadata and binding trees without breaking evaluator fault injection', () => {
    const worker = WORKERS[0];
    expect(Object.isFrozen(WORKERS)).toBe(true);
    expect(Object.isFrozen(worker.policy)).toBe(true);
    expect(Object.isFrozen(worker.sourceIds)).toBe(true);
    expect(Object.isFrozen(worker.policy.supportedProducts)).toBe(true);
    expect(Object.isFrozen(worker.policy.supportedSides)).toBe(true);
    expect(Object.isFrozen(worker.policy.allowedEvidenceClasses)).toBe(true);
    expect(Object.isFrozen(worker.policy.strategyBindings)).toBe(true);
    expect(Object.isFrozen(worker.policy.strategyBindings[0])).toBe(true);
    expect(Object.isFrozen(worker.policy.strategyBindings[0].requiredSides)).toBe(true);
    expect(Reflect.set(worker, 'id', 'W-XXX-01')).toBe(false);
    expect(Reflect.set(worker, 'policy', {})).toBe(false);
    expect(Reflect.set(worker.policy, 'canExecuteOrders', true)).toBe(false);
    const spy = vi.spyOn(worker, 'evaluate');
    try { expect(worker.evaluate).toBe(spy); }
    finally { spy.mockRestore(); }
  });

  it('separates policy-only and unavailable roles from predictive evidence', () => {
    for (const worker of WORKERS) {
      if (worker.capability !== 'DATA_DRIVEN' || worker.domain === 'risk' || worker.domain === 'execution') {
        expect(worker.policy.predictiveWeightCap).toBe(0);
        expect(worker.policy.allowedEvidenceClasses).not.toContain('PREDICTIVE');
      }
      if (worker.capability === 'PROVIDER_BLOCKED') {
        expect(worker.policy.strategyBindings).toHaveLength(0);
        expect(worker.mandatory).not.toBe(true);
      }
    }
  });

  it('binds only exact reviewed SPOT/LONG strategies; blocked spot news remains diagnostic only', () => {
    for (const strategy of STRATEGIES) {
      const ctx = { candidate: candidate({ strategyId: strategy.id, strategyVersion: strategy.version, interval: strategy.interval }) };
      const eligible = WORKERS.filter(w => workerTaskBinding(w, ctx) !== 'EXCLUDED');
      expect(eligible).toHaveLength(94);
      for (const worker of eligible) {
        const activeBinding = resolveWorkerStrategyBinding(worker, strategy.id, strategy.version);
        if (worker.capability === 'PROVIDER_BLOCKED') {
          expect(activeBinding).toBeUndefined();
          expect(workerTaskBinding(worker, ctx)).toBe('OPTIONAL');
          expect(worker.domain).toBe('news');
        } else {
          expect(activeBinding?.requirement).toBe(worker.mandatory ? 'MANDATORY' : 'OPTIONAL');
        }
      }
    }
    const accepted = candidate({ product: 'SPOT', hypothesisSide: 'LONG' });
    expect(workerTaskBinding(WORKERS[0], { candidate: accepted })).toBe('OPTIONAL');
    for (const invalid of [
      candidate({ strategyId: 'unreviewed' }), candidate({ strategyVersion: '9.0.0' }), candidate({ interval: '4h' }),
      candidate({ product: 'PERPETUAL' }), candidate({ product: 'SOLANA_MEMECOIN' }), candidate({ hypothesisSide: 'SHORT' }),
      candidate({ market: 'crypto-dex' }), candidate({ venue: 'binance-futures' }), candidate({ instrumentId: 'crypto:binance:OTHERUSDT' }),
      candidate({ signal: { ...accepted.signal, direction: 'short' } as unknown as Candidate['signal'] }),
    ]) {
      expect(WORKERS.every(w => workerTaskBinding(w, { candidate: invalid }) === 'EXCLUDED')).toBe(true);
    }
  });

  it('uses unambiguous deterministic task identity across context, candidate, worker and version', () => {
    const worker = WORKERS[0], ctx = { candidate: candidate(), memorySnapshotId: 'snapshot-1' }, digest = 'a'.repeat(64);
    const key = workerTaskKey(worker, ctx, digest);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(workerTaskKey(worker, { ...ctx }, digest)).toBe(key);
    expect(workerTaskKey(worker, { ...ctx, memorySnapshotId: 'snapshot-2' }, digest)).not.toBe(key);
    expect(workerTaskKey(worker, ctx, 'b'.repeat(64))).not.toBe(key);
    expect(workerTaskKey(WORKERS[1], ctx, digest)).not.toBe(key);
    expect(workerTaskKey(worker, { ...ctx, candidate: candidate({ strategyId: 'donchian_breakout' }) }, digest)).not.toBe(key);
    expect(workerTaskKey(worker, { ...ctx, candidate: candidate({ id: 'another-candidate' }) }, digest)).not.toBe(key);
    expect(() => workerTaskKey(worker, ctx, 'not-a-digest')).toThrow('WORKER_TASK_SCOPE_INVALID');
    expect(() => workerTaskKey(worker, { ...ctx, candidate: candidate({ product: 'PERPETUAL' }) }, digest)).toThrow('WORKER_TASK_SCOPE_INVALID');
  });

  it('rejects registry count, identity, capability, authority and budget tampering at boot validation', () => {
    const worker = WORKERS[0];
    const tamper = (replacement: Partial<WorkerDef>) => [{ ...worker, ...replacement }, ...WORKERS.slice(1)];
    expect(() => assertRegistryPolicyInvariants(WORKERS.slice(1))).toThrow('WORKER_REGISTRY_POLICY_INVARIANT');
    expect(() => assertRegistryPolicyInvariants(tamper({ id: WORKERS[1].id }))).toThrow('WORKER_REGISTRY_POLICY_INVARIANT');
    expect(() => assertRegistryPolicyInvariants(tamper({ capability: 'PROVIDER_BLOCKED' }))).toThrow('WORKER_REGISTRY_POLICY_INVARIANT');
    expect(() => assertRegistryPolicyInvariants(tamper({ policy: { ...worker.policy, canExecuteOrders: true } } as unknown as Partial<WorkerDef>))).toThrow('WORKER_REGISTRY_POLICY_INVARIANT');
    expect(() => assertRegistryPolicyInvariants(tamper({ policy: { ...worker.policy, computeBudgetMs: 10_000 } }))).toThrow('WORKER_REGISTRY_POLICY_INVARIANT');
  });
});
