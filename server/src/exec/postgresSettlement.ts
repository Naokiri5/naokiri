import { auditRecord } from '../core/audit.js';
import { uid } from '../core/util.js';
import { P } from '../db/db.js';
import type { DecisionReport } from '../decision/engine.js';
import type { LeaseFence } from '../ops/leaseContract.js';
import { lockPostgresFence } from '../ops/postgresLease.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { toUnits } from '../portfolio/money.js';
import { QUALITY_LIMITS } from '../market/quality.js';
import { DEFAULT_POLICY } from '../risk/policy.js';
import { buildPaperFillEvent, PAPER_FILL_TOPIC, paperFillSnapshotId } from './fillEvents.js';
import { PAPER_STOP_TYPE, VENUE } from './paperOrders.js';
import { planExitSettlement, settleableExitPosition, sizeExitQuantity, type ExitFillInput, type ExitPositionInput } from './settlementContract.js';

/** Same identity scope the SQLite OMS uses for every active-stop mutation. */
const ACTIVE_STOP_SCOPE = `position_id=$1 AND account=$2 AND client_order_id=$3 AND instrument=$4 AND venue=$5 AND type=$6
  AND side='SELL' AND purpose='PROTECTIVE_STOP' AND status='ACTIVE'`;

export interface PostgresExitRequest {
  positionId: string; wantQty: number; reason: string; feeRate: number; fence: LeaseFence;
  /** Open quantity the caller observed. A different locked quantity means another exit (or a retry of this one)
   * already settled: write nothing. This is the PostgreSQL counterpart of monitorPositions' compare-and-set. */
  expectedQty: number;
  lot: { stepSize: number; minQty: number };
  /**
   * Pure, synchronous market read (no I/O), called after every lock is held: the full-size fill against a fresh
   * book at `nowTs` (database clock), walking past `consumedQty` already sold in this pass, or null.
   */
  priceExit: (qty: number, stopFillBufferPct: number, nowTs: number, consumedQty: number) => ExitFillInput | null;
  consumedQty?: number;
  /** Execution timestamp; must be within the executable quote-age bound of the database clock. */
  at: number;
}
export type PostgresExitResult = { price: number; pnl: number; closed: boolean; qty: number; orderId?: string; fillId?: string } | null;

/**
 * Isolated PostgreSQL rehearsal port of the SQLite exit write unit (oms.ts applyExit), F1 slice 1.
 * Not wired to the runtime, routes or workers: SQLite stays the only authoritative writer until the F2
 * single-writer switch. One unit of work, lock order engine fence -> position -> ledger -> audit, the shared
 * pure plan, and a second fence check before COMMIT. A lost acknowledgement poisons the session; reconcile in
 * a new session and never resend blindly.
 */
export class PostgresExitSettlement {
  constructor(private readonly session: PostgresRehearsalSession) {}

