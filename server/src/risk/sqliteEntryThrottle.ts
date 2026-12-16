/** Incumbent SQLite reader for the entry-history throttle facts (PHOENIX PH03). */
import { get } from '../db/db.js';
import { entryHistoryFacts, entryHistoryParams, entryHistoryQueries, type EntryHistoryArgs, type EntryHistoryFacts } from './entryThrottleContract.js';

const Q = entryHistoryQueries('sqlite');

export function readEntryHistorySqlite(args: EntryHistoryArgs): EntryHistoryFacts {
  const p = entryHistoryParams(args);
  return entryHistoryFacts({
    lastClosed: get<{ closed_at: unknown }>(Q.lastClosed, ...p.lastClosed),
    lastAssetExit: get<{ closed_at: unknown; exit_reason: unknown }>(Q.lastAssetExit, ...p.lastAssetExit),
    entriesInWindow: get<{ n: unknown }>(Q.entriesInWindow, ...p.entriesInWindow)!,
    futureEntry: get(Q.futureEntry, ...p.futureEntry),
    pendingEntry: get(Q.pendingEntry, ...p.pendingEntry),
    idempotencyReused: get(Q.idempotencyReused, ...p.idempotencyReused),
  });
}
