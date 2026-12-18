/**
 * PostgreSQL rehearsal port of the owner's manual close (oms.ts closePosition and closeAllPositions), BrainOS G2.
 * Not wired to the runtime, routes or workers: SQLite stays the only authoritative writer.
 *
 * Same steps and outcomes as SQLite:
 * - only the owner may close; closing everything needs the confirmation phrase;
 * - the owner's request is audited in its own transaction first, so it is recorded whatever the exit does;
 * - each exit is the protected PostgreSQL exit (MANUAL_CLOSE), so an exit with no fresh executable book sells
 *   nothing and opens the protection incident in the same transaction (invariant #4: never a ticker fill);
 * - a single close journals the owner's intervention inside the exit's transaction;
 * - an exit that fails records the incident through the fenced latch, then the error is raised again;
 * - closing everything continues past a failing position and never re-uses uncertain liquidity for its instrument.
 * Notices (the autopsy of a closed position) are returned for delivery after COMMIT, never sent inside a transaction.
 */
import { P } from '../db/db.js';
import type { LeaseFence } from '../ops/leaseContract.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { appendPostgresAudit } from '../core/postgresAudit.js';
import { appendPostgresJournal } from '../journal/postgresJournal.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';
import { DEFAULT_POLICY } from '../risk/policy.js';
import { PostgresProtectionIncidents } from './postgresIncidents.js';
import { NO_EXECUTABLE_EXIT_REASON, PostgresProtectedExit } from './postgresProtectedExit.js';
import type { PostgresExitRequest, PostgresExitResult } from './postgresSettlement.js';
import { lockFinancialTables } from './postgresUnit.js';

/** The market inputs an exit needs, read by the caller (the same book and lot rules the SQLite OMS uses). */
export interface ManualCloseMarket {
  lot(instrument: string): PostgresExitRequest['lot'];
  priceExit(instrument: string): PostgresExitRequest['priceExit'];
}
export interface ManualCloseContext { fence: LeaseFence; at: number; market: ManualCloseMarket }
export type ManualCloseResult = { ok: true; exit: NonNullable<PostgresExitResult> } | { ok: false; reason: string };
export interface CloseAllResult {
  state: 'CONFIRMED' | 'PARTIALLY_COMPLETED' | 'FAILED';
  results: { positionId: string; result: NonNullable<PostgresExitResult> | null; error?: string }[];
}

/** Same wording as the SQLite OMS errors. */
export const OWNER_ONLY = 'only the owner may close positions';
export const CLOSE_ALL_PHRASE = 'confirmation phrase required: CLOSE ALL';
export const NOT_CLOSABLE = 'position not open or no fresh executable price';
const LEASE_LOST = 'Engine lease lost';

interface OpenPosition { id: string; instrument: string; qty: number }

export class PostgresManualClose {
  constructor(private readonly session: PostgresRehearsalSession) {}

  async closePosition(actor: string, positionId: string, ctx: ManualCloseContext): Promise<ManualCloseResult> {
    if (actor !== 'owner') return { ok: false, reason: OWNER_ONLY };
    await this.auditRequest(actor, 'position.close', { positionId });
    const position = (await this.openPositions(positionId))[0];
    if (!position) return { ok: false, reason: NOT_CLOSABLE };
    const exit = await this.exitOne(position, Infinity, 0, ctx, async query =>
      appendPostgresJournal(query, 'INTERVENTION', `Owner closed position ${positionId}`, ctx.at, positionId));
    return exit ? { ok: true, exit } : { ok: false, reason: NOT_CLOSABLE };
  }

