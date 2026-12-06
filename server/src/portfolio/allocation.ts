import { randomUUID } from 'node:crypto';
import { all, get, tx } from '../db/db.js';
import { audit } from '../core/audit.js';
import { LEDGER_BALANCE_PROJECTION } from './money.js';
import { appendLedgerEntry } from './ledger.js';
import {
  ALLOCATION_ACTION, ALLOCATION_AUDIT_PROJECTION, assertAllocationAudit, assertAllocationBalance, assertAllocationReplay,
  prepareAllocation, type AllocationLedgerRow, type PaperAllocationRequest,
} from './allocationContract.js';

/** Called only by the authenticated owner route. All checks and both writes share the existing SQLite write lock. */
export function changePaperAllocation(input: Omit<PaperAllocationRequest, 'requestId'> & { requestId?: string }) {
  const plan = prepareAllocation({ ...input, requestId: input.requestId ?? randomUUID() });
  return tx(() => {
    const existing = get<AllocationLedgerRow>('SELECT * FROM ledger_entries WHERE id=?', plan.ledgerId);
    if (existing) {
      const at = assertAllocationReplay(existing, plan);
      const evidence = all<Parameters<typeof assertAllocationAudit>[0][number]>(
        `SELECT ${ALLOCATION_AUDIT_PROJECTION} FROM audit_log a WHERE a.actor=? AND a.action=? AND a.detail=? LIMIT 2`,
        'owner', ALLOCATION_ACTION, JSON.stringify(plan.detail));
      assertAllocationAudit(evidence, at, plan.detail);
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
