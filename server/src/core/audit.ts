import { all, get, run, tx } from '../db/db.js';
import { sha256, now } from './util.js';

/** Preserve the original hash format across SQLite and explicit PostgreSQL repositories. */
export function auditRecord(previousHash: string | null, ts: number, actor: string, action: string, detail?: unknown) {
  const d = detail === undefined ? null : JSON.stringify(detail);
  const hash = sha256(`${previousHash ?? 'GENESIS'}|${ts}|${actor}|${action}|${d ?? ''}`);
  return { ts, actor, action, detail: d, prev_hash: previousHash, hash };
}

/** Append-only, hash-chained audit log (tamper-evident; Part 24.8 / 29.8). */
export function audit(actor: string, action: string, detail?: unknown, ts?: number) {
  tx(() => {
    const prev = get<{ hash: string }>('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
    const row = auditRecord(prev?.hash ?? null, ts ?? now(), actor, action, detail);
    run('INSERT INTO audit_log(ts, actor, action, detail, prev_hash, hash) VALUES (?,?,?,?,?,?)',
      row.ts, row.actor, row.action, row.detail, row.prev_hash, row.hash);
  });
}
/** Verifies both stored predecessor links and recomputed hashes (legacy hash format preserved). `rows` lets a backup check verify a snapshot's rows without touching the live database. */
export function verifyAuditChain(rows: any[] = all<any>('SELECT * FROM audit_log ORDER BY id')) {
  let prev = 'GENESIS';
  for (const r of rows) {
    const h = sha256(`${prev}|${r.ts}|${r.actor}|${r.action}|${r.detail ?? ''}`);
    if (r.prev_hash !== (prev === 'GENESIS' ? null : prev) || h !== r.hash) return { ok: false, brokenAt: r.id, entries: rows.length };
    prev = r.hash;
  }
  return { ok: true, entries: rows.length };
}
export function recentAudit(limit = 100) {
  return all('SELECT id, ts, actor, action, detail FROM audit_log ORDER BY id DESC LIMIT ?', limit);
}
