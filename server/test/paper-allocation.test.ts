import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freshDb } from './helpers.js';
import { all, closeDb, run } from '../src/db/db.js';
import { changePaperAllocation } from '../src/portfolio/allocation.js';
import { reconcile } from '../src/portfolio/calendar.js';
import { cashBalance, ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { audit, verifyAuditChain } from '../src/core/audit.js';

const request = { direction: 'WITHDRAW' as const, amount: 80, requestId: 'a0000000-0000-4000-8000-000000000001' };
const another = 'a0000000-0000-4000-8000-000000000002';
describe('canonical atomic owner PAPER allocation', () => {
  beforeEach(() => { freshDb(false); ledger(PAPER_ACCOUNT, 'DEPOSIT', 100); });
  afterEach(closeDb);
  it('checks cash under the same transaction, writes exact units, and replays only identical intent', () => {
    const receipt = changePaperAllocation(request);
    expect(receipt.replayed).toBe(false);
    expect(cashBalance()).toBe(20);
    expect(changePaperAllocation(request)).toEqual({ ...receipt, replayed: true });
    expect(() => changePaperAllocation({ ...request, amount: 79 })).toThrow(/conflict/);
    expect(() => changePaperAllocation({ ...request, requestId: another })).toThrow(/available paper cash/);
    expect(all("SELECT amount_units FROM ledger_entries WHERE kind='WITHDRAW'")).toEqual([{ amount_units: -8_000_000_000 }]);
    expect(all("SELECT action FROM audit_log")).toEqual([{ action: 'bot.allocation' }]);
    expect(verifyAuditChain()).toMatchObject({ ok: true, entries: 1 });
  });
  it('rolls back ledger if audit fails; exact retry can succeed', () => {
    run("CREATE TRIGGER fail_allocation_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'injected audit fault'); END");
    expect(() => changePaperAllocation(request)).toThrow(/injected audit fault/);
    expect(cashBalance()).toBe(100);
    expect(all('SELECT * FROM audit_log')).toHaveLength(0);
    run('DROP TRIGGER fail_allocation_audit');
    expect(changePaperAllocation(request).replayed).toBe(false);
    expect(cashBalance()).toBe(20);
  });
  it('rejects sub-unit amounts and unsafe ledger evidence', () => {
    expect(() => changePaperAllocation({ ...request, amount: 0.000000001 })).toThrow(/exact positive cash units/);
    run("UPDATE ledger_entries SET amount_units=amount_units+100");
    expect(() => changePaperAllocation(request)).toThrow('PAPER_ALLOCATION_LEDGER_UNVERIFIED');
    expect(all("SELECT id FROM ledger_entries")).toHaveLength(1);
  });
  it('rejects negative reconciled cash even when exact ledger amounts agree', () => {
    ledger(PAPER_ACCOUNT, 'WITHDRAW', -101);
    expect(reconcile()).toMatchObject({ ok:false, cash:-1, unitsMissing:0, unitsDivergence:0 });
    expect(() => changePaperAllocation({ ...request, direction:'DEPOSIT' })).toThrow('PAPER_ALLOCATION_LEDGER_UNVERIFIED');
  });
  it('recognizes the same UUID regardless of case and refuses a missing audit predecessor', () => {
    audit('test', 'prior');
    const receipt = changePaperAllocation(request);
    expect(changePaperAllocation({ ...request, requestId: request.requestId.toUpperCase() })).toEqual({ ...receipt, replayed:true });
    run("DELETE FROM audit_log WHERE action='prior'");
    expect(() => changePaperAllocation(request)).toThrow('PAPER_ALLOCATION_AUDIT_UNVERIFIED');
    expect(cashBalance()).toBe(20);
  });
  it('will not report successful replay when audit evidence is missing or corrupted', () => {
    changePaperAllocation(request);
    run("UPDATE audit_log SET hash='wrong'");
    expect(() => changePaperAllocation(request)).toThrow('PAPER_ALLOCATION_AUDIT_UNVERIFIED');
    expect(cashBalance()).toBe(20);
  });
});
