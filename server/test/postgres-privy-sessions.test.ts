import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSession } from '../src/api/auth.js';
import { verifyAuditChain } from '../src/core/audit.js';
import { setSetting } from '../src/core/settings.js';
import { closeDb } from '../src/db/db.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { SESSION_MS } from '../src/security/authSession.js';
import { PostgresPrivySessions } from '../src/security/postgresPrivySessions.js';
import { _setPrivyKeyForTests } from '../src/security/privyToken.js';
import { freshDb } from './helpers.js';

const schema = 'mia_rehearsal_privy';
const appId = 'cmtestprivyapp00000000001';
const client = 'synthetic-wallet-client';
const stranger = 'did:privy:stranger00000001';
const owner = { userId: 'did:privy:owner0000000001', linkedAt: 1_800_000_000_000 };

describe('PostgreSQL Privy session rehearsal', () => {
  let pg: PGlite | undefined;
  let root: string | undefined;
  let query: PgQuery;
  let sessions: PostgresPrivySessions;
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  let publicKeys: JSONWebKeySet;
  let importedToken: string;

  async function proof(subject = owner.userId, audience = appId, expiresAt: string | number = '10m') {
    return new SignJWT({}).setProtectedHeader({ alg: 'ES256' }).setIssuer('privy.io')
      .setAudience(audience).setSubject(subject).setIssuedAt().setExpirationTime(expiresAt).sign(privateKey);
  }

  beforeAll(async () => {
    vi.stubEnv('MIA_PRIVY_APP_ID', appId);
    const pair = await generateKeyPair('ES256');
    privateKey = pair.privateKey;
    publicKeys = { keys: [await exportJWK(pair.publicKey)] };
    _setPrivyKeyForTests(publicKeys);
    freshDb(false);
    setSetting('privy_link', owner);
    importedToken = createSession('test', 'privy');
    root = mkdtempSync(join(tmpdir(), 'mia-privy-rehearsal-'));
    const key = Buffer.alloc(32, 87), evidence = Buffer.alloc(32, 88);
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    query = async (sql, params = []) => (await pg!.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    sessions = new PostgresPrivySessions(new PostgresRehearsalSession(query, schema));
  }, 60_000);

  afterAll(async () => {
    _setPrivyKeyForTests(null);
    vi.unstubAllEnvs();
    await pg?.close();
    closeDb();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function replaceBinding(value: unknown) {
    await query(`UPDATE "${schema}".settings SET value=$1 WHERE key='privy_link'`, [JSON.stringify(value)]);
  }

  const rows = () => query(`SELECT token_hash, (expires_at-created_at)::text AS ttl FROM "${schema}".sessions`);

  it('issues the configured owner a hashed session with canonical lifetime and revokes it on logout', async () => {
    expect(await sessions.activeSessionExpiry(importedToken)).toBeNull();
    const before = (await rows()).map(row => row.token_hash);
    const token = await sessions.signIn(await proof(), client);
    const stored = (await rows()).filter(row => !before.includes(row.token_hash));
    expect(stored).toEqual([{ token_hash: expect.stringMatching(/^[a-f0-9]{64}$/), ttl: String(SESSION_MS) }]);
    expect(stored[0].token_hash).not.toBe(token);
    expect(await sessions.activeSessionExpiry(token)).toBeGreaterThan(Date.now());
    const audit = await query(`SELECT * FROM "${schema}".audit_log ORDER BY id`);
    expect(audit.at(-1)).toMatchObject({ actor: 'owner', action: 'auth.login', detail: '{"method":"privy","rehearsal":true}' });
    expect(verifyAuditChain(audit).ok).toBe(true);
    await sessions.logout(token);
    expect(await sessions.activeSessionExpiry(token)).toBeNull();
    expect((await rows()).map(row => row.token_hash)).toEqual(before);
  });

  it('refuses foreign proofs and an absent or malformed owner binding without writing sessions', async () => {
    const before = await rows();
    const foreign = await proof(stranger);
    await expect(sessions.signIn(foreign, client)).rejects.toMatchObject({ statusCode: 401 });
    const audit = await query(`SELECT * FROM "${schema}".audit_log ORDER BY id`);
    expect(audit.at(-1)).toMatchObject({ actor: 'anonymous', action: 'auth.login.failed',
      detail: '{"method":"privy","reason":"proof-or-owner-rejected","rehearsal":true}' });
    expect(verifyAuditChain(audit).ok).toBe(true);
    await expect(sessions.signIn(await proof(owner.userId, 'cmothertestprivy000000001'), client)).rejects.toMatchObject({ statusCode: 401 });
    await expect(sessions.signIn('invalid', client)).rejects.toMatchObject({ statusCode: 401 });
    try {
      await replaceBinding(null);
      await expect(sessions.signIn(await proof(), client)).rejects.toMatchObject({ statusCode: 401 });
      await replaceBinding({ ...owner, linkedAt: 'malformed' });
      await expect(sessions.signIn(await proof(), client)).rejects.toMatchObject({ statusCode: 503 });
      expect(await rows()).toEqual(before);
    } finally { await replaceBinding(owner); }
  });

  it('releases failure reservations after verification outages and still budgets dependency calls', async () => {
    const throttle = `SELECT value FROM "${schema}".settings WHERE key='privy_auth_throttle_v1'`;
    const existing = (await query(throttle))[0];
    const before = existing ? JSON.parse(String(existing.value)) : { clients: {}, failures: [], admissions: [] };
    const sessionsBefore = await rows();
    const signed = await proof();
    const env = process.env.MIA_PRIVY_VERIFICATION_KEY;
    _setPrivyKeyForTests(null);
    vi.stubEnv('MIA_PRIVY_VERIFICATION_KEY', 'invalid-fixture-public-key');
    try {
      for (let i = 0; i < 6; i++)
        await expect(sessions.signIn(signed, 'synthetic-outage-client')).rejects.toMatchObject({ statusCode: 503 });
      const after = JSON.parse(String((await query(throttle))[0].value));
      expect(after).toMatchObject({ clients: before.clients, failures: before.failures, pending: [] });
      expect(after.admissions).toHaveLength(before.admissions.length + 6);
      expect(await rows()).toEqual(sessionsBefore);
    } finally {
      vi.stubEnv('MIA_PRIVY_VERIFICATION_KEY', env);
      _setPrivyKeyForTests(publicKeys);
    }
  });

  it('expires tokens at the database clock and does not recognize tokens issued to the prior binding', async () => {
    const before = (await rows()).map(row => row.token_hash);
    const first = await sessions.signIn(await proof(), client);
    const storedFirst = (await rows()).find(row => !before.includes(row.token_hash));
    const second = await sessions.signIn(await proof(), client);
    expect(await sessions.activeSessionExpiry(first)).toBeGreaterThan(Date.now());
    expect(storedFirst).toBeDefined();
    await query(`UPDATE "${schema}".sessions SET expires_at=1 WHERE token_hash=$1`, [storedFirst!.token_hash]);
    expect(await sessions.activeSessionExpiry(first)).toBeNull();
    expect(await sessions.activeSessionExpiry(second)).toBeGreaterThan(Date.now());
    try {
      await replaceBinding({ userId: stranger, linkedAt: owner.linkedAt + 1 });
      expect(await sessions.activeSessionExpiry(second)).toBeNull();
      await expect(sessions.signIn(await proof(), client)).rejects.toMatchObject({ statusCode: 401 });
      const current = await sessions.signIn(await proof(stranger), client);
      expect(await sessions.activeSessionExpiry(current)).toBeGreaterThan(Date.now());
      await sessions.logout(current);
    } finally {
      await replaceBinding(owner);
      await sessions.logout(second);
    }
  });

  it('rolls back issuance if it cannot append the authentication audit record', async () => {
    const before = await rows();
    const rejectedAudit: PgQuery = (sql, params) => {
      if (sql.startsWith('INSERT INTO audit_log')) throw new Error('simulated audit write failure');
      return query(sql, params);
    };
    const failing = new PostgresPrivySessions(new PostgresRehearsalSession(rejectedAudit, schema));
    await expect(failing.signIn(await proof(), client)).rejects.toThrow('simulated audit write failure');
    expect(await rows()).toEqual(before);
  });

  it('refuses a previously verified proof that expires before the database issues a session', async () => {
    const before = await rows();
    const issuedAt = Date.now();
    let reads = 0;
    const delayedClock: PgQuery = (sql, params) => sql.includes('clock_timestamp()')
      ? Promise.resolve([{ now: String(issuedAt + (++reads === 1 ? 0 : 8_000)) }]) : query(sql, params);
    const delayed = new PostgresPrivySessions(new PostgresRehearsalSession(delayedClock, schema));
    await expect(delayed.signIn(await proof(owner.userId, appId, Math.floor(issuedAt / 1000) + 5), client))
      .rejects.toMatchObject({ statusCode: 401, message: expect.stringContaining('expired') });
    expect(await rows()).toEqual(before);
  });

  it('denies an existing session when the configured Privy app changes or is disabled', async () => {
    const existing = await sessions.signIn(await proof(), client);
    expect(await sessions.activeSessionExpiry(existing)).toBeGreaterThan(Date.now());
    try {
      vi.stubEnv('MIA_PRIVY_APP_ID', 'cmothertestprivy000000001');
      expect(await sessions.activeSessionExpiry(existing)).toBeNull();
      vi.stubEnv('MIA_PRIVY_APP_ID', '');
      expect(await sessions.activeSessionExpiry(existing)).toBeNull();
    } finally {
      vi.stubEnv('MIA_PRIVY_APP_ID', appId);
      await sessions.logout(existing);
    }
  });
});
