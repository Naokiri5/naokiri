import { createHash } from 'node:crypto';
import { strategyById } from '../lab/strategies.js';
import { CONSENSUS_VALIDITY_MS } from '../qci/constants.js';
import type {
  Candidate, CognitiveDivision, Domain, HypothesisSide, ProductType, StrategyRequirement,
  StrategyWorkerBinding, WorkerContext, WorkerDef, WorkerEvidenceClass, WorkerTaskPolicy,
} from './types.js';

export const WORKER_POLICY_VERSION = '1.0.0';
export const DOMAIN_PREFIX = Object.freeze({ trend: 'TRD', momentum: 'MOM', volatility: 'VOL', flow: 'FLW', liquidity: 'LIQ', structure: 'STR', regime: 'REG', news: 'NWS', onchain: 'ONC', risk: 'RSK', execution: 'EXE' } satisfies Record<Domain, string>);
export const EXPECTED_DOMAIN_COUNTS = Object.freeze({
  trend: 12, momentum: 10, structure: 10, volatility: 8, regime: 8, flow: 10,
  liquidity: 10, news: 8, onchain: 6, risk: 10, execution: 8,
} satisfies Record<Domain, number>);
export const EXPECTED_DIVISION_COUNTS = Object.freeze({
  'Chart Perception': 32, 'Statistical Intelligence': 16, 'Market Microstructure': 20,
  'Fundamental Intelligence': 8, 'FAST Launch': 6, 'Risk and Portfolio': 10, 'Execution Quality': 8,
} satisfies Record<CognitiveDivision, number>);
export const DOMAIN_TO_DIVISION = Object.freeze({
  trend: 'Chart Perception', momentum: 'Chart Perception', structure: 'Chart Perception',
  volatility: 'Statistical Intelligence', regime: 'Statistical Intelligence',
  flow: 'Market Microstructure', liquidity: 'Market Microstructure', news: 'Fundamental Intelligence',
  onchain: 'FAST Launch', risk: 'Risk and Portfolio', execution: 'Execution Quality',
} satisfies Record<Domain, CognitiveDivision>);

// Pin reviewed canonical strategy versions. A new/changed capsule requires explicit policy review;
// an arbitrary ID, future version, product or SHORT signal must not inherit active bindings.
const APPROVED_STRATEGIES = Object.freeze([
  Object.freeze({ id: 'trend_pullback', version: '1.0.0' }),
  Object.freeze({ id: 'donchian_breakout', version: '1.0.0' }),
  Object.freeze({ id: 'range_reversion', version: '1.0.0' }),
]);
const SPOT: readonly ProductType[] = Object.freeze(['SPOT']);
const LONG: readonly HypothesisSide[] = Object.freeze(['LONG']);
const NO_PRODUCTS: readonly ProductType[] = Object.freeze([]);
const NO_SIDES: readonly HypothesisSide[] = Object.freeze([]);
const POLICY_ONLY: readonly WorkerEvidenceClass[] = Object.freeze(['POLICY']);
const POLICY_VETO: readonly WorkerEvidenceClass[] = Object.freeze(['POLICY', 'SAFETY_VETO']);
const PREDICTIVE: readonly WorkerEvidenceClass[] = Object.freeze(['PREDICTIVE']);
const PREDICTIVE_VETO: readonly WorkerEvidenceClass[] = Object.freeze(['PREDICTIVE', 'SAFETY_VETO']);

type Definition = Omit<WorkerDef, 'policy'>;

