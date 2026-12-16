import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { workspaceAccessSchema } from '@mia/contracts/workspace-access';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { buildApp } from '../src/index.js';
import { freshDb } from './helpers.js';
import { failureGate } from '../src/core/ratelimit.js';
import { getDb } from '../src/db/db.js';
import { bindOwner, _setPrivyKeyForTests } from '../src/security/privy.js';
import { base32Decode, beginEnrollment, confirmEnrollment, totpAt, twoFactorStatus, verifyTotpStepUp } from '../src/security/totp.js';
import type { FastifyInstance } from 'fastify';

const APP = 'cmtestprivyapp00000000001';
const OWNER = 'did:privy:owner0000000001';
const STRANGER = 'did:privy:stranger00000001';
let app: FastifyInstance;
let key: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
const post = (url: string, payload: object, cookie?: string) => app.inject({
  method: 'POST', url, headers: { 'x-mia-csrf': '1', ...(cookie ? { cookie } : {}) },
  payload,
});
async function token(sub = OWNER, appId = APP, claims: Record<string, unknown> = { sid: 'test-privy-session' }) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256' }).setIssuer('privy.io').setAudience(appId)
    .setSubject(sub).setIssuedAt().setExpirationTime('10m').sign(key);
}
beforeEach(async () => {
  process.env.MIA_AUTH_MODE = 'privy';
  process.env.MIA_PRIVY_APP_ID = APP;
  delete process.env.MIA_PRIVY_OWNER_ID;
  freshDb(); failureGate.reset();
  const pair = await generateKeyPair('ES256'); key = pair.privateKey;
  _setPrivyKeyForTests({ keys: [await exportJWK(pair.publicKey)] });
  app = await buildApp();
});
afterEach(async () => {
  await app.close();
  _setPrivyKeyForTests(null);
  delete process.env.MIA_AUTH_MODE;
  delete process.env.MIA_PRIVY_APP_ID;
  delete process.env.MIA_PRIVY_OWNER_ID;
  delete process.env.MIA_PRIVY_VERIFICATION_KEY;
  delete process.env.MIA_PRIVY_LOGIN_METHODS;
});

