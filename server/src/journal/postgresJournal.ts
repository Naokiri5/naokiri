/**
 * PostgreSQL rehearsal of the journal append (BrainOS G2). Same row shape as journal.ts; it runs inside the caller's
 * unit, so a journal row commits or rolls back with the financial rows it describes. Not wired into the runtime.
 */
import { uid } from '../core/util.js';
import { J } from '../db/db.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import type { JournalKind } from './journal.js';

export async function appendPostgresJournal(query: PgQuery, kind: JournalKind, summary: string, ts: number, ref?: string, detail?: unknown) {
  await query('INSERT INTO journal(id,ts,kind,ref,summary,detail) VALUES($1,$2,$3,$4,$5,$6)',
    [uid('jr'), ts, kind, ref ?? null, summary.slice(0, 500), detail === undefined ? null : J(detail)]);
}
