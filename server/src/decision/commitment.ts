import { canonical } from '../core/signing.js';
import { sha256 } from '../core/util.js';
import type { DecisionReport } from './engine.js';

/** A digest over the exact execution-bound report. This detects missing/corrupted
 * persisted evidence, not an attacker able to rewrite both data and its digest. */
export function decisionEvidenceHash(report: DecisionReport): string {
  const { evidenceHash: _hash, ...payload } = report;
  return sha256(canonical(payload));
}
