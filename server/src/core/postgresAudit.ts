import { auditRecord } from './auditRecord.js';
import { postgresClock } from '../ops/postgresRehearsalSession.js';
import type { PgQuery } from '../ops/postgresMigration.js';

/** Append one canonical hash-chained audit row under the caller's audit_log lock. */
export async function appendPostgresAudit(query: PgQuery, actor: string, action: string, detail: unknown, unverified: string) {
  const previous = (await query('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1'))[0];
  if (previous && (typeof previous.hash !== 'string' || !/^[a-f0-9]{64}$/.test(previous.hash))) throw new Error(unverified);
  const audit = auditRecord(previous ? String(previous.hash) : null, await postgresClock(query), actor, action, detail);
  await query('INSERT INTO audit_log(ts,actor,action,detail,prev_hash,hash) VALUES($1,$2,$3,$4,$5,$6)',
    [audit.ts, audit.actor, audit.action, audit.detail, audit.prev_hash, audit.hash]);
}
