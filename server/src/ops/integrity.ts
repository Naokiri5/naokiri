import { all, get, readSnapshot } from '../db/db.js';
import { SCHEMA_VERSION } from '../db/migrations.js';
import { verifyAuditChain } from '../core/audit.js';
import { fillEvidenceMismatches, reconcile } from '../portfolio/calendar.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { protectPositions } from '../exec/oms.js';
import { verifyMemory } from '../ditas/memory.js';
import type { VerifyResult } from './backup.js';

export type IntegrityCheck = VerifyResult['checks'][number] & { entriesOnly?: true };
export type TakeoverIntegrity = { ok: boolean; checks: IntegrityCheck[] };

/** The fill-evidence verdict: a historical settled-price disagreement pauses entries only. Shared by both stores. */
export function fillEvidenceCheck(discrepancies: number, protectionScopeDiscrepancies: () => number): [boolean, string, true?] {
  if (discrepancies === 0) return [true, 'fills, orders and positions reconcile'];
  const historicalOnly = protectionScopeDiscrepancies() === 0;
  return [false, `${discrepancies} fill or position discrepancies${historicalOnly ? ' in settled fill prices' : ''}`, historicalOnly ? true : undefined];
}

/** The protective-stop verdict over positionProtectionFrom's result. Shared by both stores. */
export function protectiveStopsCheck(positions: { positionId: string; issue?: string | null }[]): [boolean, string] {
  const bad = positions.filter((p) => p.issue === 'no active protective stop' || p.issue === 'stop/qty mismatch');
  return [bad.length === 0, bad.length ? `${bad.length} open position(s) without a matching active stop: ${bad.slice(0, 5).map((p) => p.positionId).join(', ')}` : 'every open position has a matching active stop'];
}

/**
 * Live-database checks run before this process takes over the engine (holdEngine in bot/bot.ts). Same check shape as
 * verifyBackup, but on the open database and built from the existing verifiers. A historical fill-price disagreement
 * on independently settled exposure pauses entry without interrupting otherwise verified position protection.
 * Protective stops are checked as records. Executable prices and books belong to the position monitor.
 */
export function takeoverIntegrity(): TakeoverIntegrity {
  return readSnapshot(() => {
    const checks: IntegrityCheck[] = [];
    const add = (name: string, fn: () => [boolean, string, true?]) => {
      try {
        const [ok, detail, entriesOnly] = fn();
        checks.push({ name, ok, detail, ...(entriesOnly ? { entriesOnly } : {}) });
      } catch (error) {
        checks.push({ name, ok: false, detail: `check failed: ${String(error instanceof Error ? error.message : error).slice(0, 200)}` });
      }
    };
    add('quick_check', () => {
      const r = all<{ quick_check: string }>('PRAGMA quick_check').map((x) => x.quick_check);
      return [r.length === 1 && r[0] === 'ok', r.slice(0, 3).join('; ')];
    });
    add('schema', () => {
      const v = get<{ v: number | null }>('SELECT MAX(version) v FROM schema_migrations')?.v ?? 0;
      return [v === SCHEMA_VERSION, `v${v} (code v${SCHEMA_VERSION})`];
    });
    add('audit chain', () => { const a = verifyAuditChain(); return [a.ok, a.ok ? `${a.entries} entries` : `broken at entry ${a.brokenAt}`]; });
    add('decision memory chain', () => { const d = verifyMemory(); return [d.ok, d.ok ? `${d.entries} events` : `broken at ${d.brokenAt}`]; });
    add('ledger reconcile', () => { const r = reconcile(); return [r.ok, r.detail]; });
    add('paper fill evidence', () => fillEvidenceCheck(fillEvidenceMismatches(), () => fillEvidenceMismatches(PAPER_ACCOUNT, 'protection')));
    add('protective stops', () => protectiveStopsCheck(protectPositions().positions));
    return { ok: checks.every((c) => c.ok), checks };
  });
}