function policyFor(def: Definition): WorkerTaskPolicy {
  const evidenceBearing = def.capability === 'DATA_DRIVEN' && def.domain !== 'risk' && def.domain !== 'execution';
  const canVeto = def.capability === 'DATA_DRIVEN' && def.canVeto;
  const hot = def.mandatory || def.domain === 'risk' || def.domain === 'execution' || def.domain === 'liquidity';
  const onchain = def.domain === 'onchain';
  const bindings: readonly StrategyWorkerBinding[] = onchain || def.capability === 'PROVIDER_BLOCKED'
    ? Object.freeze([])
    : Object.freeze(APPROVED_STRATEGIES.map(s => Object.freeze({
      strategyId: s.id, strategyVersion: s.version,
      requirement: def.mandatory ? 'MANDATORY' as const : 'OPTIONAL' as const, requiredSides: LONG,
    })));
  return Object.freeze({
    workerId: def.id, workerVersion: def.version, policyVersion: WORKER_POLICY_VERSION,
    division: DOMAIN_TO_DIVISION[def.domain], domain: def.domain, capabilityStatus: def.capability,
    // EVM placeholders are NOT Solana implementations. No unsupported on-chain product is claimed.
    supportedProducts: onchain ? NO_PRODUCTS : SPOT, supportedSides: onchain ? NO_SIDES : LONG,
    allowedEvidenceClasses: evidenceBearing ? (canVeto ? PREDICTIVE_VETO : PREDICTIVE) : (canVeto ? POLICY_VETO : POLICY_ONLY),
    requiredSources: def.sourceIds, dependencyGroup: def.dependencyGroup, strategyBindings: bindings,
    computeLane: hot ? 'HOT' : 'WARM', computeBudgetMs: hot ? 25 : 150,
    maxEvidenceAgeMs: CONSENSUS_VALIDITY_MS, predictiveWeightCap: evidenceBearing ? 1 : 0,
    canExecuteOrders: false, canModifyRiskPolicy: false, canAccessWalletKeys: false,
  });
}

/** Freeze canonical policy and identity metadata. Preserve the evaluator fault-injection seam used by tests. */
export function bindWorkerTaskPolicy(def: Definition): WorkerDef {
  const worker = { ...def, sourceIds: [...def.sourceIds] };
  Object.freeze(worker.sourceIds);
  const bound: WorkerDef = { ...worker, policy: policyFor(worker) };
  for (const key of Object.keys(bound)) {
    if (key !== 'evaluate') Object.defineProperty(bound, key, { writable: false, configurable: false });
  }
  return Object.preventExtensions(bound);
}

export function resolveWorkerStrategyBinding(
  worker: WorkerDef, strategyId: string, strategyVersion: string,
  product: ProductType = 'SPOT', side: HypothesisSide = 'LONG',
): StrategyWorkerBinding | undefined {
  if (worker.capability === 'PROVIDER_BLOCKED' || !worker.policy.supportedProducts.includes(product) || !worker.policy.supportedSides.includes(side)) return undefined;
  return worker.policy.strategyBindings.find(binding => binding.strategyId === strategyId &&
    binding.strategyVersion === strategyVersion && binding.requiredSides.includes(side));
}

/**
 * The current scanner creates only Binance SPOT/LONG candidates. Validate the identity before
 * granting even optional applicability; explicit metadata cannot transform legacy SPOT into derivatives.
 */
function approvedSpotLong(candidate: Candidate): boolean {
  if (candidate.market !== 'crypto' || candidate.venue !== 'binance' ||
      candidate.instrumentId !== `crypto:binance:${candidate.symbol}` || candidate.signal?.direction !== 'long' ||
      (candidate.product !== undefined && candidate.product !== 'SPOT') ||
      (candidate.hypothesisSide !== undefined && candidate.hypothesisSide !== 'LONG')) return false;
  const strategy = strategyById(candidate.strategyId);
  return !!strategy && strategy.version === candidate.strategyVersion && strategy.interval === candidate.interval &&
    APPROVED_STRATEGIES.some(s => s.id === candidate.strategyId && s.version === candidate.strategyVersion);
}

