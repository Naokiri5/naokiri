import type { PgQuery } from './postgresMigration.js';

interface SessionGuard { busy: boolean; uncertain: boolean }

/**
 * Longest a statement in a rehearsal transaction may wait for a lock (BrainOS G2). Every unit takes its locks in one
 * shared order and holds them briefly, so a longer wait means a stuck or crashed holder: the waiting unit fails and
 * rolls back (an entry is refused, an exit is retried by the next protection tick) instead of hanging behind it.
 */
export const POSTGRES_LOCK_TIMEOUT_MS = 5_000;
const guards = new WeakMap<PgQuery, SessionGuard>();

/**
 * One dedicated session per connection; pass this same object to every rehearsal adapter.
 * A lost transaction acknowledgement permanently poisons it. Close the connection and
 * reconcile its state via a new session; never blindly retry a financial operation.
 */
export class PostgresRehearsalSession {
  private readonly guard: SessionGuard;
  constructor(private readonly query: PgQuery, private readonly schema: string) {
    if (!/^mia_rehearsal_[a-z][a-z0-9_]{0,35}$/.test(schema))
      throw new Error('Only an isolated migration rehearsal is permitted');
    // Aliased adapters given the same query function must share the same connection guard.
    this.guard = guards.get(query) ?? { busy: false, uncertain: false };
    guards.set(query, this.guard);
  }
  async transaction<T>(action: (query: PgQuery) => Promise<T>): Promise<T> {
    return this.scopedTransaction(action, false);
  }
  /** Multi-query reconciliation must see one consistent snapshot, not successive READ COMMITTED statements. */
  async readSnapshot<T>(action: (query: PgQuery) => Promise<T>): Promise<T> {
    return this.scopedTransaction(action, true);
  }
  private async scopedTransaction<T>(action: (query: PgQuery) => Promise<T>, readOnly: boolean): Promise<T> {
    if (this.guard.uncertain) throw new Error('PostgreSQL session outcome unconfirmed; discard this connection');
    if (this.guard.busy) throw new Error('Concurrent operations require separate dedicated PostgreSQL connections');
    this.guard.busy = true;
    let phase: 'begin' | 'work' | 'commit' = 'begin';
    try {
      await this.query('BEGIN');
      phase = 'work';
      await this.query(readOnly ? 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY' : 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await this.query(`SET LOCAL search_path TO pg_catalog, "${this.schema}", pg_temp`);
      await this.query(`SET LOCAL lock_timeout = ${POSTGRES_LOCK_TIMEOUT_MS}`);
      const outcome = await action(this.query);
      phase = 'commit';
      await this.query('COMMIT');
      return outcome;
    } catch (error) {
      if (phase !== 'work') {
        this.guard.uncertain = true;
        throw new Error('PostgreSQL transaction outcome unconfirmed; discard this connection and reconcile');
      }
      try { await this.query('ROLLBACK'); } catch {
        this.guard.uncertain = true;
        throw new Error('PostgreSQL rollback outcome unconfirmed; discard this connection and reconcile');
      }
      throw error;
    } finally { this.guard.busy = false; }
  }
}

export function postgresInteger(value: unknown): number {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('Invalid or out-of-range PostgreSQL integer');
  return Number(value);
}

export async function postgresClock(query: PgQuery): Promise<number> {
  const clock = postgresInteger((await query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text AS now'))[0]?.now);
  if (clock < 0) throw new Error('Invalid PostgreSQL clock');
  return clock;
}
