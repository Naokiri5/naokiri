/**
 * SYNAPSE V2 signal and engine registry. It extends the NEXUS fabric catalog (catalog.ts); it is not a second bus.
 *
 * Each SYNAPSE signal is an alias for one catalogued topic, so it keeps that topic's single owner, priority, durability
 * and honest implementation status. Each engine declares the signals it receives, the action it takes and the signals
 * it produces. `validateEngineGraph` checks the declarations against the catalog:
 *  - an engine may only produce topics it owns in the catalog;
 *  - authoritative signals have exactly one producer of the right authority (one decision arbiter: the risk gate
 *    approves, the paper OMS reserves, fills and closes);
 *  - evidence engines (whale intelligence, workers, scanners) can never produce an authoritative signal;
 *  - every received signal has a producer.
 * Read-only metadata: importing this file changes no behaviour and grants no authority.
 */
import { topicSpec, type TopicStatus } from './catalog.js';

export const SIGNALS = Object.freeze({
  MARKET_UPDATED: 'market.ticker.updated.v1',
  WHALE_TRADE_DETECTED: 'whale.trade.detected.v1',
  LIQUIDITY_CHANGED: 'market.liquidity.changed.v1',
  REGIME_CHANGED: 'market.regime.changed.v1',
  OPPORTUNITY_DETECTED: 'strategy.signal.proposed.v1',
  TRADE_APPROVED: 'risk.evaluated.v1',
  CAPITAL_RESERVED: 'capital.reserved.v1',
  ORDER_FILLED: 'fill.recorded.v1',
  POSITION_RISK_CHANGED: 'position.risk.changed.v1',
  TRADE_CLOSED: 'trade.closed.v1',
  DATA_SOURCE_FAILED: 'market.source.degraded.v1',
  WORKER_FAILED: 'ops.worker.failed.v1',
} as const);
export type SignalName = keyof typeof SIGNALS;
export const SIGNAL_NAMES = Object.keys(SIGNALS) as SignalName[];

/** What an engine is allowed to decide. Only RISK_AUTHORITY and EXECUTION can change financial state. */
export type EngineAuthority = 'EVIDENCE' | 'RISK_AUTHORITY' | 'EXECUTION';
export type EngineStatus = 'IMPLEMENTED' | 'PLANNED';

export interface EngineSpec {
  /** Producer identity, the same form as the catalog (`market/fabric.ts` → `market:fabric`). Planned engines use `planned:<name>`. */
  id: string;
  name: string;
  status: EngineStatus;
  authority: EngineAuthority;
  receives: readonly SignalName[];
  action: string;
  produces: readonly SignalName[];
}

/** Signals that change financial state, and the only authority allowed to produce each. */
export const AUTHORITATIVE: Readonly<Partial<Record<SignalName, EngineAuthority>>> = Object.freeze({
  TRADE_APPROVED: 'RISK_AUTHORITY',
  CAPITAL_RESERVED: 'EXECUTION',
  ORDER_FILLED: 'EXECUTION',
  TRADE_CLOSED: 'EXECUTION',
  POSITION_RISK_CHANGED: 'EXECUTION',
});

const e = (s: EngineSpec): EngineSpec => Object.freeze({ ...s, receives: Object.freeze([...s.receives]), produces: Object.freeze([...s.produces]) });

/** LEVIATHAN modules. Planned evidence engines: they produce nothing until implemented, and never authority. */
export const LEVIATHAN_MODULES = Object.freeze([
  'wallet-discovery', 'wallet-reputation', 'smart-money-tracker', 'confluence', 'manipulation-detector',
  'copy-signal-evaluator', 'exit-intelligence', 'whale-memory',
] as const);

