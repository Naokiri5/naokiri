/**
 * Strategy admission of the deterministic risk gate, shared by the incumbent SQLite gate and the PostgreSQL rehearsal
 * (PHOENIX PH03). The facts are the persisted owner suspension list and the persisted strategy lifecycle row; the
 * verdict is a pure function, so both stores reach the same reason codes in the same order. Both reads run on every
 * evaluation, exactly as the incumbent gate did, and a corrupt suspension setting throws, which fails the gate closed.
 * Not part of this contract: the owner kill list (control state) and the out-of-sample qualification verdict, which
 * is derived from lab evidence and an in-memory strategy registry. The gate runs it only when `qualify` is true.
 */
export interface StrategyAdmissionFacts {
  /** The strategy id is in the stored `suspendedStrategies` setting. */
  suspended: boolean;
  /** The persisted lifecycle row, null when the strategy is not registered. */
  strategy: { status: string; version: string } | null;
}

export interface StrategyAdmissionArgs { strategyId: string }

export const SUSPENDED_STRATEGIES_KEY = 'suspendedStrategies';

/** Explicit dialect choices for this known query set. Both lookups are by primary key, so no ordering is needed. */
export function strategyAdmissionQueries(dialect: 'sqlite' | 'postgres') {
  const n = (i: number) => (dialect === 'sqlite' ? '?' : `$${i}`);
  return {
    suspended: `SELECT value FROM settings WHERE key=${n(1)}`,
    strategy: `SELECT status,version FROM strategies WHERE id=${n(1)}`,
  };
}

/** Bound parameters for each query, in placeholder order. */
export function strategyAdmissionParams(a: StrategyAdmissionArgs) {
  return { suspended: [SUSPENDED_STRATEGIES_KEY], strategy: [a.strategyId] };
}

/**
 * Database rows to facts. A missing setting is an empty list. Malformed JSON throws the JSON.parse error, as the
 * incumbent gate did; a value that is not a list also throws, because it cannot say who is suspended.
 */
export function strategyAdmissionFacts(strategyId: string, rows: {
  suspended?: { value: unknown } | null; strategy?: { status: unknown; version: unknown } | null;
}): StrategyAdmissionFacts {
  let list: unknown[] = [];
  if (rows.suspended) {
    const parsed: unknown = JSON.parse(String(rows.suspended.value));
    // Every element must name a strategy; a malformed entry cannot say who is suspended.
    if (!Array.isArray(parsed) || !parsed.every(v => typeof v === 'string' && v.length > 0)) throw new Error('SUSPENDED_STRATEGIES_INVALID');
    list = parsed;
  }
  const st = rows.strategy;
  if (st && (typeof st.status !== 'string' || typeof st.version !== 'string')) throw new Error('STRATEGY_ROW_INVALID');
  return {
    suspended: list.includes(strategyId),
    strategy: st ? { status: st.status as string, version: st.version as string } : null,
  };
}

/** Lifecycle states that may trade; LIVE_CANDIDATE is still evaluated on paper only and grants no live path. */
export const ADMISSIBLE_STATUSES = ['PAPER', 'LIVE_CANDIDATE'];

/**
 * Suspension, registration, promotion and version rules, in the incumbent order. `qualify` tells the gate that
 * the strategy passed every stored-state rule, so the evidence qualification verdict applies next.
 */
export function strategyAdmissionVerdict(facts: StrategyAdmissionFacts, strategyId: string, strategyVersion: string | undefined) {
  const deny: string[] = [];
  if (facts.suspended) deny.push(`STRATEGY_SUSPENDED:${strategyId}`);
  const st = facts.strategy;
  if (!st) deny.push(`STRATEGY_NOT_REGISTERED:${strategyId}`);
  else if (!ADMISSIBLE_STATUSES.includes(st.status)) deny.push(`STRATEGY_NOT_PROMOTED:${strategyId} is ${st.status} (promote to PAPER in Strategy Lab)`);
  else if (strategyVersion !== undefined && strategyVersion !== st.version) deny.push('STRATEGY_VERSION_MISMATCH');
  else return { deny, qualify: true };
  return { deny, qualify: false };
}
