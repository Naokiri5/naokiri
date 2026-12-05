import { sha256 } from './util.js';

/** Preserve the original hash format across SQLite and explicit PostgreSQL repositories. */
export function auditRecord(previousHash: string | null, ts: number, actor: string, action: string, detail?: unknown) {
  const d = detail === undefined ? null : JSON.stringify(detail);
  const hash = sha256(`${previousHash ?? 'GENESIS'}|${ts}|${actor}|${action}|${d ?? ''}`);
  return { ts, actor, action, detail: d, prev_hash: previousHash, hash };
}
