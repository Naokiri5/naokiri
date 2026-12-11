import { z } from 'zod';
import { auditRecord } from '../core/audit.js';
import { fromUnits, toUnits, checkedUnits } from './money.js';
import { PAPER_ACCOUNT } from './accountIdentity.js';

/** One request identity, one canonical PAPER ledger row; never a wallet transaction. */
export const PaperAllocationRequest = z.object({
  amount: z.number().positive().max(10_000_000),
  direction: z.enum(['DEPOSIT', 'WITHDRAW']),
  requestId: z.uuid(),
});
export type PaperAllocationRequest = z.infer<typeof PaperAllocationRequest>;
export const ALLOCATION_NOTE = 'owner paper allocation change';
export const ALLOCATION_ACTION = 'bot.allocation';
export const ALLOCATION_CANCEL_ACTION = 'bot.allocation.cancel';
export class AllocationConflict extends Error {
  readonly statusCode = 409;
}
export class AllocationInvalid extends Error {
  readonly statusCode = 400;
}
export function prepareAllocation(input: PaperAllocationRequest) {
  const parsed = PaperAllocationRequest.parse(input);
  const request = { ...parsed, requestId: parsed.requestId.toLowerCase() };
  const units = toUnits(request.amount);
  if (units <= 0 || fromUnits(units) !== request.amount)
    throw new AllocationInvalid('Paper allocation must be representable in exact positive cash units');
  const amountUnits = request.direction === 'DEPOSIT' ? units : -units;
  const ledgerId = 'allocation_' + request.requestId;
  return {
    ledgerId, account: PAPER_ACCOUNT, kind: request.direction, amount: fromUnits(amountUnits),
    amountUnits, ref: request.requestId, note: ALLOCATION_NOTE,
    detail: { amount: request.amount, direction: request.direction, requestId: request.requestId, ledgerId },
  };
}
export type AllocationPlan = ReturnType<typeof prepareAllocation>;
export function assertAllocationBalance(cashUnits: unknown, missing: unknown, diverged: unknown, plan: AllocationPlan) {
  const cash = checkedUnits(cashUnits);
  if (checkedUnits(missing) !== 0 || checkedUnits(diverged) !== 0 || cash < 0)
    throw new Error('PAPER_ALLOCATION_LEDGER_UNVERIFIED');
  const remaining = cash + plan.amountUnits;
  if (!Number.isSafeInteger(remaining)) throw new AllocationInvalid('Paper allocation exceeds supported cash precision');
  if (remaining < 0) throw new AllocationConflict('Cannot remove more than available paper cash');
  return remaining;
}

export interface AllocationLedgerRow {
  account: unknown; kind: unknown; amount: unknown; amount_units: unknown; ref: unknown; note: unknown; ts: unknown;
}
export function assertAllocationReplay(row: AllocationLedgerRow, plan: AllocationPlan) {
  if (row.account !== plan.account || row.kind !== plan.kind || row.amount !== plan.amount ||
      checkedUnits(row.amount_units) !== plan.amountUnits || row.ref !== plan.ref || row.note !== plan.note)
    throw new AllocationConflict('Paper allocation request identity conflicts with existing ledger evidence');
  const ts = checkedUnits(row.ts);
  if (ts <= 0) throw new Error('PAPER_ALLOCATION_LEDGER_UNVERIFIED');
  return ts;
}

export function assertAllocationAudit(rows: { ts: unknown; prev_hash: unknown; hash: unknown; predecessor_hash: unknown; successor_prev_hash: unknown; has_successor: unknown }[], at: number, detail: unknown, action = ALLOCATION_ACTION) {
  const row = rows[0];
  if (rows.length !== 1 || row.ts !== at || row.prev_hash !== row.predecessor_hash ||
      (row.has_successor !== 0 && row.has_successor !== 1) ||
      (row.has_successor === 1 && row.successor_prev_hash !== row.hash) ||
      (row.prev_hash !== null && (typeof row.prev_hash !== 'string' || !/^[a-f0-9]{64}$/.test(row.prev_hash))) ||
      row.hash !== auditRecord(row.prev_hash, at, 'owner', action, detail).hash)
    throw new Error('PAPER_ALLOCATION_AUDIT_UNVERIFIED');
}

/** Direct neighboring links detect missing local predecessors/successors; full-chain verification remains separate. */
export const ALLOCATION_AUDIT_PROJECTION = `a.ts,a.prev_hash,a.hash,
  (SELECT p.hash FROM audit_log p WHERE p.id<a.id ORDER BY p.id DESC LIMIT 1) predecessor_hash,
  (SELECT n.prev_hash FROM audit_log n WHERE n.id>a.id ORDER BY n.id LIMIT 1) successor_prev_hash,
  CASE WHEN EXISTS(SELECT 1 FROM audit_log n WHERE n.id>a.id) THEN 1 ELSE 0 END has_successor`;
