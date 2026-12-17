/**
 * PostgreSQL rehearsal reader for the entry-history throttle facts (PHOENIX PH03). All six reads run in one
 * read-only snapshot so the verdict sees one consistent history. SQLite stays the authoritative writer.
 */
import type { PgQuery } from '../ops/postgresMigration.js';
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { entryHistoryFacts, entryHistoryParams, entryHistoryQueries, type EntryHistoryArgs, type EntryHistoryFacts } from './entryThrottleContract.js';

const Q = entryHistoryQueries('postgres');

export async function readEntryHistoryPostgres(session: PostgresRehearsalSession, args: EntryHistoryArgs): Promise<EntryHistoryFacts> {
  return session.readSnapshot(query => postgresEntryHistory(query, args));
}

/** The same reads on the caller's query, for a gate evaluation inside one snapshot or locked unit. */
export async function postgresEntryHistory(query: PgQuery, args: EntryHistoryArgs): Promise<EntryHistoryFacts> {
  const p = entryHistoryParams(args);
  const first = async (sql: string, params: unknown[]) => (await query(sql, params))[0];
  const count = await first(Q.entriesInWindow, p.entriesInWindow);
  if (!count) throw new Error('ENTRY_HISTORY_COUNT_INVALID');
  return entryHistoryFacts({
    lastClosed: await first(Q.lastClosed, p.lastClosed) as { closed_at: unknown } | undefined,
    lastAssetExit: await first(Q.lastAssetExit, p.lastAssetExit) as { closed_at: unknown; exit_reason: unknown } | undefined,
    entriesInWindow: count as { n: unknown },
    futureEntry: await first(Q.futureEntry, p.futureEntry),
    pendingEntry: await first(Q.pendingEntry, p.pendingEntry),
    idempotencyReused: await first(Q.idempotencyReused, p.idempotencyReused),
  });
}
