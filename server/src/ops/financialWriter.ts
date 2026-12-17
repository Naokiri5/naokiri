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

/**
 * G3: the role of the SQLite store. `authoritative` is the only role that may run the trading server: SQLite is then
 * the one financial writer. `rollback-read-only` keeps a SQLite file as the frozen source of record for a cutover's
 * rollback window: it opens read-only at the engine level (every write refused), never migrates or creates files, and
 * names no authoritative writer, so nothing that writes (the server, the engine) may start against it.
 */
export const SQLITE_ROLES = ['authoritative', 'rollback-read-only'] as const;
export type SqliteRole = (typeof SQLITE_ROLES)[number];

export function resolveSqliteRole(raw: string | undefined): SqliteRole {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'authoritative') return 'authoritative';
  if (value === 'rollback-read-only') return 'rollback-read-only';
  throw new Error('MIA_SQLITE_ROLE must be "authoritative" or "rollback-read-only".');
}

/** The single authoritative financial writer for this process, or null when none may write (read-only rollback). */
export function authoritativeWriter(writer: FinancialWriter, role: SqliteRole): FinancialWriter | null {
  return role === 'authoritative' ? writer : null;
}

/** Refuse to start anything that writes when this process names no authoritative writer. */
export function assertAuthoritativeWriter(writer: FinancialWriter, role: SqliteRole): FinancialWriter {
  const authority = authoritativeWriter(writer, role);
  if (!authority) throw new Error('NO_AUTHORITATIVE_WRITER: MIA_SQLITE_ROLE=rollback-read-only keeps SQLite as a frozen source of record; the server and trading engine cannot start against it.');
  return authority;
}
