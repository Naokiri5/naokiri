import { randomUUID } from 'node:crypto';
import { all, get, readOnlySnapshot, tx } from '../db/db.js';
import { audit } from '../core/audit.js';
import { LEDGER_BALANCE_PROJECTION } from './money.js';
import { appendLedgerEntry } from './ledger.js';
import {
  ALLOCATION_ACTION, ALLOCATION_AUDIT_PROJECTION, ALLOCATION_CANCEL_ACTION, AllocationConflict, assertAllocationAudit,
  assertAllocationBalance, assertAllocationReplay,
  PaperAllocationRequest, prepareAllocation, type AllocationLedgerRow, type AllocationPlan,
} from './allocationContract.js';

type Resolution = { status: 'BOOKED'; ledgerId: string } | { status: 'CANCELLED' | 'UNCONFIRMED'; requestId: string };

function allocationAudit(action: string, detail: object) {
  return all<Parameters<typeof assertAllocationAudit>[0][number]>(
    `SELECT ${ALLOCATION_AUDIT_PROJECTION} FROM audit_log a WHERE a.actor=? AND a.action=? AND a.detail=? LIMIT 2`,
    'owner', action, JSON.stringify(detail));
}

function verifyAllocationReceipt(row: AllocationLedgerRow, plan: AllocationPlan) {
  const at = assertAllocationReplay(row, plan);
  assertAllocationAudit(allocationAudit(ALLOCATION_ACTION, plan.detail), at, plan.detail);
}

function resolution(requestId: string): Resolution {
  const ledgerId = 'allocation_' + requestId;
  const existing = get<AllocationLedgerRow>('SELECT * FROM ledger_entries WHERE id=?', ledgerId);
  const detail = { requestId };
  const cancellations = allocationAudit(ALLOCATION_CANCEL_ACTION, detail);
  if (existing) {
    if (cancellations.length) throw new Error('PAPER_ALLOCATION_EVIDENCE_CONFLICT');
    if ((existing.kind !== 'DEPOSIT' && existing.kind !== 'WITHDRAW') ||
        typeof existing.amount !== 'number' || !Number.isFinite(existing.amount)) {
      throw new Error('PAPER_ALLOCATION_LEDGER_UNVERIFIED');
    }
    const plan = prepareAllocation({ requestId, direction: existing.kind, amount: Math.abs(existing.amount) });
    verifyAllocationReceipt(existing, plan);
    return { status: 'BOOKED', ledgerId };
  }
  if (!cancellations.length) return { status: 'UNCONFIRMED', requestId };
  const at = cancellations[0].ts;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) throw new Error('PAPER_ALLOCATION_AUDIT_UNVERIFIED');
  assertAllocationAudit(cancellations, at, detail, ALLOCATION_CANCEL_ACTION);
  return { status: 'CANCELLED', requestId };
}

/** Confirm an existing result without admitting a new allocation or returning account data. */
export function readPaperAllocationReceipt(requestId: string): Resolution {
  const ref = PaperAllocationRequest.shape.requestId.parse(requestId).toLowerCase();
  return readOnlySnapshot(() => resolution(ref));
}

/** Resolve a lost request while holding the same SQLite writer lock as the allocation. */
export function finalizePaperAllocation(requestId: string): Resolution {
  const ref = PaperAllocationRequest.shape.requestId.parse(requestId).toLowerCase();
  return tx(() => {
    const current = resolution(ref);
    if (current.status !== 'UNCONFIRMED') return current;
    audit('owner', ALLOCATION_CANCEL_ACTION, { requestId: ref });
    const recorded = resolution(ref);
    if (recorded.status !== 'CANCELLED') throw new Error('PAPER_ALLOCATION_CANCELLATION_UNVERIFIED');
    return recorded;
  });
}

/** Called only by the authenticated owner route. All checks and both writes share the existing SQLite write lock. */
export function changePaperAllocation(input: Omit<PaperAllocationRequest, 'requestId'> & { requestId?: string }) {
  const plan = prepareAllocation({ ...input, requestId: input.requestId ?? randomUUID() });
  return tx(() => {
    if (allocationAudit(ALLOCATION_CANCEL_ACTION, { requestId: plan.ref }).length)
      throw new AllocationConflict('This PAPER allocation request was cancelled');
    const existing = get<AllocationLedgerRow>('SELECT * FROM ledger_entries WHERE id=?', plan.ledgerId);
    if (existing) {
      verifyAllocationReceipt(existing, plan);
      return { ledgerId: plan.ledgerId, replayed: true };
    }
    const balance = get<{ s: unknown; missing: unknown; diverged: unknown }>(
      `SELECT ${LEDGER_BALANCE_PROJECTION} FROM ledger_entries WHERE account=?`, plan.account)!;
    assertAllocationBalance(balance.s, balance.missing, balance.diverged, plan);
    const at = Date.now();
    appendLedgerEntry(plan.ledgerId, plan.account, plan.kind, plan.amount, plan.ref, plan.note, at);
    audit('owner', ALLOCATION_ACTION, plan.detail, at);
    return { ledgerId: plan.ledgerId, replayed: false };
  });
}
