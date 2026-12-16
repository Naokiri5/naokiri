/** Pure persisted mandate contract shared by runtime stores. */
export const MARKET_SCOPES = ['BINANCE_SPOT', 'SOLANA_MEMECOIN', 'FUTURES'] as const;
export type MarketScope = (typeof MARKET_SCOPES)[number];
export type EntryScope = MarketScope | 'UNSUPPORTED';
export type SessionLane = 'SPOT_PAPER' | 'FAST' | 'DEEP';

/** Each session lane is bound to exactly one market scope. */
export const LANE_SCOPE: Readonly<Record<SessionLane, MarketScope>> = {
  SPOT_PAPER: 'BINANCE_SPOT', FAST: 'SOLANA_MEMECOIN', DEEP: 'FUTURES',
};

export const MANDATE_LIMITS = { minDurationHours: 1, maxDurationHours: 720 } as const;

export interface MandateRequest { capitalCeiling: number; durationHours: number }

export interface TradingMandate {
  market_scope: MarketScope;
  capital_ceiling: number;
  risk_policy_version: number;
  authorized_by: string;
  authorized_at: number;
  expires_at: number;
  strategy_config_version: string;
}
/** Mandate columns as persisted on `brainos_sessions`. All are null on sessions created before migration 7. */
export type MandateColumns = { [K in keyof TradingMandate]: TradingMandate[K] | null };
export const NO_MANDATE: MandateColumns = {
  market_scope: null, capital_ceiling: null, risk_policy_version: null, authorized_by: null,
  authorized_at: null, expires_at: null, strategy_config_version: null,
};

export function completeMandate(columns: MandateColumns): TradingMandate | null {
  const { market_scope: scope, capital_ceiling: ceiling, risk_policy_version: policy, authorized_by: by,
    authorized_at: authorizedAt, expires_at: expiresAt, strategy_config_version: strategies } = columns;
  if (!scope || !(MARKET_SCOPES as readonly string[]).includes(scope)) return null;
  if (ceiling === null || !Number.isFinite(ceiling) || ceiling <= 0) return null;
  if (policy === null || !Number.isSafeInteger(policy) || !by || !strategies) return null;
  if (authorizedAt === null || expiresAt === null || !Number.isSafeInteger(authorizedAt) ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= authorizedAt) return null;
  return columns as TradingMandate;
}

/** Read-only view of a session's mandate; null when absent or malformed. */
export const sessionMandate = (columns: MandateColumns) => completeMandate(columns);
