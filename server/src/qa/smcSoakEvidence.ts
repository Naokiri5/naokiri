import { payloadHash } from '../fabric/contracts.js';
import { PAPER_SOAK_MAX_GAP_MS, PAPER_SOAK_MS, PAPER_SOAK_REVISION } from './paperSoakEvidence.js';
import type { verifyPaperSoakSnapshot } from './paperSoakSnapshot.js';

/** Preliminary operational baseline window (MIA-SMC-16), not the canonical release soak. */
export const SMC_RESEARCH_WINDOW_MS = 72 * 60 * 60_000;
const RESEARCH_TRADE_SAMPLE_TARGET = 15;
const SHA256 = /^[a-f0-9]{64}$/;
const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

type ResearchObservation = {
  status: 'MISSING_OR_INVALID' | 'STALE' | 'INCOMPLETE' | 'SAMPLED';
  reason: string;
  firstAt: number | null;
  lastAt: number | null;
  elapsedMs: number | null;
  samples: number;
};

/**
 * Project the canonical staged-restore verifier's actual BINANCE_SPOT PAPER
 * observation receipt onto a preliminary 72-hour operational baseline.
 * This is not a SMC or DEEP futures observation/cohort. Do not scan the live
 * database, revalidate the underlying audit chain or replace the canonical
 * soak and reconciliation policies with a separate, shorter gate.
 *
 * The manifest digest is a consistency check, not independent authentication.
 * The normal caller must obtain the receipt directly from
 * verifyPaperSoakSnapshot (which checks the staged restore, chain, scope,
 * mandate and settlement reconciliation). No durable SMC setup→OMS lineage,
 * verified SMC settlements, single-use mitigation registry or DITAS
 * counterfactual cohort is available. Never count general PAPER positions as
 * SMC trades or infer missing financial results. This function cannot
 * certify any operation or produce a release token.
 */
export function evaluateSmcResearchSoak(
  snapshot: ReturnType<typeof verifyPaperSoakSnapshot>, now: number,
) {
  const { manifestSha256, ...body } = snapshot;
  let receiptIntact = false;
  try {
    receiptIntact = SHA256.test(manifestSha256) && payloadHash(body) === manifestSha256;
  } catch { /* malformed receipt */ }

  let observation: ResearchObservation = {
    status: 'MISSING_OR_INVALID',
    reason: 'canonical staged PAPER receipt has no valid operational baseline',
    firstAt: null, lastAt: null, elapsedMs: null, samples: 0,
  };

  const trustedProjectionInputs = receiptIntact && SHA256.test(snapshot.snapshotSha256) &&
    PAPER_SOAK_REVISION.test(snapshot.expectedRevision) && positiveInteger(snapshot.sessionVersion) &&
    positiveInteger(now) && snapshot.mandateMatched === true && snapshot.sessionHistoryIntact === true &&
    snapshot.paperControl === true && snapshot.snapshotIntegrity?.ok === true;
  if (trustedProjectionInputs && 'samples' in snapshot &&
      positiveInteger(snapshot.samples) && positiveInteger(snapshot.firstAt) && positiveInteger(snapshot.lastAt) &&
      snapshot.lastAt >= snapshot.firstAt && now >= snapshot.lastAt &&
      snapshot.elapsedMs === snapshot.lastAt - snapshot.firstAt) {
    const stale = now - snapshot.lastAt > PAPER_SOAK_MAX_GAP_MS;
    const complete = snapshot.elapsedMs >= SMC_RESEARCH_WINDOW_MS;
    observation = {
      status: stale ? 'STALE' : complete ? 'SAMPLED' : 'INCOMPLETE',
      reason: stale ? 'last prospective observation outside the accepted sampling cadence'
        : complete ? 'sampled spot operational baseline; not proof of uninterrupted operation'
          : 'preliminary 72-hour sampled spot operational baseline incomplete',
      firstAt: snapshot.firstAt,
      lastAt: snapshot.lastAt,
      elapsedMs: snapshot.elapsedMs,
      samples: snapshot.samples,
    };
  }

  return {
    schema: 'mia.smc.research-soak.v1',
    scope: 'PAPER' as const,
    baselineMarket: 'BINANCE_SPOT' as const,
    qualification: 'NEEDS_EVIDENCE' as const,
    expectedRevision: snapshot.expectedRevision,
    sessionVersion: snapshot.sessionVersion,
    canonicalManifestSha256: receiptIntact ? manifestSha256 : null,
    sourceSnapshotSha256: trustedProjectionInputs ? snapshot.snapshotSha256 : null,
    researchWindowMs: SMC_RESEARCH_WINDOW_MS,
    researchTradeSampleTarget: RESEARCH_TRADE_SAMPLE_TARGET,
    baselineObservation: observation,
    canonicalPaperSoak: {
      targetWindowMs: PAPER_SOAK_MS,
      sampledWindowComplete: observation.status !== 'MISSING_OR_INVALID' && snapshot.observationWindowComplete === true,
      certified: false as const,
    },
    smcObservation: null,
    smcClosedTrades: null,
    performance: null,
    shadowUplift: null,
    singleUseMitigationAudit: null,
    evidenceGaps: [
      'SMC_DEEP_FUTURES_OBSERVATION_WINDOW_UNAVAILABLE',
      'SMC_PROSPECTIVE_SETUP_LINEAGE_UNAVAILABLE',
      'SMC_VERIFIED_SETTLEMENT_COHORT_UNAVAILABLE',
      'SMC_SINGLE_USE_MITIGATION_AUDIT_UNAVAILABLE',
      'SMC_LINKED_COUNTERFACTUAL_COHORT_UNAVAILABLE',
      'INDEPENDENT_RELEASE_CERTIFICATION_REQUIRED',
    ] as const,
    certified: false as const,
    financialAuthority: false as const,
    liveAllowed: false as const,
  };
}
