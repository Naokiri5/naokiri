/**
 * Operator-only MIA owner MFA administration for the Postgres identity schemas.
 *
 *   MIA_MFA_ADMIN_DATABASE_URL=postgresql://<schema owner>@... \
 *     npx tsx server/src/ops/privyMfaOperatorCli.ts issue <schema>
 *     npx tsx server/src/ops/privyMfaOperatorCli.ts reset <schema>
 *
 * `issue` prints a one-time setup code (valid 30 minutes) and stores only its hash. The owner types it into
 * Security Center to set up the FIRST authenticator; the restricted runtime role can only mark it consumed.
 * `reset` removes the enrolled authenticator (lost device) and any unused setup code. Run as the schema owner,
 * never as the runtime role, from a trusted machine. Neither command touches the owner binding or sessions.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { appendPostgresAudit } from '../core/postgresAudit.js';
import { postgresClock } from './postgresRehearsalSession.js';
import { enrollmentCodeHash, MFA_ENROLL_KEY, MFA_KEY } from '../security/postgresPrivyMfa.js';

export const MFA_SCHEMAS = ['mia_rehearsal_wallet_production', 'mia_rehearsal_privy_one_preview', 'mia_rehearsal_wallet_access'] as const;
export const SETUP_CODE_TTL_MS = 30 * 60_000;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const newSetupCode = () => Array.from(randomBytes(16), byte => ALPHABET[byte % 32]).join('').match(/.{4}/g)!.join('-');

type Query = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

/** Stores the hash of a fresh setup code and returns the code. Refuses while an authenticator is enrolled. */
export async function issueSetupCode(query: Query) {
  const current = (await query('SELECT value FROM settings WHERE key=$1 FOR UPDATE', [MFA_KEY]))[0]?.value;
  if (typeof current === 'string' && JSON.parse(current).secret) {
    throw new Error('An authenticator is already enrolled. Replace it from Security Center with a current code, or run reset first.');
  }
  // Expiry uses the database clock, the same clock the runtime checks it against.
  const nowMs = await postgresClock(query);
  const code = newSetupCode();
  await query(`INSERT INTO settings(key,value,updated_at) VALUES($1,$2,$3)
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=EXCLUDED.updated_at`,
  [MFA_ENROLL_KEY, JSON.stringify({ codeHash: enrollmentCodeHash(code), expiresAt: nowMs + SETUP_CODE_TTL_MS }), nowMs]);
  await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
  await appendPostgresAudit(query, 'owner', 'auth.mfa.issue', { via: 'operator-cli', ttlMs: SETUP_CODE_TTL_MS }, 'MFA_AUDIT_UNVERIFIED');
  return code;
}

export async function resetAuthenticator(query: Query) {
  // Use the enrollment lock order when clearing both rows.
  const authenticator = await query('DELETE FROM settings WHERE key=$1 RETURNING key', [MFA_KEY]);
  const setup = await query('DELETE FROM settings WHERE key=$1 RETURNING key', [MFA_ENROLL_KEY]);
  const removed = authenticator.length + setup.length;
  await query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
  await appendPostgresAudit(query, 'owner', 'auth.mfa.reset', { via: 'operator-cli', removed }, 'MFA_AUDIT_UNVERIFIED');
  return removed;
}

async function main([command, schema]: string[]) {
  if (!['issue', 'reset'].includes(command) || !MFA_SCHEMAS.includes(schema as never))
    throw new Error(`usage: privyMfaOperatorCli.ts issue|reset ${MFA_SCHEMAS.join('|')}`);
  const raw = process.env.MIA_MFA_ADMIN_DATABASE_URL;
  if (!raw) throw new Error('Set MIA_MFA_ADMIN_DATABASE_URL to the schema owner connection.');
  const url = new URL(raw);
  url.search = '';
  const client = new pg.Client({ connectionString: url.href, ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, statement_timeout: 30_000, application_name: 'mia-mfa-operator' });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL search_path TO ${pg.escapeIdentifier(schema)}`);
    const query: Query = async (sql, params = []) => (await client.query(sql, params)).rows;
    if (command === 'issue') {
      const code = await issueSetupCode(query);
      await client.query('COMMIT');
      console.log(`MIA authenticator setup code for ${schema} (valid 30 minutes, single use):\n\n  ${code}\n`);
    } else {
      const removed = await resetAuthenticator(query);
      await client.query('COMMIT');
      console.log(`Removed ${removed} MFA row(s) from ${schema}. The owner can set up a new authenticator with a fresh code.`);
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { await client.end(); }
}

if (process.argv[1]?.endsWith('privyMfaOperatorCli.ts') || process.argv[1]?.endsWith('privyMfaOperatorCli.js')) {
  main(process.argv.slice(2)).catch(error => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
}
