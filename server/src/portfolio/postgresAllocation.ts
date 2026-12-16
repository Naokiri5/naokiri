import { auditRecord } from '../core/audit.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { LEDGER_BALANCE_PROJECTION } from './money.js';
import {
  ALLOCATION_ACTION, ALLOCATION_AUDIT_PROJECTION, ALLOCATION_CANCEL_ACTION, AllocationConflict,
  assertAllocationAudit, assertAllocationBalance, assertAllocationReplay,
  prepareAllocation, type PaperAllocationRequest,
} from './allocationContract.js';

/**
 * Explicit, write-capable PAPER allocation port; only usable in isolated migration rehearsal.
 * The caller must have owner authority. No API/worker/venue wiring, no wallet transfer.
 * Until every PG financial writer adopts an account-row lock, serialize against all ledger
 * and audit writes in this schema, in that order. Never hold locks across network calls.
 */
export class PostgresPaperAllocation {
  constructor(private readonly session: PostgresRehearsalSession) {}
  async change(input: PaperAllocationRequest) {
    const plan = prepareAllocation(input);
    return this.session.transaction(async query => {
      await query('LOCK TABLE ledger_entries IN SHARE ROW EXCLUSIVE MODE');
      await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
      const cancellation = await query('SELECT 1 FROM audit_log WHERE actor=$1 AND action=$2 AND detail=$3 LIMIT 1',
        ['owner', ALLOCATION_CANCEL_ACTION, JSON.stringify({ requestId: plan.ref })]);
      if (cancellation.length) throw new AllocationConflict('This PAPER allocation request was cancelled');
      const existing = (await query(`SELECT account,kind,amount,amount_units::text,ref,note,ts::text
        FROM ledger_entries WHERE id=$1`, [plan.ledgerId]))[0];
      if (existing) {
        const at = assertAllocationReplay({ account: existing.account, kind: existing.kind, amount: existing.amount,
          amount_units: postgresInteger(existing.amount_units), ref: existing.ref, note: existing.note,
          ts: postgresInteger(existing.ts) }, plan);
        const evidence = (await query(`SELECT ts::text,prev_hash,hash,predecessor_hash,successor_prev_hash,has_successor
          FROM (SELECT ${ALLOCATION_AUDIT_PROJECTION} FROM audit_log a WHERE a.actor=$1 AND a.action=$2 AND a.detail=$3 LIMIT 2) local_links`, ['owner', ALLOCATION_ACTION, JSON.stringify(plan.detail)]))
          .map(row => ({ ts: postgresInteger(row.ts), prev_hash: row.prev_hash, hash: row.hash,
            predecessor_hash: row.predecessor_hash, successor_prev_hash: row.successor_prev_hash, has_successor: row.has_successor }));
        assertAllocationAudit(evidence, at, plan.detail);
        return { ledgerId: plan.ledgerId, replayed: true };
      }
      const balance = (await query(`SELECT s::text, missing::text, diverged::text FROM (SELECT ${LEDGER_BALANCE_PROJECTION} FROM ledger_entries WHERE account=$1) balance`, [plan.account]))[0];
      if (!balance) throw new Error('PAPER_ALLOCATION_LEDGER_UNVERIFIED');
      // Bigint and numeric aggregates must arrive as exact text, not a lossy JS number.
      assertAllocationBalance(postgresInteger(balance.s), postgresInteger(balance.missing), postgresInteger(balance.diverged), plan);
      const at = await postgresClock(query);
      const previous = (await query('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1'))[0];
      if (previous && (typeof previous.hash !== 'string' || !/^[a-f0-9]{64}$/.test(previous.hash)))
        throw new Error('PAPER_ALLOCATION_AUDIT_UNVERIFIED');
      const row = auditRecord(previous ? String(previous.hash) : null, at, 'owner', ALLOCATION_ACTION, plan.detail);
      await query(`INSERT INTO ledger_entries(id,account,ts,kind,amount,amount_units,ref,note)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [plan.ledgerId,plan.account,at,plan.kind,plan.amount,plan.amountUnits,plan.ref,plan.note]);
      await query(`INSERT INTO audit_log(ts,actor,action,detail,prev_hash,hash) VALUES($1,$2,$3,$4,$5,$6)`,
      [row.ts,row.actor,row.action,row.detail,row.prev_hash,row.hash]);
      return { ledgerId: plan.ledgerId, replayed: false };
    });
  }
}
