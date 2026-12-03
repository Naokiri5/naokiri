import { canonical } from '../core/signing.js';
import { sha256 } from '../core/util.js';
import type { FeatureSnapshot } from '../features/indicators.js';
import type { DataQuality } from './quality.js';
import type { WorkerContext } from '../workers/types.js';

const select = <T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> =>
  Object.fromEntries(keys.map(key => [key, value[key]])) as Pick<T, K>;

/** Project only canonical engine features, never incidental provider/runtime fields. */
export function copyFeatureSnapshot(f: FeatureSnapshot | null | undefined): FeatureSnapshot | null {
  return f ? select(f, ['t', 'n', 'close', 'ema9', 'ema20', 'ema50', 'ema200', 'rsi14', 'atr14', 'atrPct',
    'macd', 'macdSignal', 'macdHist', 'adx14', 'plusDI', 'minusDI', 'bbMid', 'bbUpper', 'bbLower', 'bbWidth', 'bbPctB',
    'donchHigh20', 'donchLow20', 'donchHigh55', 'donchLow55', 'obv', 'obvSlope10', 'volZ20', 'relVol20', 'takerBuyRatio',
    'ret1', 'ret5', 'ret20', 'roc10', 'realizedVol20', 'stochK14', 'williamsR14', 'cci20', 'mfi14', 'vwap20', 'zscore20',
    'swingHigh', 'swingLow', 'ema20Slope5', 'ema50Slope10', 'bbWidthPctile100', 'efficiencyRatio10']) : null;
}

function copyQuality(q: DataQuality): DataQuality {
  return { ...select(q, ['status', 'quoteAgeMs', 'candleAgeMs', 'bookAgeMs', 'independentSources', 'maxDeviationPct']),
    sources: [...q.sources], issues: [...q.issues] };
}

/** Detach the bounded set of worker-visible inputs from market engines before asynchronous dispatch.
 * No indicator is recalculated and no caller-owned object is frozen. Unknown fields are not copied. */
export function detachWorkerContext(ctx: WorkerContext): WorkerContext {
  const c = ctx.candidate, signal = c.signal;
  return {
    ...(ctx.memorySnapshotId === undefined ? {} : { memorySnapshotId: ctx.memorySnapshotId }),
    candidate: {
      ...select(c, ['id', 'eventId', 'traceId', 'instrumentId', 'symbol', 'base', 'market', 'venue',
        'strategyId', 'strategyVersion', 'interval', 'regime', 'createdAt', 'product', 'hypothesisSide']),
      signal: { ...select(signal, ['direction', 'entryRef', 'stop', 'maxHoldBars', 'trailAfterR', 'trigger', 'invalidation']),
        targets: signal.targets.map(target => select(target, ['r', 'fraction'])), reasons: [...signal.reasons] },
    },
    f: Object.fromEntries((['15m', '1h', '4h'] as const).filter(iv => Object.hasOwn(ctx.f, iv))
      .map(iv => [iv, copyFeatureSnapshot(ctx.f[iv])])),
    ...(ctx.frameQuality ? { frameQuality: Object.fromEntries(['15m', '1h', '4h', 'btc1h', 'btc4h']
      .filter(iv => Object.hasOwn(ctx.frameQuality!, iv)).map(iv => [iv, copyQuality(ctx.frameQuality![iv])])) } : {}),
    btc1h: copyFeatureSnapshot(ctx.btc1h), btc4h: copyFeatureSnapshot(ctx.btc4h),
    ticker: ctx.ticker ? select(ctx.ticker, ['last', 'changePct', 'quoteVolume', 'trades', 'high', 'low']) : null,
    impact: ctx.impact ? select(ctx.impact, ['spreadBps', 'impactBps', 'depth1pct', 'filledFully', 'bookImbalance']) : null,
    intendedNotional: ctx.intendedNotional, feeRate: ctx.feeRate, quality: copyQuality(ctx.quality),
    safety: { ...select(ctx.safety, ['status', 'eligibleForAutomation']), reasons: [...ctx.safety.reasons],
      checks: ctx.safety.checks.map(check => select(check, ['name', 'result', 'detail'])) },
    news: ctx.news ? { ...select(ctx.news, ['relevant', 'positive', 'negative', 'highImpactMacro']), headlines: [...ctx.news.headlines] } : null,
    prints: ctx.prints ? select(ctx.prints, ['buyNotional', 'sellNotional', 'count']) : null,
    corrToBtc: ctx.corrToBtc,
    ...(ctx.breadth === undefined ? {} : { breadth: ctx.breadth ? select(ctx.breadth, ['universe', 'advancers', 'decliners', 'asOf']) : null }),
    strategyStats: ctx.strategyStats ? select(ctx.strategyStats, ['trades', 'expectancyR', 'profitFactor']) : null,
  };
}

const frozen = new WeakSet<WorkerContext>();
const frozenHashes = new WeakMap<WorkerContext, string>();
function deepFreeze(value: unknown) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
}

/** Enrich the memory reference before calling this. Reusing an already detached, frozen
 * context avoids extra copies; callers cannot claim this by shallow-freezing their own object. */
export function freezeWorkerContext(ctx: WorkerContext): WorkerContext {
  if (frozen.has(ctx)) return ctx;
  const copy = detachWorkerContext(ctx);
  deepFreeze(copy);
  frozen.add(copy);
  return copy;
}

/** Store the same allowed inputs as the hash, not an inferred feature subset. JS non-finite
 * values remain unavailable to workers (NaN etc.); serialized evidence uses null plus
 * the original non-finite value's path/type, never zero or fabricated history. */
export function workerContextEvidence(ctx: WorkerContext) {
  const { memorySnapshotId: _reference, ...context } = frozen.has(ctx) ? ctx : detachWorkerContext(ctx);
  const unavailableNumbers: { path: string[]; value: 'NaN' | 'Infinity' | '-Infinity' }[] = [];
  const normalize = (value: unknown, path: string[]): unknown => {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      unavailableNumbers.push({ path, value: Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity' });
      return null;
    }
    if (Array.isArray(value)) return value.map((item, i) => normalize(item, [...path, String(i)]));
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().filter(key => record[key] !== undefined)
        .map(key => [key, normalize(record[key], [...path, key])]));
    }
    return value;
  };
  return { schemaVersion: 'mia.worker-context.v1' as const, context: normalize(context, []), unavailableNumbers };
}

export function workerContextHash(ctx: WorkerContext): string {
  const cached = frozenHashes.get(ctx);
  if (cached) return cached;
  const hash = sha256(canonical(workerContextEvidence(ctx)));
  // All references behind a helper-owned frozen context are immutable. Never cache
  // mutable inputs or caller-supplied shallow-frozen objects.
  if (frozen.has(ctx)) frozenHashes.set(ctx, hash);
  return hash;
}
