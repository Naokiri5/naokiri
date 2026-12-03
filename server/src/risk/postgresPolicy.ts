import { J } from '../db/db.js';
import { appendPostgresAudit, lockFinancialTables } from '../exec/postgresUnit.js';
import { postgresClock, postgresInteger, PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { RiskPolicy, type PolicyVersion } from './policy.js';

/** The newest accepted policy version, validated. A stored policy that fails validation is reported, never repaired. */
export async function postgresCurrentPolicy(query: PgQuery): Promise<PolicyVersion | null> {
  const row = (await query(`SELECT version::text AS version, policy, created_at::text AS created_at, accepted_by
    FROM risk_policy_versions ORDER BY version DESC LIMIT 1`))[0];
  if (!row) return null;
  return { version: postgresInteger(row.version), policy: JSON.parse(String(row.policy)) as RiskPolicy,
    created_at: postgresInteger(row.created_at), accepted_by: String(row.accepted_by) };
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

  async accept(actor: string, input: unknown): Promise<PolicyVersion> {
    if (actor !== 'owner') throw new Error('only the authenticated owner may change risk limits');
    const policy = RiskPolicy.parse(input);
    return this.session.transaction(async query => {
      await lockFinancialTables(query);
      const current = await postgresCurrentPolicy(query);
      const version = (current?.version ?? 0) + 1;
      await query('INSERT INTO risk_policy_versions(version, policy, created_at, accepted_by) VALUES($1,$2,$3,$4)',
        [version, J(policy), await postgresClock(query), actor]);
      await appendPostgresAudit(query, actor, 'risk.policy.accept', { version, policy, previous: current?.version ?? null }, 'POLICY_AUDIT_UNVERIFIED');
      return (await postgresCurrentPolicy(query))!;
    });
  }
}
