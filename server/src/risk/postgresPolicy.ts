import { J } from '../db/db.js';
import { appendPostgresAudit, lockFinancialTables } from '../exec/postgresUnit.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { RiskPolicy, type PolicyVersion } from './policy.js';

/** Version number of the newest stored policy (0 when none), whether or not its body is valid. */
async function newestVersion(query: PgQuery): Promise<number> {
  const row = (await query('SELECT version::text AS version FROM risk_policy_versions ORDER BY version DESC LIMIT 1'))[0];
  return row ? postgresInteger(row.version) : 0;
}

/**
 * The newest accepted policy version, schema-validated. A stored policy that fails validation throws POLICY_INVALID
 * (fail closed): it is reported, never repaired or returned as a typed policy.
 */
export async function postgresCurrentPolicy(query: PgQuery): Promise<PolicyVersion | null> {
  const row = (await query(`SELECT version::text AS version, policy, created_at::text AS created_at, accepted_by
    FROM risk_policy_versions ORDER BY version DESC LIMIT 1`))[0];
  if (!row) return null;
  let stored: unknown;
  try { stored = JSON.parse(String(row.policy)); } catch { stored = undefined; }
  const parsed = RiskPolicy.safeParse(stored);
  if (!parsed.success) throw new Error('POLICY_INVALID: stored risk policy fails validation');
  return { version: postgresInteger(row.version), policy: parsed.data, created_at: postgresInteger(row.created_at), accepted_by: String(row.accepted_by) };
}

/**
 * Isolated PostgreSQL rehearsal port of the SQLite policy acceptance (risk/policy.ts acceptPolicy), PH05 / F6.02.
 * Not wired to the runtime: SQLite stays the only authoritative writer. Owner only, schema-validated, append-only
 * versions (never an update of an existing version) and the audit row in the same transaction. It takes the
 * settlement lock order (ledger, then audit), so a policy change and an entry or exit settlement serialize: a
 * settlement sees either the old version or the new one, and the version checks it already performs refuse a
 * mismatch. A running session keeps refusing entries after a change (SESSION_RISK_POLICY_CHANGED).
 */
export class PostgresRiskPolicy {
  constructor(private readonly session: PostgresRehearsalSession) {}

  /**
   * `expectedVersion`, when given, is the version the owner reviewed: a newer accepted version answers
   * POLICY_VERSION_CONFLICT instead of silently stacking a second change on top of it. A corrupt stored policy never
   * blocks acceptance, so the owner can always replace it with a valid one.
   */
  async accept(actor: string, input: unknown, expectedVersion?: number): Promise<PolicyVersion> {
    if (actor !== 'owner') throw new Error('only the authenticated owner may change risk limits');
    const policy = RiskPolicy.parse(input);
    return this.session.transaction(async query => {
      await lockFinancialTables(query);
      const previous = await newestVersion(query);
      if (expectedVersion !== undefined && expectedVersion !== previous)
        throw new Error(`POLICY_VERSION_CONFLICT: expected v${expectedVersion}, current v${previous}`);
      const version = previous + 1;
      await query('INSERT INTO risk_policy_versions(version, policy, created_at, accepted_by) VALUES($1,$2,$3,$4)',
        [version, J(policy), await postgresClock(query), actor]);
      await appendPostgresAudit(query, actor, 'risk.policy.accept', { version, policy, previous: previous || null }, 'POLICY_AUDIT_UNVERIFIED');
      return (await postgresCurrentPolicy(query))!;
    });
  }
}
