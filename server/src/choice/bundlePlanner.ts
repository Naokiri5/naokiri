import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fromUnits, toUnits } from '../portfolio/money.js';

/**
 * An explicit, server-generated PAPER spot thesis plan, not a risk certificate.
 * Do not group unrelated scanner results just because they arrive in one scan.
 * FAST and DEEP must have their own certified venue semantics before joining OMS.
 */
const identity = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
const units = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const PaperBundleIntent = z.object({
  thesisId: identity,
  decisionIds: z.array(identity).min(2).max(5),
  capitalUnits: units,
  riskUnits: units,
  expiresAt: units,
}).strict().refine(plan => new Set(plan.decisionIds).size === plan.decisionIds.length, 'Duplicate decision');
export type PaperBundleIntent = z.infer<typeof PaperBundleIntent>;

/** Stable bundle identity across retries; the full ordered intent is separately bound to that identity. */
export function identifyPaperBundle(plan: PaperBundleIntent) {
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const bundleId = 'bundle_' + hash(['paper-bundle-v1', plan.thesisId, [...plan.decisionIds].sort()]);
  return { bundleId, intentHash: hash(['paper-bundle-v1', plan.thesisId, plan.decisionIds, plan.capitalUnits, plan.riskUnits, plan.expiresAt]) };
}

/** Exact ledger units, rounded conservatively for a ceiling (never round up the authorized budget). */
export function budgetUnits(amount: number): number {
  const rounded = toUnits(amount);
  return fromUnits(rounded) > amount ? rounded - 1 : rounded;
}

/** Conservative upper bound on a nonnegative modeled loss, in ledger units. */
export function lossUnits(amount: number): number {
  const rounded = toUnits(amount);
  const upper = fromUnits(rounded) < amount ? rounded + 1 : rounded;
  if (!Number.isSafeInteger(upper) || upper <= 0) throw new Error('INVALID_BUNDLE_LOSS');
  return upper;
}