describe('MIA wallet-first Privy integration into main — fail closed', () => {
  it('reports Privy as the public sign-in and refuses passphrase login and setup', async () => {
    const status = await app.inject({ method: 'GET', url: '/api/auth/state' });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ mode: 'privy', authenticated: false, privy: { appId: APP, enabled: true, loginMethods: ['wallet'] } });
    expect(status.json()).not.toHaveProperty('walletOwnerId');
    expect(status.json()).not.toHaveProperty('workspaceAccess');
    expect((await post('/api/auth/setup', { password: 'long-secret-owner-passphrase' })).statusCode).toBe(403);
    expect((await post('/api/auth/login', { password: 'long-secret-owner-passphrase' })).statusCode).toBe(403);
    expect((await post('/api/settings/password', { current: 'unused', next: 'unused' })).statusCode).toBe(401);
  });
  it('does not automatically provision the first stranger as owner', async () => {
    const res = await post('/api/auth/privy/login', { accessToken: await token(STRANGER) });
    expect(res.statusCode).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect((await app.inject({ method: 'GET', url: '/api/shell' })).statusCode).toBe(401);
  });
  it('authenticates only a cryptographically verified and explicitly bound owner DID', async () => {
    bindOwner(OWNER, 'server-cli');
    const other = await post('/api/auth/privy/login', { accessToken: await token(STRANGER) });
    expect(other.statusCode).toBe(401);
    const res = await post('/api/auth/privy/login', { accessToken: await token() });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    expect(res.headers['set-cookie']).toContain('HttpOnly');
    const state = await app.inject({ method: 'GET', url: '/api/auth/state', headers: { cookie } });
    expect(state.json()).toMatchObject({ authenticated: true, walletOwnerId: OWNER });
    expect(workspaceAccessSchema.parse(state.json().workspaceAccess)).toEqual({
      schemaVersion: 'mia.workspace-access.v1', scope: 'runtime', paperExecution: 'CHECK_REQUIRED', liveExecution: 'LOCKED',
    });
    expect(state.headers['cache-control']).toContain('no-store');
    expect((await app.inject({ method: 'GET', url: '/api/shell', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/shell' })).statusCode).toBe(401);
  });
  it('advertises approved login methods while still requiring the existing owner', async () => {
    process.env.MIA_PRIVY_LOGIN_METHODS = 'wallet,email,google,passkey';
    bindOwner(OWNER, 'server-cli');
    const configuration = await app.inject({ method: 'GET', url: '/api/auth/privy/config' });
    expect(configuration.json()).toMatchObject({ loginMethods: ['wallet', 'email', 'google', 'passkey'], linked: true });
    expect(configuration.json()).not.toHaveProperty('walletOwnerId');
    expect((await post('/api/auth/privy/login', { accessToken: await token(STRANGER) })).statusCode).toBe(401);
    process.env.MIA_PRIVY_LOGIN_METHODS = 'wallet,unknown';
    expect((await post('/api/auth/privy/login', { accessToken: await token() })).statusCode).toBe(404);
  });
  it('rejects a token intended for a different Privy app', async () => {
    bindOwner(OWNER, 'server-cli');
    const res = await post('/api/auth/privy/login', { accessToken: await token(OWNER, 'cmothertestprivy000000001') });
    expect(res.statusCode).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
  it('rejects an identity token signed for the correct app and owner', async () => {
    bindOwner(OWNER, 'server-cli');
    const res = await post('/api/auth/privy/login', { accessToken: await token(OWNER, APP, { linked_accounts: '[]' }) });
    expect(res.statusCode).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
  it('does not exchange a connected-wallet address or a forged access token for a session', async () => {
    bindOwner(OWNER, 'server-cli');
    for(const payload of [{ address: '0x1111111111111111111111111111111111111111', connected: true }, { accessToken: 'bogus-token' }]){
      const res = await post('/api/auth/privy/login', payload);
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
  });
  it('requires independent enrolled 2FA for risk increases even when Privy owner signed in', async () => {
    bindOwner(OWNER, 'server-cli');
    const login = await post('/api/auth/privy/login', { accessToken: await token() });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const r = await post('/api/control', { pausedNewOrders: false, password: 'old-password' }, cookie);
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toMatch(/authenticator|two.factor|step.up/i);
    expect((await app.inject({ method: 'GET', url: '/api/security/2fa', headers: { cookie } })).statusCode).toBe(200);
  });
  it('requires server-console proof for first authenticator enrollment', async () => {
    bindOwner(OWNER, 'server-cli');
    const login = await post('/api/auth/privy/login', { accessToken: await token() });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const pending = await post('/api/security/2fa/begin', {}, cookie);
    expect(pending.statusCode).toBe(200);
    expect(pending.json().needsProof).toBe('console-code-or-passphrase');
    const denied = await post('/api/security/2fa/begin', { consoleCode: 'bad' }, cookie);
    expect(denied.statusCode).toBe(403);
  });
  it('rolls back authenticator enrollment if the audit write fails, and consumes later step-up codes once', () => {
    const nowMs = 1_800_000_000_000;
    const client = 'totp-fixture-client';
    const enrollment = beginEnrollment({}, client, { directLocal: true, nowMs });
    if (!('secret' in enrollment)) throw new Error('missing test enrollment secret');
    const secret = base32Decode(enrollment.secret);
    const code = totpAt(secret, nowMs);
    const db = getDb();
    db.exec(`CREATE TEMP TRIGGER fail_test_enrollment_audit BEFORE INSERT ON audit_log
      WHEN NEW.action='auth.2fa.enrolled' BEGIN SELECT RAISE(ABORT, 'test enrollment audit unavailable'); END`);
    try {
      expect(() => confirmEnrollment(code, client, { nowMs })).toThrow('test enrollment audit unavailable');
      expect(twoFactorStatus(nowMs)).toMatchObject({ enrolled: false, pending: true });
    } finally {
      db.exec('DROP TRIGGER fail_test_enrollment_audit');
    }
    expect(confirmEnrollment(code, client, { nowMs })).toEqual({ enrolled: true });
    const next = nowMs + 30_000;
    const stepUpCode = totpAt(secret, next);
    verifyTotpStepUp(stepUpCode, client, { nowMs: next });
    expect(() => verifyTotpStepUp(stepUpCode, client, { nowMs: next })).toThrow('already used');
  });
  it('blocks logout CSRF without revoking the legitimate owner session', async () => {
    bindOwner(OWNER, 'server-cli');
    const login = await post('/api/auth/privy/login', { accessToken: await token() });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const session = () => app.inject({ method: 'GET', url: '/api/shell', headers: { cookie } });
    expect((await session()).statusCode).toBe(200);

    const csrf = await app.inject({
      method: 'POST', url: '/api/auth/logout', headers: { cookie }, payload: {},
    });
    expect(csrf.statusCode).toBe(403);
    expect(csrf.json().error).toMatch(/CSRF/i);
    expect((await session()).statusCode).toBe(200);

    const logout = await post('/api/auth/logout', {}, cookie);
    expect(logout.statusCode).toBe(200);
    expect(logout.headers['set-cookie']).toContain('Max-Age=0');
    expect((await session()).statusCode).toBe(401);
  });
  it('returns retryable 503 if the configured Privy verification key is invalid without creating a session', async () => {
    bindOwner(OWNER, 'server-cli');
    _setPrivyKeyForTests(null);
    process.env.MIA_PRIVY_VERIFICATION_KEY = 'not-a-valid-PEM-key';
    const response = await post('/api/auth/privy/login', { accessToken: await token() });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatch(/Privy verification is unavailable/i);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect((await app.inject({ method: 'GET', url: '/api/shell' })).statusCode).toBe(401);
  });
  it('never grants live-trading authority through authentication', async () => {
    bindOwner(OWNER, 'server-cli');
    const login = await post('/api/auth/privy/login', { accessToken: await token() });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const qa = await app.inject({ method: 'GET', url: '/api/qa', headers: { cookie } });
    expect(qa.statusCode).toBe(200);
    expect(qa.json().liveAllowed).toBe(false);
  });
});
