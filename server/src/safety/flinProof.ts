/** Shared existing FLIN safety policy. This evaluator never creates an execution certificate. */
export const FLIN_PROOF_MAX_AGE_MS = 30_000;
const validText = (s: string) => typeof s === 'string' && s.length >= 4 && s.length <= 200 && !/[\x00-\x1f]/.test(s);
const validTs = (n: number) => Number.isSafeInteger(n) && n > 0;

export interface FlinSafetyProof {
  mintAddress: string;
  verifiedAt: number;
  verificationComplete: boolean;
  mintAuthorityRevokedOrSafe: boolean;
  freezeAuthorityRevokedOrSafe: boolean;
  topHolderConcentrationPct?: number;
  extensions: { hasPermanentDelegate: boolean; hasTransferHook: boolean;
    hasNonTransferable: boolean; hasUnknownExtension: boolean };
  sellSimulationSucceeded: boolean;
}
export interface FlinRoundTripProof {
  mintAddress: string; verifiedAt: number; plannedSizeSol: number;
  buySimulationSucceeded: boolean; sellableAtPlannedSize: boolean;
  expectedGrossPnlSol: number; allInRoundTripCostSol: number;
}
export type FlinExecutionEvidenceDecision = {
  tradingAuthority: false;
  disposition: 'NO_TRADE' | 'RESEARCH_QUALIFIED';
  reason: string; expectedNetEdgeSol: number | null;
};

/** Shared token-proof rules for FLIN and offline bundle rehearsal; still not execution authority. */
export function flinSafetyDenial(mint: string, safety: FlinSafetyProof | null, now: number): string | null {
  if (!validTs(now) || !validText(mint)) return 'INVALID_MINT_OR_CLOCK';
  if (!safety || safety.mintAddress !== mint || safety.verificationComplete !== true
    || !validTs(safety.verifiedAt) || safety.verifiedAt > now || now - safety.verifiedAt > FLIN_PROOF_MAX_AGE_MS)
    return 'TOKEN_SAFETY_UNVERIFIED_OR_STALE';
  if (safety.mintAuthorityRevokedOrSafe !== true || safety.freezeAuthorityRevokedOrSafe !== true ||
      safety.extensions?.hasPermanentDelegate !== false || safety.extensions?.hasTransferHook !== false ||
      safety.extensions?.hasNonTransferable !== false || safety.extensions?.hasUnknownExtension !== false)
    return 'TOKEN_AUTHORITY_OR_EXTENSION_RISK';
  if (safety.topHolderConcentrationPct == null || !Number.isFinite(safety.topHolderConcentrationPct)
    || safety.topHolderConcentrationPct < 0 || safety.topHolderConcentrationPct > 100
    || safety.topHolderConcentrationPct > 25)
    return 'CONCENTRATED_OR_UNVERIFIED_HOLDERS';
  if (safety.sellSimulationSucceeded !== true) return 'SELL_SIMULATION_FAILED';
  return null;
}

/**
 * Only a verified token-proof AND same-size round-trip quote may pass RESEARCH_QUALIFIED.
 * This is still advisory; existing Choice/Risk/OMS and a certified signer must independently approve.
 */
export function evaluateFlinEvidence(
  mint: string, safety: FlinSafetyProof | null, route: FlinRoundTripProof | null, now = Date.now(),
): FlinExecutionEvidenceDecision {
  const no = (reason: string): FlinExecutionEvidenceDecision =>
    ({ tradingAuthority: false, disposition: 'NO_TRADE', reason, expectedNetEdgeSol: null });
  const safetyDenial = flinSafetyDenial(mint, safety, now);
  if (safetyDenial) return no(safetyDenial);
  if (!route || route.mintAddress !== mint || !validTs(route.verifiedAt)
    || route.verifiedAt > now || now - route.verifiedAt > FLIN_PROOF_MAX_AGE_MS
    || route.buySimulationSucceeded !== true || route.sellableAtPlannedSize !== true
    || !Number.isFinite(route.plannedSizeSol) || route.plannedSizeSol <= 0)
    return no('ROUND_TRIP_ROUTE_UNVERIFIED_OR_STALE');
  if (![route.expectedGrossPnlSol, route.allInRoundTripCostSol].every(Number.isFinite)
    || route.allInRoundTripCostSol < 0) return no('INVALID_COST_EVIDENCE');
  const edge = route.expectedGrossPnlSol - route.allInRoundTripCostSol;
  if (!Number.isFinite(edge) || !(edge > 0)) return no('NONPOSITIVE_ROUND_TRIP_NET_EDGE');
  return { tradingAuthority: false, disposition: 'RESEARCH_QUALIFIED',
    reason: 'ADVISORY_ONLY_OMS_AND_RELEASE_GATES_REQUIRED', expectedNetEdgeSol: edge };
}