  async settle(request: PostgresExitRequest): Promise<PostgresExitResult> {
    if (request.fence.name !== 'engine') throw new Error('Engine lease lost');
    const consumedQty = request.consumedQty ?? 0;
    if (!Number.isFinite(request.expectedQty) || !Number.isFinite(consumedQty) || consumedQty < 0) throw new Error('EXIT_REQUEST_INVALID');
    return this.session.transaction(async query => {
      await lockPostgresFence(query, request.fence);
      const row = (await query(`SELECT id,instrument,direction,status,qty,entry_price,realized_pnl,decision_id,strategy
        FROM positions WHERE id=$1 AND account=$2 FOR UPDATE`, [request.positionId, PAPER_ACCOUNT]))[0];
      const position = row ? {
        id: String(row.id), instrument: String(row.instrument), direction: String(row.direction), status: String(row.status),
        qty: Number(row.qty), entry_price: Number(row.entry_price), realized_pnl: Number(row.realized_pnl),
      } satisfies ExitPositionInput : null;
      if (!settleableExitPosition(position) || position.qty !== request.expectedQty) return null;
      const { qty, remaining } = sizeExitQuantity(position.qty, request.wantQty, request.lot.stepSize, request.lot.minQty);
      if (!(qty > 0)) return { price: 0, pnl: 0, closed: false, qty: 0 };

      // Serialize with every ledger/audit writer (same order as the allocation port) BEFORE pricing, so a fill is
      // never priced and then held behind a lock wait.
      await query('LOCK TABLE ledger_entries IN SHARE ROW EXCLUSIVE MODE');
      await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
      const dbNow = await postgresClock(query);
      if (!Number.isSafeInteger(request.at) || Math.abs(dbNow - request.at) > QUALITY_LIMITS.maxExecQuoteAgeMs) throw new Error('EXIT_CLOCK_UNVERIFIED');
      // Exits read only the stop-fill buffer from the accepted policy. Like the SQLite OMS, an older stored policy
      // shape must not block protective exits; only a missing or invalid buffer is refused.
      const policyRow = (await query('SELECT version::text AS version, policy FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0];
      let stopFillBufferPct = DEFAULT_POLICY.stopFillBufferPct, policyVersion: number | undefined;
      if (policyRow) {
        let stored: unknown;
        try { stored = P(String(policyRow.policy)); } catch { stored = undefined; }
        const buffer = (stored as { stopFillBufferPct?: unknown } | undefined)?.stopFillBufferPct;
        if (typeof buffer !== 'number' || !Number.isFinite(buffer) || buffer < 0) throw new Error('EXIT_POLICY_UNVERIFIED');
        stopFillBufferPct = buffer; policyVersion = postgresInteger(policyRow.version);
      }
      const fill = request.priceExit(qty, stopFillBufferPct, dbNow, consumedQty);
      // Never invent a fill from a ticker fallback: keep the position open (invariant #4).
      if (!fill || fill.basis !== 'BOOK') return null;
      const seq = postgresInteger((await query(`SELECT COUNT(*)::text AS n FROM orders WHERE position_id=$1 AND purpose LIKE 'EXIT_%'`,
        [position.id]))[0]?.n) + 1;
      const plan = planExitSettlement({ position, qty, remaining, fill, feeRate: request.feeRate, reason: request.reason, seq, at: request.at });

      const orderId = uid('ord'), fillId = uid('fil');
      await query(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,limit_price,stop_price,status,purpose,
        position_id,decision_id,reject_reason,created_at,updated_at,filled_qty,avg_price,fees)
        VALUES($1,$2,$3,$4,$5,'SELL','MARKET',$6,NULL,NULL,'FILLED',$7,$8,NULL,NULL,$9,$9,$6,$10,$11)`,
      [orderId, plan.clientOrderId, PAPER_ACCOUNT, VENUE, plan.instrument, plan.qty, plan.purpose, plan.positionId, plan.at, plan.price, plan.fee]);
      await query(`INSERT INTO fills(id,order_id,qty,price,fee,liquidity,ts) VALUES($1,$2,$3,$4,$5,'TAKER',$6)`,
        [fillId, orderId, plan.qty, plan.price, plan.fee, plan.at]);
      for (const [kind, amount, note] of [['SELL', plan.sellAmount, plan.sellNote], ['FEE', plan.feeAmount, plan.feeNote]] as const)
        await query(`INSERT INTO ledger_entries(id,account,ts,kind,amount,amount_units,ref,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [uid('led'), PAPER_ACCOUNT, plan.at, kind, amount, toUnits(amount), orderId, note]);
      await query(`UPDATE positions SET qty=$1, realized_pnl=realized_pnl+$2, fees=fees+$3, status=$4, closed_at=$5, exit_price=$6,
        exit_reason=$7 WHERE id=$8`, [plan.remaining, plan.pnl, plan.fee, plan.closed ? 'CLOSED' : 'OPEN',
        plan.closed ? plan.at : null, plan.closed ? plan.price : null, plan.closed ? plan.reason : null, plan.positionId]);
      const stopScope = [plan.positionId, PAPER_ACCOUNT, `stop-${plan.positionId}`, plan.instrument, VENUE, PAPER_STOP_TYPE];
      if (plan.closed) await query(`UPDATE orders SET status='CANCELLED', updated_at=$7 WHERE ${ACTIVE_STOP_SCOPE}`, [...stopScope, plan.at]);
      else await query(`UPDATE orders SET qty=$7, updated_at=$8 WHERE ${ACTIVE_STOP_SCOPE}`, [...stopScope, plan.remaining, plan.at]);

      const decisionId = row.decision_id == null ? null : String(row.decision_id);
      let report: DecisionReport | undefined;
      if (decisionId) {
        const json = (await query('SELECT report FROM decisions WHERE id=$1', [decisionId]))[0]?.report;
        try { report = P<DecisionReport | undefined>(json == null ? undefined : String(json), undefined); } catch { /* unreadable legacy report */ }
      }
      const stored = decisionId ? (await query(`SELECT snapshot_id FROM ditas_events WHERE dedupe_key=$1 AND kind='DECISION'`,
        [`decision:${decisionId}`]))[0]?.snapshot_id : null;
      const event = buildPaperFillEvent({ fillId, orderId, positionId: plan.positionId, instrumentId: plan.instrument, decisionId,
        side: 'SELL', qty: plan.qty, price: plan.price, fee: plan.fee, impactBps: plan.impactBps, at: plan.at, closed: plan.closed,
        strategy: row.strategy as string, netPnlAfterFill: plan.netPnlAfterFill, policyVersion },
      { report, snapshotId: paperFillSnapshotId(stored == null ? null : String(stored)), session: null });
      const previous = (await query('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1'))[0];
      if (previous && (typeof previous.hash !== 'string' || !/^[a-f0-9]{64}$/.test(previous.hash))) throw new Error('EXIT_AUDIT_UNVERIFIED');
      const audit = auditRecord(previous ? String(previous.hash) : null, await postgresClock(query), 'oms', PAPER_FILL_TOPIC, event);
      await query('INSERT INTO audit_log(ts,actor,action,detail,prev_hash,hash) VALUES($1,$2,$3,$4,$5,$6)',
        [audit.ts, audit.actor, audit.action, audit.detail, audit.prev_hash, audit.hash]);
      // Same as the SQLite path's closing assertWriteFence: a lease lost mid-unit rolls everything back.
      await lockPostgresFence(query, request.fence);
      return { price: plan.price, pnl: plan.pnl, closed: plan.closed, qty: plan.qty, orderId, fillId };
    });
  }
}