  async closeAll(actor: string, confirm: string, ctx: ManualCloseContext): Promise<CloseAllResult | { ok: false; reason: string }> {
    if (actor !== 'owner') return { ok: false, reason: OWNER_ONLY };
    if (confirm !== 'CLOSE ALL') return { ok: false, reason: CLOSE_ALL_PHRASE };
    await this.auditRequest(actor, 'positions.closeAll');
    const consumed = new Map<string, number>();
    const results: CloseAllResult['results'] = [];
    for (const position of await this.openPositions()) {
      try {
        const used = consumed.get(position.instrument) ?? 0;
        // After an uncertain failure on this instrument no liquidity is assumed left. SQLite's exit then finds no fill
        // and flags the position with the no-book incident; the same here, without attempting an exit.
        if (used === Infinity) {
          await new PostgresProtectionIncidents(this.session).report(ctx.fence, position, NO_EXECUTABLE_EXIT_REASON);
          results.push({ positionId: position.id, result: null });
          continue;
        }
        const result = await this.exitOne(position, position.qty, used, ctx);
        if (result) consumed.set(position.instrument, used + result.qty);
        results.push({ positionId: position.id, result });
      } catch (error) {
        if (error instanceof Error && error.message === LEASE_LOST) throw error;
        // As SQLite: an outcome is uncertain after a failure, so this instrument's liquidity is not used again.
        consumed.set(position.instrument, Infinity);
        results.push({ positionId: position.id, result: null, error: String((error as Error)?.message ?? error).slice(0, 160) });
      }
    }
    const state = results.every(r => r.result?.closed) ? 'CONFIRMED' : results.some(r => r.result) ? 'PARTIALLY_COMPLETED' : 'FAILED';
    return { state: results.length ? state : 'CONFIRMED', results };
  }

  /** The owner's request is audited before, and independently of, the exit (SQLite audit() commits on its own). */
  private async auditRequest(actor: string, action: string, detail?: unknown) {
    await this.session.transaction(async query => {
      await lockFinancialTables(query);
      await appendPostgresAudit(query, actor, action, detail, 'MANUAL_CLOSE_AUDIT_UNVERIFIED');
    });
  }

  private async openPositions(positionId?: string): Promise<OpenPosition[]> {
    return this.session.readSnapshot(async query => (await query(`SELECT id, instrument, qty FROM positions
      WHERE account=$1 AND status='OPEN' ${positionId ? 'AND id=$2' : ''} ORDER BY opened_at, id`,
    positionId ? [PAPER_ACCOUNT, positionId] : [PAPER_ACCOUNT])).map(row => ({
      id: String(row.id), instrument: String(row.instrument), qty: Number(row.qty) })));
  }

  /** One protected MANUAL_CLOSE exit. Null when nothing settled (no executable book, or the position changed). */
  private async exitOne(position: OpenPosition, wantQty: number, consumedQty: number, ctx: ManualCloseContext,
    afterSettled?: (query: PgQuery) => Promise<void>): Promise<NonNullable<PostgresExitResult> | null> {
    try {
      // Read inside the try, so an unreadable fee rate or market input still raises the position's incident.
      const request: PostgresExitRequest = {
        positionId: position.id, wantQty, reason: 'MANUAL_CLOSE', feeRate: await this.feeRate(), fence: ctx.fence,
        expectedQty: position.qty, lot: ctx.market.lot(position.instrument), priceExit: ctx.market.priceExit(position.instrument),
        consumedQty, at: ctx.at,
      };
      return (await new PostgresProtectedExit(this.session).settle(request, afterSettled && (query => afterSettled(query)))).exit;
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      // The exit rolled back whole, so the position is still open: raise its incident through the fenced latch first,
      // as oms.ts executeExit does. A failure to record it must not hide the exit's own error.
      if (message !== LEASE_LOST && (await this.openPositions(position.id)).length) {
        await new PostgresProtectionIncidents(this.session)
          .report(ctx.fence, position, `exit failed: ${message.slice(0, 160)}`).catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * The accepted policy's fee rate, or the default when there is none (oms.ts feeRate). Every stored policy passed
   * RiskPolicy validation, so a missing or invalid rate means a damaged row: refused rather than booked with a NaN fee.
   */
  private async feeRate(): Promise<number> {
    return this.session.readSnapshot(postgresExitFeeRate);
  }
}

/** The accepted policy's exit fee rate (DEFAULT when none is stored); a damaged rate is EXIT_POLICY_UNVERIFIED. */
export async function postgresExitFeeRate(query: PgQuery): Promise<number> {
  const row = (await query('SELECT version::text AS version, policy FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0];
  if (!row) return DEFAULT_POLICY.feeRate;
  let stored: { feeRate?: unknown } | undefined;
  try { stored = P(String(row.policy)); } catch { stored = undefined; }
  const rate = stored?.feeRate;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) throw new Error('EXIT_POLICY_UNVERIFIED');
  return rate;
}
