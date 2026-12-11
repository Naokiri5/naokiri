// PHOENIX PH05 (F1): the PostgreSQL rehearsal must accept risk policies exactly as the SQLite store does (owner only,
// schema-validated, append-only versions, audited in the same unit) and serialize with settlements.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb } from './helpers.js';
import { all, closeDb } from '../src/db/db.js';
import { verifyAuditChain } from '../src/core/audit.js';
import { setupOwner } from '../src/api/auth.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { acceptPolicy, currentPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { PostgresRiskPolicy, postgresCurrentPolicy } from '../src/risk/postgresPolicy.js';

const key = Buffer.alloc(32, 71);
const evidence = Buffer.alloc(32, 73);
const schema = 'mia_rehearsal_policy';

describe('risk policy persistence: SQLite and PostgreSQL rehearsal agree', () => {
  let root: string, pg: PGlite, query: PgQuery;
  beforeEach(() => {
    freshDb();
    setupOwner('risk policy fixture passphrase');
    acceptPolicy('owner', DEFAULT_POLICY);
    root = mkdtempSync(join(tmpdir(), 'mia-policy-'));
  });
  afterEach(async () => { await pg?.close(); closeDb(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    query = async (sql, params = []) => (await pg.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const store = () => new PostgresRiskPolicy(new PostgresRehearsalSession(query, schema));
  const pgAudit = async () => (await query('SELECT id::text AS id, ts::text AS ts, actor, action, detail, prev_hash, hash FROM audit_log ORDER BY id'))
    .map(r => ({ ...r, id: Number(r.id), ts: Number(r.ts) }) as Record<string, any>);

  it('appends the same next version, policy and audit detail as SQLite', async () => {
    await importSnapshot();
    expect(await postgresCurrentPolicy(query)).toMatchObject({ version: currentPolicy()!.version, policy: currentPolicy()!.policy });
    const next = { ...DEFAULT_POLICY, riskPerTradePct: 0.4, maxConcurrentPositions: 3 };
    const sqlite = acceptPolicy('owner', next);
    const postgres = await store().accept('owner', next);
    expect({ version: postgres.version, policy: postgres.policy, accepted_by: postgres.accepted_by })
      .toEqual({ version: sqlite.version, policy: sqlite.policy, accepted_by: sqlite.accepted_by });
    const lastSqlite = all<{ actor: string; action: string; detail: string }>("SELECT actor, action, detail FROM audit_log WHERE action='risk.policy.accept' ORDER BY id DESC LIMIT 1")[0];
    const lastPg = (await pgAudit()).filter(r => r.action === 'risk.policy.accept').at(-1)!;
    expect({ actor: lastPg.actor, action: lastPg.action, detail: JSON.parse(String(lastPg.detail)) })
      .toEqual({ actor: lastSqlite.actor, action: lastSqlite.action, detail: JSON.parse(lastSqlite.detail) });
    // Earlier versions are kept, never rewritten.
    expect((await query('SELECT version::int AS v FROM risk_policy_versions ORDER BY version')).map(r => r.v)).toEqual([1, 2]);
    expect(verifyAuditChain(await pgAudit() as any)).toMatchObject({ ok: true });
  });

  it('refuses a non-owner actor and an invalid policy without writing', async () => {
    await importSnapshot();
    const before = (await query('SELECT count(*)::int AS n FROM risk_policy_versions'))[0].n;
    const audits = (await pgAudit()).length;
    await expect(store().accept('bot', DEFAULT_POLICY)).rejects.toThrow(/only the authenticated owner/);
    await expect(store().accept('owner', { ...DEFAULT_POLICY, riskPerTradePct: -1 })).rejects.toThrow();
    await expect(store().accept('owner', { ...DEFAULT_POLICY, maxOpenRiskPct: 0.1 })).rejects.toThrow();
    expect((await query('SELECT count(*)::int AS n FROM risk_policy_versions'))[0].n).toBe(before);
    expect(await pgAudit()).toHaveLength(audits);
  });

  it('fails closed on a corrupt stored policy, still lets the owner replace it, and rolls back with a corrupt audit head', async () => {
    await importSnapshot();
    const v = (await postgresCurrentPolicy(query))!.version;
    await query('UPDATE risk_policy_versions SET policy=$1 WHERE version=$2', [JSON.stringify({ legacyField: true }), v]);
    await expect(postgresCurrentPolicy(query)).rejects.toThrow(/^POLICY_INVALID/);
    // A double submit against a stale reviewed version is refused, not stacked.
    await expect(store().accept('owner', DEFAULT_POLICY, v - 1)).rejects.toThrow(/^POLICY_VERSION_CONFLICT/);
    expect(await store().accept('owner', DEFAULT_POLICY, v)).toMatchObject({ version: v + 1, policy: DEFAULT_POLICY });
    // The audit append runs after the version insert: a corrupt chain head rolls the whole acceptance back.
    const head = Number((await query('SELECT max(id)::text AS id FROM audit_log'))[0].id);
    await query('UPDATE audit_log SET hash=$1 WHERE id=$2', ['not-a-hash', head]);
    await expect(store().accept('owner', { ...DEFAULT_POLICY, riskPerTradePct: 0.3 })).rejects.toThrow('POLICY_AUDIT_UNVERIFIED');
    expect((await postgresCurrentPolicy(query))!.version).toBe(v + 1);
  });
});
