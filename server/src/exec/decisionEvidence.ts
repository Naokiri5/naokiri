import { decisionEvidenceDenial } from '../decision/commitment.js';
import type { DecisionReport } from '../decision/engine.js';

/** Revalidate new exposure under the OMS transaction, including owner approvals. Never an exit gate. */
export function entryDecisionEvidenceDenial(report: DecisionReport, at: number): string | null {
  return decisionEvidenceDenial(report, at);
}
