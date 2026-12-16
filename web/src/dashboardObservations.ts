function observationRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function finite(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function observationCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** DITAS returns an explicitly labeled rollup from the actual PAPER orders and fills. */
export function readDitasPaperPerformance(value: unknown) {
  const actual = observationRecord(value);
  if (actual?.label !== 'PAPER') return null;
  const orders = observationCount(actual.orders);
  const fills = observationCount(actual.fills);
  const closedPositions = observationCount(actual.closedPositions);
  const realizedPnl = finite(actual.realizedPnl);
  const fees = finite(actual.fees);
  if (orders === null || fills === null || closedPositions === null || realizedPnl === null || fees === null || fees < 0) return null;
  return { orders, fills, closedPositions, realizedPnl, fees };
}

/** The existing ledger projection may contain estimated valuation when executable marks are absent. */
export function readPaperAccountObservation(value: unknown) {
  const account = observationRecord(value);
  if (account?.account !== 'paper-bot') return null;
  const openCount = observationCount(account.openCount);
  const marks = account.marksMissing;
  const marksMissing = openCount !== null && Array.isArray(marks) && marks.length <= openCount &&
    marks.every(id => typeof id === 'string' && id.length > 0) && new Set(marks).size === marks.length
    ? marks.length : null;
  const valued = (field: unknown) => marksMissing === 0 ? finite(field) : null;
  return {
    cash: finite(account.cash), deposits: finite(account.deposits), openCount, marksMissing,
    equity: valued(account.equity), positionsValue: valued(account.positionsValue), unrealizedPnl: valued(account.unrealizedPnl),
    openRiskPct: valued(account.openRiskPct), dailyPnlPct: valued(account.dailyPnlPct),
    weeklyPnlPct: valued(account.weeklyPnlPct), drawdownPct: valued(account.drawdownPct),
    realizedToday: finite(account.realizedToday),
  };
}

/** These are ages captured in a historical decision and may be unavailable independently. */
export function readDecisionFreshness(value: unknown) {
  const freshness = observationRecord(value);
  const elapsed = (candidate: unknown) => {
    const age = finite(candidate);
    return age !== null && age >= 0 ? age : null;
  };
  const quoteAgeMs = elapsed(freshness?.quoteAgeMs);
  const candleAgeMs = elapsed(freshness?.candleAgeMs);
  const bookAgeMs = elapsed(freshness?.bookAgeMs);
  const state = freshness?.status;
  const status = state === 'FAIL' || state === 'WARN' ||
    (state === 'OK' && quoteAgeMs !== null && candleAgeMs !== null && bookAgeMs !== null) ? state : null;
  return { status, quoteAgeMs, bookAgeMs };
}

/** The persisted control flags describe owner controls, without asserting worker or protection activity. */
export function readControlObservation(value: unknown) {
  const control = observationRecord(value);
  const mode = control?.mode;
  if (mode !== 'OBSERVE' && mode !== 'PAPER' && mode !== 'APPROVAL') return null;
  if (typeof control?.emergency !== 'boolean' || typeof control.pausedNewOrders !== 'boolean') return null;
  return { mode, emergency: control.emergency, pausedNewOrders: control.pausedNewOrders };
}