export function workerTaskBinding(worker: WorkerDef, ctx: Pick<WorkerContext, 'candidate'>): StrategyRequirement {
  const candidate = ctx.candidate;
  if (!approvedSpotLong(candidate)) return 'EXCLUDED';
  // Blocked spot-news roles are visible as diagnostic abstentions, not active strategy bindings.
  // Their evaluator must not be scheduled, and they have no positive predictive authority.
  if (worker.capability === 'PROVIDER_BLOCKED' && worker.domain === 'news') return 'OPTIONAL';
  return resolveWorkerStrategyBinding(worker, candidate.strategyId, candidate.strategyVersion)?.requirement ?? 'EXCLUDED';
}

/** Stable task identity for dispatch/redelivery; contextHash must bind the full immutable evidence input. */
export function workerTaskKey(worker: WorkerDef, ctx: Pick<WorkerContext, 'candidate' | 'memorySnapshotId'>, contextHash: string): string {
  if (!/^[0-9a-f]{64}$/.test(contextHash) || workerTaskBinding(worker, ctx) === 'EXCLUDED') throw new Error('WORKER_TASK_SCOPE_INVALID');
  return createHash('sha256').update(JSON.stringify([
    ctx.candidate.id, ctx.memorySnapshotId ?? null, contextHash,
    ctx.candidate.strategyId, ctx.candidate.strategyVersion, 'SPOT', 'LONG',
    worker.id, worker.version, worker.policy.policyVersion,
  ])).digest('hex');
}

/** Boot-time integrity check. Reject malformed metadata rather than fabricate replacement roles. */
export function assertRegistryPolicyInvariants(entries: readonly WorkerDef[]): void {
  const problems: string[] = [];
  const ids = new Set<string>();
  if (entries.length !== 100) problems.push(`worker count ${entries.length}`);
  for (const strategy of APPROVED_STRATEGIES) {
    if (strategyById(strategy.id)?.version !== strategy.version) problems.push(`unreviewed strategy version ${strategy.id}`);
  }
  for (const [domain, count] of Object.entries(EXPECTED_DOMAIN_COUNTS)) {
    if (entries.filter(w => w.domain === domain).length !== count) problems.push(`domain count ${domain}`);
    for (let n = 1; n <= count; n++) {
      const id = `W-${DOMAIN_PREFIX[domain as Domain]}-${String(n).padStart(2, '0')}`;
      if (!entries.some(w => w.id === id && w.domain === domain)) problems.push(`canonical role missing ${id}`);
    }
  }
  for (const [division, count] of Object.entries(EXPECTED_DIVISION_COUNTS)) {
    if (entries.filter(w => w.policy?.division === division).length !== count) problems.push(`division count ${division}`);
  }
  for (const [capability, count] of [['DATA_DRIVEN', 86], ['PROVIDER_BLOCKED', 11], ['CONSTANT_RULE', 3]] as const) {
    if (entries.filter(w => w.capability === capability).length !== count) problems.push(`capability count ${capability}`);
  }
  for (const worker of entries) {
    if (ids.has(worker.id) || !/^W-[A-Z]{3}-\d{2}$/.test(worker.id)) problems.push(`worker id ${worker.id}`);
    ids.add(worker.id);
    // Re-derive the expected policy from canonical identity and flags. All metadata (including
    // literal-false authority, bindings, bounds and class permissions) must match exactly.
    const expected = policyFor(worker);
    if (!worker.policy || Object.keys(expected).some(key => {
      const k = key as keyof WorkerTaskPolicy;
      return JSON.stringify(worker.policy[k]) !== JSON.stringify(expected[k]);
    }) || Object.keys(worker.policy).length !== Object.keys(expected).length) problems.push(`policy mismatch ${worker.id}`);
    if (worker.mandatory && worker.capability !== 'DATA_DRIVEN') problems.push(`non-data mandatory ${worker.id}`);
  }
  if (problems.length) throw new Error(`WORKER_REGISTRY_POLICY_INVARIANT: ${problems.join('; ')}`);
}
