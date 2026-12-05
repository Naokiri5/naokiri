import type { FeatureSnapshot } from '../features/indicators.js';
import type { Signal } from '../lab/strategies.js';
import type { Regime } from '../regime/regime.js';
import type { DataQuality } from '../market/quality.js';
import type { SafetyResult } from '../safety/safety.js';
import type { Interval } from '../market/types.js';

export type Stance = 'SUPPORT' | 'OPPOSE' | 'ABSTAIN';
export type Domain = 'trend' | 'momentum' | 'volatility' | 'flow' | 'liquidity' | 'structure' | 'regime' | 'news' | 'onchain' | 'risk' | 'execution';
export type ProductType = 'SPOT' | 'PERPETUAL' | 'SOLANA_MEMECOIN';
export type HypothesisSide = 'LONG' | 'SHORT';
export type WorkerComputeLane = 'HOT' | 'WARM' | 'COLD';
export type WorkerEvidenceClass = 'PREDICTIVE' | 'POLICY' | 'SAFETY_VETO';
export type StrategyRequirement = 'MANDATORY' | 'OPTIONAL' | 'EXCLUDED';
export type CognitiveDivision = 'Chart Perception' | 'Statistical Intelligence' | 'Market Microstructure' | 'Fundamental Intelligence' | 'FAST Launch' | 'Risk and Portfolio' | 'Execution Quality';
export interface Candidate {
  id: string; eventId: string; traceId: string; instrumentId: string; symbol: string; base: string; market: string; venue: string;
  /** Optional explicit scope for new callers; legacy Binance crypto identities are verified as SPOT/LONG. */
  product?: ProductType; hypothesisSide?: HypothesisSide;
  strategyId: string; strategyVersion: string; interval: Interval; signal: Signal; regime: Regime; createdAt: number;
}
export interface WorkerContext {
  /** Immutable evidence captured before asynchronous QCI review. */
  memorySnapshotId?: string;
  frameQuality?: Record<string, DataQuality>;
  candidate: Candidate;
  f: Partial<Record<Interval, FeatureSnapshot | null>>;
  btc1h: FeatureSnapshot | null; btc4h: FeatureSnapshot | null;
  ticker: { last: number; changePct: number; quoteVolume: number; trades: number; high: number; low: number } | null;
  impact: { spreadBps: number; impactBps: number; depth1pct: number; filledFully: boolean; bookImbalance: number } | null;
  intendedNotional: number; feeRate: number;
  quality: DataQuality; safety: SafetyResult;
  news: { relevant: number; positive: number; negative: number; highImpactMacro: number; headlines: string[] } | null;
  prints: { buyNotional: number; sellNotional: number; count: number } | null;
  corrToBtc: number | null;
  /** Market advance/decline breadth (optional: older snapshots and fixtures may not carry it). */
  breadth?: { universe: number; advancers: number; decliners: number; asOf: number | null } | null;
  strategyStats: { trades: number; expectancyR: number; profitFactor: number } | null;
}
export interface WorkerResult { stance: Stance; features: Record<string, number | string | boolean | null>; reasons: string[]; veto?: boolean }
export type WorkerCapability = 'DATA_DRIVEN' | 'CONSTANT_RULE' | 'PROVIDER_BLOCKED';
export interface StrategyWorkerBinding {
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly requirement: Exclude<StrategyRequirement, 'EXCLUDED'>;
  readonly requiredSides: readonly HypothesisSide[];
}
/** Metadata, not execution authority. Sources and dependencies mirror the canonical evaluator definition. */
export interface WorkerTaskPolicy {
  readonly workerId: string;
  readonly workerVersion: string;
  readonly policyVersion: string;
  readonly division: CognitiveDivision;
  readonly domain: Domain;
  readonly capabilityStatus: WorkerCapability;
  readonly supportedProducts: readonly ProductType[];
  readonly supportedSides: readonly HypothesisSide[];
  readonly allowedEvidenceClasses: readonly WorkerEvidenceClass[];
  readonly requiredSources: readonly string[];
  readonly dependencyGroup: string;
  readonly strategyBindings: readonly StrategyWorkerBinding[];
  readonly computeLane: WorkerComputeLane;
  /** Upper bound on analysis packet lifetime, not a substitute for source-specific freshness checks. */
  readonly maxEvidenceAgeMs: number;
  /** Measured synchronous evaluation budget; this is not an interrupt or process-level timeout. */
  readonly computeBudgetMs: number;
  readonly predictiveWeightCap: number;
  readonly canExecuteOrders: false;
  readonly canModifyRiskPolicy: false;
  readonly canAccessWalletKeys: false;
}
export interface WorkerDef {
  readonly id: string; readonly name: string; readonly domain: Domain; readonly version: string;
  /** Workers in the same dependency group share an upstream input and are NOT independent confirmations. */
  readonly dependencyGroup: string; readonly sourceIds: string[];
  readonly mandatory?: boolean; readonly canVeto?: boolean;
  /** DATA_DRIVEN evaluates market data; CONSTANT_RULE returns a fixed verdict by construction; PROVIDER_BLOCKED needs a feed that is not connected. */
  readonly capability: WorkerCapability;
  readonly policy: WorkerTaskPolicy;
  evaluate(ctx: WorkerContext): WorkerResult;
}