export const ENGINES: readonly EngineSpec[] = Object.freeze([
  e({ id: 'market:fabric', name: 'Market data fabric', status: 'IMPLEMENTED', authority: 'EVIDENCE', receives: [], action: 'Normalise venue tickers, candles and order books into the canonical market store', produces: ['MARKET_UPDATED', 'LIQUIDITY_CHANGED'] }),
  e({ id: 'market:quality', name: 'Data-quality gate', status: 'IMPLEMENTED', authority: 'EVIDENCE', receives: ['MARKET_UPDATED', 'LIQUIDITY_CHANGED'], action: 'Check freshness, structure, provider circuits and cross-venue agreement', produces: ['DATA_SOURCE_FAILED'] }),
  e({ id: 'whales:prints', name: 'Large exchange prints', status: 'IMPLEMENTED', authority: 'EVIDENCE', receives: ['MARKET_UPDATED'], action: 'Detect liquidity-scaled large prints from public aggregated trades (not wallets)', produces: ['WHALE_TRADE_DETECTED'] }),
  e({ id: 'regime:regime', name: 'Regime classifier', status: 'IMPLEMENTED', authority: 'EVIDENCE', receives: ['MARKET_UPDATED'], action: 'Classify trend and volatility regime from FeatureEngine snapshots', produces: ['REGIME_CHANGED'] }),
  e({ id: 'market:scanner', name: 'Scanner and strategies', status: 'IMPLEMENTED', authority: 'EVIDENCE', receives: ['MARKET_UPDATED', 'LIQUIDITY_CHANGED', 'REGIME_CHANGED', 'WHALE_TRADE_DETECTED', 'DATA_SOURCE_FAILED'], action: 'Evaluate eligible instruments and propose strategy candidates', produces: ['OPPORTUNITY_DETECTED'] }),
  e({ id: 'workers:runtime', name: '100 deterministic workers', status: 'IMPLEMENTED', authority: 'EVIDENCE', receives: ['OPPORTUNITY_DETECTED', 'WHALE_TRADE_DETECTED'], action: 'Produce specialist readings for QCI; report worker failures', produces: ['WORKER_FAILED'] }),
  e({ id: 'risk:gate', name: 'Deterministic risk gate (sole arbiter)', status: 'IMPLEMENTED', authority: 'RISK_AUTHORITY', receives: ['OPPORTUNITY_DETECTED', 'DATA_SOURCE_FAILED', 'WORKER_FAILED', 'POSITION_RISK_CHANGED'], action: 'Fail-closed approval and sizing; re-checked inside the OMS write transaction', produces: ['TRADE_APPROVED'] }),
  e({ id: 'exec:oms', name: 'Paper OMS', status: 'IMPLEMENTED', authority: 'EXECUTION', receives: ['TRADE_APPROVED', 'MARKET_UPDATED', 'LIQUIDITY_CHANGED'], action: 'Reserve capital, fill against fresh executable depth, protect and close paper positions', produces: ['CAPITAL_RESERVED', 'ORDER_FILLED', 'POSITION_RISK_CHANGED', 'TRADE_CLOSED'] }),
  ...LEVIATHAN_MODULES.map((m) => e({ id: `planned:leviathan-${m}`, name: `LEVIATHAN ${m}`, status: 'PLANNED', authority: 'EVIDENCE', receives: ['WHALE_TRADE_DETECTED', 'MARKET_UPDATED', 'TRADE_CLOSED'], action: 'Planned whale-intelligence evidence; no producer until an adapter with verified data exists', produces: [] })),
]);

const BY_ID = new Map(ENGINES.map((x) => [x.id, x]));
export const engineSpec = (id: string) => BY_ID.get(id);
export const signalTopic = (s: SignalName) => SIGNALS[s];
export const signalForTopic = (topic: string): SignalName | undefined => SIGNAL_NAMES.find((s) => SIGNALS[s] === topic);
export const producersOf = (s: SignalName) => ENGINES.filter((x) => x.produces.includes(s));
export const subscribersOf = (s: SignalName) => ENGINES.filter((x) => x.status === 'IMPLEMENTED' && x.receives.includes(s));

/** Every inconsistency between the engine declarations and the catalog. Empty means the graph is coherent. */
export function validateEngineGraph(engines: readonly EngineSpec[] = ENGINES): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const x of engines) {
    if (ids.has(x.id)) errors.push(`duplicate engine ${x.id}`);
    ids.add(x.id);
    if (x.status === 'PLANNED' && x.produces.length) errors.push(`${x.id} is planned but declares produced signals`);
    for (const s of x.produces) {
      const spec = topicSpec(SIGNALS[s]);
      if (!spec) { errors.push(`${s} has no catalog topic`); continue; }
      if (spec.producer !== x.id) errors.push(`${x.id} produces ${s} but the catalog owner is ${spec.producer}`);
      const needs = AUTHORITATIVE[s];
      if (needs && x.authority !== needs) errors.push(`${x.id} (${x.authority}) may not produce authoritative ${s}`);
    }
  }
  for (const s of SIGNAL_NAMES) {
    const producers = engines.filter((x) => x.produces.includes(s));
    if (AUTHORITATIVE[s] && producers.length !== 1) errors.push(`${s} must have exactly one producer, found ${producers.length}`);
    if (!producers.length && engines.some((x) => x.receives.includes(s))) errors.push(`${s} is received but nothing produces it`);
  }
  return errors;
}

export interface SignalRow { signal: SignalName; topic: string; status: TopicStatus | 'UNCATALOGUED'; priority: string | null; producers: string[]; subscribers: string[]; authoritative: boolean }
export function signalTable(): SignalRow[] {
  return SIGNAL_NAMES.map((s) => {
    const spec = topicSpec(SIGNALS[s]);
    return { signal: s, topic: SIGNALS[s], status: spec?.status ?? 'UNCATALOGUED', priority: spec?.priority ?? null, producers: producersOf(s).map((x) => x.id), subscribers: subscribersOf(s).map((x) => x.id), authoritative: !!AUTHORITATIVE[s] };
  });
}
