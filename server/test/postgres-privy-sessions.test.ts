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
import { MFA_LANE } from '../src/security/postgresPrivyThrottle.js';
import { issueSetupCode, resetAuthenticator } from '../src/ops/privyMfaOperatorCli.js';
import { base32Decode, STEP_SECONDS, totpAt } from '../src/security/totpCore.js';
import { handlePrivyWalletPreview } from '../src/security/privyWalletPreview.js';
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
    return new SignJWT({ sid: 'test-privy-session' }).setProtectedHeader({ alg: 'ES256' }).setIssuer('privy.io')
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
    expect(await sessions.sessionState(token)).toMatchObject({ ownerId: owner.userId });
    const audit = await query(`SELECT * FROM "${schema}".audit_log ORDER BY id`);
    expect(audit.at(-1)).toMatchObject({ actor: 'owner', action: 'auth.login', detail: '{"method":"privy","rehearsal":true}' });
    expect(verifyAuditChain(audit).ok).toBe(true);
    await sessions.logout(token);
    expect(await sessions.activeSessionExpiry(token)).toBeNull();
    expect((await rows()).map(row => row.token_hash)).toEqual(before);
  });

  it('counts live owner sessions and signs out every other session only from a live session', async () => {
    const first = await sessions.signIn(await proof(), client);
    const second = await sessions.signIn(await proof(), client);
    try {
      expect(await sessions.sessionState(second)).toMatchObject({ activeSessions: expect.any(Number) });
      const before = (await sessions.sessionState(second) as { activeSessions: number }).activeSessions;
      expect(before).toBeGreaterThanOrEqual(2);
      // A malformed, unknown or missing token cannot evict anyone.
      for (const token of [undefined, 'nope', 'f'.repeat(64)])
        await expect(sessions.revokeOtherSessions(token)).rejects.toMatchObject({ statusCode: 401 });
      expect((await sessions.sessionState(second) as { activeSessions: number }).activeSessions).toBe(before);

      expect(await sessions.revokeOtherSessions(second)).toBeGreaterThanOrEqual(1);
      expect(await sessions.activeSessionExpiry(first)).toBeNull();
      expect(await sessions.sessionState(second)).toMatchObject({ activeSessions: 1 });
      // The ended session can no longer evict the survivor.
      await expect(sessions.revokeOtherSessions(first)).rejects.toMatchObject({ statusCode: 401 });
      expect(await sessions.activeSessionExpiry(second)).toBeGreaterThan(Date.now());
    } finally {
      await sessions.logout(first);
      await sessions.logout(second);
      // Leave the sign-in admission budget as later tests expect it.
      await query(`DELETE FROM "${schema}".settings WHERE key='privy_auth_throttle_v1'`);
    }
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
    expect(await sessions.sessionState(first)).toEqual({ linked: true, expiresAt: null });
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

  it.each([
    { label: '#155', branch: 'codex/mia-privy-wallet-preview', schema: 'mia_rehearsal_wallet_access', role: 'mia_wallet_preview' },
    { label: '#158', branch: 'codex/mia-privy-one-owner-wallets', schema: 'mia_rehearsal_privy_one_preview', role: 'mia_wallet_privy_one_preview' },
  ])('opens and revokes a $label wallet preview session through its exact protected HTTP routes', async (profile) => {
    const host = 'miaai-test-preview.vercel.app';
    const origin = `https://${host}`;
    const previewEnv = {
      VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: profile.branch, VERCEL_URL: host,
      MIA_WALLET_PREVIEW: '1', MIA_PRIVY_OWNER_ID: owner.userId,
      MIA_WALLET_PREVIEW_DATABASE_URL: `postgresql://${profile.role}:fixture@db-fixture.neon.tech/fixture`,
    };
    const previous = Object.fromEntries(Object.keys(previewEnv).map(key => [key, process.env[key]]));
    for (const [key, value] of Object.entries(previewEnv)) vi.stubEnv(key, value);
    const open = vi.fn();
    const withSessions = async <T,>(config: { owner: string; schema: string }, work: (session: PostgresPrivySessions) => Promise<T>) => {
      expect(config.schema).toBe(profile.schema);
      open();
      return work(new PostgresPrivySessions(new PostgresRehearsalSession(query, schema), config.owner));
    };
    const dispatch = (path: string, options?: RequestInit) => handlePrivyWalletPreview(new Request(origin + path, options), withSessions);
    const headers = { 'origin': origin, 'content-type': 'application/json', 'x-mia-csrf': '1', 'x-vercel-forwarded-for': '192.0.2.41' };
    const throttle = () => query(`DELETE FROM "${schema}".settings WHERE key='privy_auth_throttle_v1'`);
    await throttle();
    try {
      vi.stubEnv('VERCEL_ENV', 'production');
      expect(await dispatch('/api/auth/state')).toBeUndefined();
      vi.stubEnv('VERCEL_ENV', 'preview');
      vi.stubEnv('VERCEL_GIT_COMMIT_REF', 'unqualified-branch');
      expect(await dispatch('/api/auth/state')).toBeUndefined();
      vi.stubEnv('VERCEL_GIT_COMMIT_REF', previewEnv.VERCEL_GIT_COMMIT_REF);
      expect(await dispatch('/api/auth-gateway')).toBeUndefined();
      expect(await dispatch('/api/shell')).toBeUndefined();
      expect(await dispatch('/api/auth/state/')).toBeUndefined();
      expect(await dispatch('/api/auth/privy/login')).toBeUndefined();
      const signed = await proof();
      const loginBody = JSON.stringify({ accessToken: signed });
      expect((await dispatch('/api/auth/privy/login', { method: 'POST', headers: { ...headers, origin: 'https://foreign.vercel.app' }, body: loginBody }))?.status).toBe(403);
      expect((await dispatch('/api/auth/privy/login', { method: 'POST', headers: { ...headers, 'x-mia-csrf': '0' }, body: loginBody }))?.status).toBe(403);
      expect((await dispatch('/api/auth/privy/login', { method: 'POST', headers, body: JSON.stringify({ address: 'fixture' }) }))?.status).toBe(400);
      expect((await dispatch('/api/auth/privy/login', { method: 'POST', headers, body: 'x'.repeat(8193) }))?.status).toBe(413);
      expect(open).not.toHaveBeenCalled();

      const before = await dispatch('/api/auth/state');
      expect(before?.headers.get('cache-control')).toContain('no-store');
      expect(await before?.json()).toMatchObject({
        mode: 'privy', scope: 'wallet-only', setup: true, authenticated: false, privy: { appId, embeddedWallets: false },
        readiness: { authentication: 'ready', dashboardData: 'unavailable', paperExecution: 'locked', liveExecution: 'locked' },
      });
      expect(await (await dispatch('/api/auth/privy/config'))?.json()).toMatchObject({ appId, walletActions: 'LOCKED' });
      const foreign = await dispatch('/api/auth/privy/login', { method: 'POST', headers, body: JSON.stringify({ accessToken: await proof(stranger) }) });
      expect(foreign?.status).toBe(401);
      expect(foreign?.headers.has('set-cookie')).toBe(false);

      const login = await dispatch('/api/auth/privy/login', { method: 'POST', headers, body: loginBody });
      const issued = login?.headers.get('set-cookie');
      expect(login?.status).toBe(200);
      expect(issued).toMatch(/^mia_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Secure; Max-Age=43200$/);
      const cookie = issued!.split(';')[0];
      const previewState = await (await dispatch('/api/auth/state', { headers: { cookie } }))?.json();
      expect(previewState).toMatchObject({ authenticated: true, sessionTtlMs: expect.any(Number) });
      expect(previewState).not.toHaveProperty('walletOwnerId');
      expect((await dispatch('/api/auth/logout', { method: 'POST', headers: { cookie } }))?.status).toBe(403);
      const logout = await dispatch('/api/auth/logout', { method: 'POST', headers: { ...headers, cookie } });
      expect(logout?.status).toBe(200);
      expect(logout?.headers.get('set-cookie')).toMatch(/^mia_session=;.*Max-Age=0$/);
      expect(await (await dispatch('/api/auth/state', { headers: { cookie } }))?.json()).toMatchObject({ authenticated: false });
    } finally {
      await throttle();
      for (const [key, value] of Object.entries(previous)) vi.stubEnv(key, value);
    }
  });

  it('discloses linked-wallet identity only to a live owner session on the production origin', async () => {
    const origin = 'https://www.miaai.trade';
    const env = {
      VERCEL_ENV: 'production', MIA_WALLET_PRODUCTION: '1', MIA_PUBLIC_ORIGIN: origin,
      MIA_PRIVY_OWNER_ID: owner.userId,
      MIA_WALLET_DATABASE_URL: 'postgresql://mia_wallet_production:fixture@db-fixture.neon.tech/fixture',
    };
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const withSessions = async <T,>(config: { owner: string }, work: (session: PostgresPrivySessions) => Promise<T>) =>
      work(new PostgresPrivySessions(new PostgresRehearsalSession(query, schema), config.owner));
    const request = (path: string, token?: string, host = origin) =>
      handlePrivyWalletPreview(new Request(host + path, { headers: token ? { cookie: 'mia_session=' + token } : {} }), withSessions);
    let token: string | undefined;
    try {
      token = await sessions.signIn(await proof(), 'synthetic-production-wallet-client');
      expect(await request('/api/auth/state', token, 'https://preview.vercel.app')).toBeUndefined();
      expect(await request('/api/portfolio', token)).toBeUndefined();
      const response = await request('/api/auth/state', token);
      expect(response?.headers.get('cache-control')).toContain('no-store');
      expect(await response?.json()).toMatchObject({
        authenticated: true, walletOwnerId: owner.userId, sessionTtlMs: expect.any(Number),
      });
      expect(await (await request('/api/auth/privy/config', token))?.json()).not.toHaveProperty('walletOwnerId');
      expect(await (await request('/api/auth/state'))?.json()).not.toHaveProperty('walletOwnerId');
      await sessions.logout(token);
      expect(await (await request('/api/auth/state', token))?.json()).not.toHaveProperty('walletOwnerId');
    } finally {
      await sessions.logout(token);
      for (const [key, value] of Object.entries(previous)) vi.stubEnv(key, value);
    }
  });

  describe('server-verified owner authenticator', () => {
    const rehearsal = () => new PostgresRehearsalSession(query, schema);
    const code = (secret: string, stepsAhead = 0) => totpAt(base32Decode(secret), Date.now() + stepsAhead * STEP_SECONDS * 1000);
    const mfaRow = async () => (await query(`SELECT value FROM "${schema}".settings WHERE key='privy_mfa_v1'`))[0];
    const auditActions = async () => (await query(`SELECT action FROM "${schema}".audit_log ORDER BY id`)).map(row => row.action);
    const cleanup = () => query(`DELETE FROM "${schema}".settings WHERE key IN
      ('privy_mfa_v1','privy_mfa_enroll_v1','privy_mfa_throttle_v1','privy_auth_throttle_v1')`);

    it('refuses a session without the operator setup code and accepts a valid code only once', async () => {
      const token = await sessions.signIn(await proof(), 'mfa-client-1');
      try {
        await expect(sessions.mfa.beginEnrollment(token, {}, 'mfa-ip-1')).rejects.toMatchObject({ statusCode: 403 });
        await expect(sessions.mfa.beginEnrollment(token, { enrollCode: 'AAAA-BBBB-CCCC-DDDD' }, 'mfa-ip-1'))
          .rejects.toMatchObject({ statusCode: 403 });
        expect(await auditActions()).toContain('auth.mfa.failed');
        const setup = await rehearsal().transaction(q => issueSetupCode(q));
        const begun = await sessions.mfa.beginEnrollment(token, { enrollCode: setup.toLowerCase() }, 'mfa-ip-1');
        expect(begun.otpauth).toContain(`secret=${begun.secret}`);
        // Single use: the stored grant is now only a consumed marker, without the hash.
        await expect(sessions.mfa.beginEnrollment(token, { enrollCode: setup }, 'mfa-ip-1')).rejects.toMatchObject({ statusCode: 403 });
        expect(String((await query(`SELECT value FROM "${schema}".settings WHERE key='privy_mfa_enroll_v1'`))[0].value))
          .toMatch(/^\{"consumedAt":\d+\}$/);
        expect((await sessions.sessionState(token) as { mfa?: { verified: boolean } }).mfa).toEqual({ enrolled: false, verified: false });
      } finally { await sessions.logout(token); await cleanup(); }
    });

    it('acquires throttle and audit locks in the same order for accepted and rejected authenticator steps', async () => {
      const token = await sessions.signIn(await proof(), 'mfa-order-client');
      const transactions: string[][] = [];
      const tracedQuery: PgQuery = (sql, params = []) => {
        if (sql.startsWith('BEGIN')) transactions.push([]);
        if (params[0] === MFA_LANE.key && sql.endsWith('FOR UPDATE')) transactions.at(-1)?.push('throttle');
        if (sql.startsWith('LOCK TABLE audit_log')) transactions.at(-1)?.push('audit');
        return query(sql, params);
      };
      const traced = new PostgresPrivySessions(new PostgresRehearsalSession(tracedQuery, schema));
      try {
        const setup = await rehearsal().transaction(q => issueSetupCode(q));
        await expect(traced.mfa.beginEnrollment(token, {}, 'mfa-order-ip')).rejects.toMatchObject({ statusCode: 403 });
        await traced.mfa.beginEnrollment(token, { enrollCode: setup }, 'mfa-order-ip');
        expect(transactions.filter(locks => locks.includes('audit'))).toEqual([
          ['throttle', 'audit'], ['throttle', 'audit'],
        ]);
      } finally { await sessions.logout(token); await cleanup(); }
    });

    it('enrolls, verifies per session, rejects replayed codes and drops verification with the session', async () => {
      const first = await sessions.signIn(await proof(), 'mfa-client-2');
      let second: string | undefined;
      try {
        const setup = await rehearsal().transaction(q => issueSetupCode(q));
        const { secret } = await sessions.mfa.beginEnrollment(first, { enrollCode: setup }, 'mfa-ip-2');
        await expect(sessions.mfa.confirmEnrollment(first, code(secret, 5), 'mfa-ip-2')).rejects.toMatchObject({ statusCode: 403 });
        await sessions.mfa.confirmEnrollment(first, code(secret), 'mfa-ip-2');
        expect((await sessions.sessionState(first) as { mfa?: { verified: boolean } }).mfa).toEqual({ enrolled: true, verified: true });
        await expect(rehearsal().transaction(q => issueSetupCode(q))).rejects.toThrow(/already enrolled/);

        second = await sessions.signIn(await proof(), 'mfa-client-2b');
        expect((await sessions.sessionState(second) as { mfa?: { verified: boolean } }).mfa).toEqual({ enrolled: true, verified: false });
        // The code that confirmed enrollment was consumed; only a newer step is accepted, and only once.
        await expect(sessions.mfa.verify(second, code(secret), 'mfa-ip-2')).rejects.toMatchObject({ statusCode: 403 });
        await sessions.mfa.verify(second, code(secret, 1), 'mfa-ip-2');
        await expect(sessions.mfa.verify(second, code(secret, 1), 'mfa-ip-2')).rejects.toMatchObject({ statusCode: 403 });
        expect((await sessions.sessionState(second) as { mfa?: { verified: boolean } }).mfa?.verified).toBe(true);

        expect(await sessions.revokeOtherSessions(second)).toBeGreaterThanOrEqual(1);
        await expect(sessions.mfa.verify(first, code(secret, 1), 'mfa-ip-2')).rejects.toMatchObject({ statusCode: 401 });
        await sessions.logout(second);
        const third = await sessions.signIn(await proof(), 'mfa-client-2c');
        expect((await sessions.sessionState(third) as { mfa?: { verified: boolean } }).mfa).toEqual({ enrolled: true, verified: false });
        await sessions.logout(third);
        expect(await auditActions()).toEqual(expect.arrayContaining(['auth.mfa.enroll.begin', 'auth.mfa.enrolled', 'auth.mfa.verified']));
        expect(String((await mfaRow()).value)).not.toContain(first);
      } finally {
        await sessions.logout(first); await sessions.logout(second); await cleanup();
      }
    });

    it('replaces an authenticator only with a current code and lets the operator reset it', async () => {
      const token = await sessions.signIn(await proof(), 'mfa-client-3');
      try {
        const setup = await rehearsal().transaction(q => issueSetupCode(q));
        const { secret } = await sessions.mfa.beginEnrollment(token, { enrollCode: setup }, 'mfa-ip-3');
        await sessions.mfa.confirmEnrollment(token, code(secret), 'mfa-ip-3');
        await expect(sessions.mfa.beginEnrollment(token, { enrollCode: setup }, 'mfa-ip-3')).rejects.toMatchObject({ statusCode: 403 });
        // A session that has not passed MFA cannot replace the authenticator, even with a valid current code.
        const unverified = await sessions.signIn(await proof(), 'mfa-client-3b');
        await expect(sessions.mfa.beginEnrollment(unverified, { otp: code(secret, 1) }, 'mfa-ip-3'))
          .rejects.toMatchObject({ statusCode: 409 });
        await sessions.logout(unverified);
        const next = await sessions.mfa.beginEnrollment(token, { otp: code(secret, 1) }, 'mfa-ip-3');
        expect(next.secret).not.toBe(secret);
        expect(await rehearsal().transaction(resetAuthenticator)).toBeGreaterThanOrEqual(1);
        expect(await mfaRow()).toBeUndefined();
        expect((await sessions.sessionState(token) as { mfa?: { verified: boolean } }).mfa).toEqual({ enrolled: false, verified: false });
        expect(await verifyAuditChainRows()).toBe(true);
      } finally { await sessions.logout(token); await cleanup(); }
    });

    it('budgets code guessing separately from sign-in and never trusts a client MFA claim', async () => {
      const origin = 'https://www.miaai.trade';
      const env: Record<string, string> = {
        VERCEL_ENV: 'production', MIA_WALLET_PRODUCTION: '1', MIA_WALLET_PRODUCTION_MFA: '1',
        MIA_PUBLIC_ORIGIN: origin, MIA_PRIVY_OWNER_ID: owner.userId,
        MIA_WALLET_DATABASE_URL: 'postgresql://mia_wallet_production:fixture@db-fixture.neon.tech/fixture',
      };
      const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const withSessions = async <T,>(config: { owner: string }, work: (session: PostgresPrivySessions) => Promise<T>) =>
        work(new PostgresPrivySessions(new PostgresRehearsalSession(query, schema), config.owner));
      const post = (path: string, token: string, body: unknown, csrf = true) => handlePrivyWalletPreview(new Request(origin + path, {
        method: 'POST', body: JSON.stringify(body), headers: { cookie: 'mia_session=' + token, origin,
          'content-type': 'application/json', 'x-vercel-forwarded-for': '203.0.113.9', ...(csrf ? { 'x-mia-csrf': '1' } : {}) },
      }), withSessions);
      const token = await sessions.signIn(await proof(), 'mfa-client-4');
      try {
        expect((await post('/api/auth/mfa/verify', token, { otp: '123456' }, false))?.status).toBe(403);
        expect((await post('/api/auth/mfa/verify', token, { otp: '123456', mfaVerified: true }))?.status).toBe(400);
        // Invented cookies are refused before they can spend the shared authenticator budget.
        for (let i = 0; i < 25; i++) expect((await post('/api/auth/mfa/verify', 'f'.repeat(64), { otp: '123456' }))?.status).toBe(401);
        expect(await query(`SELECT 1 FROM "${schema}".settings WHERE key='privy_mfa_throttle_v1'`)).toEqual([]);
        const statuses: number[] = [];
        for (let i = 0; i < 12; i++) statuses.push((await post('/api/auth/mfa/enroll', token, { step: 'begin', enrollCode: 'WRONG-CODE-XXXX' }))!.status);
        expect(statuses).toContain(429);
        expect(await query(`SELECT 1 FROM "${schema}".settings WHERE key='privy_auth_throttle_v1' AND value LIKE '%203.0.113%'`)).toEqual([]);
        // Sign-in is unaffected by the exhausted authenticator budget.
        const again = await sessions.signIn(await proof(), '203.0.113.9');
        await sessions.logout(again);
        const state = await handlePrivyWalletPreview(new Request(origin + '/api/auth/state',
          { headers: { cookie: 'mia_session=' + token } }), withSessions);
        expect(await state?.json()).toMatchObject({ authenticated: true, mfaEnrolled: false, mfaVerified: false });
      } finally {
        await sessions.logout(token); await cleanup();
        for (const [key, value] of Object.entries(previous)) vi.stubEnv(key, value);
      }
    });

    async function verifyAuditChainRows() {
      const chain = await query(`SELECT hash, prev_hash FROM "${schema}".audit_log ORDER BY id`);
      return chain.every((row, i) => i === 0 || row.prev_hash === chain[i - 1].hash);
    }
  });
});
