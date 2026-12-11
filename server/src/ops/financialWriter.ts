/**
 * F2 / PHOENIX PH07: the single switch point that names the authoritative financial writer. Exactly one store may
 * write orders, fills, positions and ledger entries at a time. SQLite (exec/oms.ts) is that writer. The PostgreSQL
 * ports (exec/postgres*.ts) stay isolated rehearsals and no runtime path imports them (pinned by the F6.01 writer
 * inventory test).
 *
 * Selecting PostgreSQL is refused, not silently ignored: it needs paired replay evidence on the canonical scenarios,
 * an approved hosted database with verified backup, restore and reconciliation, the runtime wiring itself, and an
 * explicit owner decision. None of that is implied by setting this variable. LIVE remains locked either way.
 */
export const FINANCIAL_WRITERS = ['sqlite'] as const;
export type FinancialWriter = (typeof FINANCIAL_WRITERS)[number];

export function resolveFinancialWriter(raw: string | undefined): FinancialWriter {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'sqlite') return 'sqlite';
  if (value === 'postgres' || value === 'postgresql')
    throw new Error('MIA_FINANCIAL_WRITER=postgres is not authorized: the PostgreSQL financial writer is a rehearsal until the single-writer switch has paired replay evidence, a qualified hosted database and explicit owner approval.');
  throw new Error('MIA_FINANCIAL_WRITER must be "sqlite" (the only authorized financial writer).');
}
