import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { freshDb, seedInstrument, setBook } from './helpers.js';
import { submitFixtureEntry } from './entryFixtures.js';
import { stageExpiringFixtureBook, withPaperAdmissionFixture } from './postgresEntryFixture.js';
import { closeDb, getDb } from '../src/db/db.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, POSTGRES_REHEARSAL_MIGRATION_LOCK, type PgQuery } from '../src/ops/postgresMigration.js';
import { postgresClock, POSTGRES_LOCK_TIMEOUT_MS, PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { commitPostgresConsensus, postgresCommittedConsensus } from '../src/qci/postgresCommittedEvidence.js';
import type { ConsensusRecord } from '../src/qci/schemas.js';
import { lockFinancialTables } from '../src/exec/postgresUnit.js';
import { PostgresLeases } from '../src/ops/postgresLease.js';
import { PostgresDurableSessions } from '../src/ops/postgresDurableSession.js';
import { PostgresLaneCheckpoints } from '../src/ops/postgresLaneCheckpoint.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { PostgresPaperReconciliation } from '../src/portfolio/postgresReconciliation.js';
import { PostgresPaperAllocation } from '../src/portfolio/postgresAllocation.js';
import { finalizePaperAllocation } from '../src/portfolio/allocation.js';
import { ALLOCATION_CANCEL_ACTION } from '../src/portfolio/allocationContract.js';
import { verifyAuditChain } from '../src/core/audit.js';
import { parseDecimal, formatDecimal, toUnits } from '../src/portfolio/money.js';
import { PostgresEntrySettlement, PostgresExitSettlement, type PostgresExitRequest } from '../src/exec/postgresSettlement.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { market } from '../src/market/store.js';
import { bookFreshForExecution, walkBook } from '../src/market/quality.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { issueSetupCode } from '../src/ops/privyMfaOperatorCli.js';
import { base32Decode, totpAt } from '../src/security/totpCore.js';
import { PostgresPrivySessions } from '../src/security/postgresPrivySessions.js';
import { reservePrivyAttempt, settlePrivyAttempt } from '../src/security/postgresPrivyThrottle.js';
import { _setPrivyKeyForTests } from '../src/security/privyToken.js';
import { authFailurePolicy, RateLimitError } from '../src/core/ratelimit.js';
import { readAccountProtectionPostgres, RISK_READ_TIMEOUT_MS } from '../src/risk/postgresAccountProtection.js';
import { readRiskPostgres } from '../src/risk/postgresGate.js';
import { storageStatus } from '../src/ops/storage.js';

/** Two actual PostgreSQL sessions, not two adapters over a single embedded connection.
 * Intentionally accept ONLY the ephemeral loopback CI fixture, never a remote/production DSN.
 */
const configured = process.env.MIA_TEST_POSTGRES_URL;
if (process.env.MIA_REQUIRE_POSTGRES_TESTS === '1' && !configured)
  throw new Error('Dedicated PostgreSQL 16 verification requires MIA_TEST_POSTGRES_URL');
function testUrl() {
  const url = new URL(configured ?? '');
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
      url.username !== 'mia_ci' || url.pathname !== '/mia_rehearsal_ci' ||
      url.search || url.hash || !url.port)
    throw new Error('PostgreSQL distributed tests require the isolated loopback CI database');
  return url.toString();
}

describe.skipIf(!configured)('distributed PostgreSQL rehearsal (two independent connections)', () => {
  const schema = 'mia_rehearsal_ci_' + randomUUID().replace(/-/g, '').slice(0, 20);
  let root: string | undefined;
  let first: pg.Client | undefined;
  let second: pg.Client | undefined;
  let a: PgQuery, b: PgQuery;
  beforeAll(async () => {
    const url = testUrl();
    first = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
    second = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
    await first.connect(); await second.connect();
    a = async (sql, params = []) => (await first!.query(sql, params)).rows;
    b = async (sql, params = []) => (await second!.query(sql, params)).rows;
    const version = Number((await a('SHOW server_version_num'))[0].server_version_num);
    expect(version).toBeGreaterThanOrEqual(160000);
    expect(version).toBeLessThan(170000);
    expect((await a('SELECT pg_backend_pid() AS pid'))[0].pid).not.toBe((await b('SELECT pg_backend_pid() AS pid'))[0].pid);
    freshDb(false);
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 123.45, 'synthetic-ci');
    const sqlite = getDb();
    sqlite.prepare("INSERT INTO chat(id,ts,role,content) VALUES(9007199254740993,1,'user','synthetic')").run();
    sqlite.prepare("INSERT INTO kb_documents(id,sha256,filename,format,size_bytes,status,uploaded_at) VALUES('doc','digest','fixture','pdf',4,'READY',1)").run();
    sqlite.prepare("INSERT INTO kb_document_files(document_id,bytes) VALUES('doc',?)").run(Buffer.from([0,1,128,255]));
    const key = Buffer.alloc(32, 33), evidence = Buffer.alloc(32, 34);
    root = mkdtempSync(join(tmpdir(), 'mia-distributed-test-'));
    const backup = createBackup({ dir: root, key, nowTs: 1_800_000_000_000 });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    const receipt = await importPostgresSnapshot(stage, schema, a);
    expect(receipt).toMatchObject({ destinationVerified: true, persisted: true, runtimeActivated: false });
    expect((await a(`SELECT id::text FROM "${schema}".chat`))[0].id).toBe('9007199254740993');
    expect((await a(`SELECT bytes FROM "${schema}".kb_document_files`))[0].bytes).toEqual(Buffer.from([0,1,128,255]));
    expect((await a(`SELECT amount_units::text FROM "${schema}".ledger_entries`))[0].amount_units).toBe('12345000000');
    const exact = '12345678901234567890.123456789012345678';
    expect((await a('SELECT $1::numeric(38,18)::text AS amount', [formatDecimal(parseDecimal(exact))]))[0].amount).toBe(exact);
  }, 60_000);
  afterAll(async () => {
    try {
      if (a) await a(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await Promise.allSettled([first?.end(), second?.end()]);
      closeDb();
      if (root) rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('fences competing migration rehearsals before DDL and releases the transaction lock on rollback', async () => {
    const target = 'mia_rehearsal_lock_' + randomUUID().replace(/-/g, '').slice(0, 20);
    await a('BEGIN');
    try {
      expect(await a('SELECT pg_try_advisory_xact_lock($1::bigint) AS locked', [POSTGRES_REHEARSAL_MIGRATION_LOCK])).toEqual([{ locked: true }]);
      await expect(importPostgresSnapshot(join(root!, 'stage'), target, b)).rejects.toThrow(/rehearsal advisory lock/);
      expect(await b('SELECT to_regnamespace($1)::text AS name', [target])).toEqual([{ name: null }]);
    } finally { await a('ROLLBACK'); }
    const report = await importPostgresSnapshot(join(root!, 'stage'), target, b, { dryRun: true });
    expect(report).toMatchObject({ persisted: false, destinationVerified: true, runtimeActivated: false });
    expect(report.canonicalMigrationChecksums).toHaveLength(report.sourceSchema);
    expect(await b('SELECT to_regnamespace($1)::text AS name', [target])).toEqual([{ name: null }]);
  }, 60_000);

  it.each([
    { label: 'preview', preview: 'mia_rehearsal_wallet_access', role: 'mia_wallet_preview', grants: 'privy-wallet-preview-grants.sql' },
    { label: 'Privy One preview', preview: 'mia_rehearsal_privy_one_preview', role: 'mia_wallet_privy_one_preview', grants: 'privy-one-preview-grants.sql' },
    { label: 'production', preview: 'mia_rehearsal_wallet_production', role: 'mia_wallet_production', grants: 'privy-wallet-production-grants.sql' },
  ])('grants the wallet $label role only owner session and redacted audit access', async ({ preview, role, grants }) => {
    const owner = { userId: 'did:privy:owner0000000001', linkedAt: 1_800_000_000_000 };
    const appId = 'cmtestprivyapp00000000001';
    const keys = await generateKeyPair('ES256');
    const signed = await new SignJWT({ sid: 'test-privy-session' }).setProtectedHeader({ alg: 'ES256' }).setIssuer('privy.io')
      .setAudience(appId).setSubject(owner.userId).setIssuedAt().setExpirationTime('10m').sign(keys.privateKey);
    vi.stubEnv('MIA_PRIVY_APP_ID', appId);
    _setPrivyKeyForTests({ keys: [await exportJWK(keys.publicKey)] });
    let roleCreated = false;
    let schemaCreated = false;
    try {
      await a(`CREATE ROLE ${role} NOLOGIN NOINHERIT NOBYPASSRLS`);
      roleCreated = true;
      await importPostgresSnapshot(join(root!, 'stage'), preview, a);
      schemaCreated = true;
      await a(`INSERT INTO ${preview}.settings(key,value,updated_at) VALUES('privy_link',$1,$2)`, [JSON.stringify(owner), owner.linkedAt]);
      const grantSql = readFileSync(new URL(`../../scripts/${grants}`, import.meta.url), 'utf8');
      await a(grantSql);
      await a(grantSql); // Re-runnable: an existing environment picks up grant changes by applying the same script.
      await b(`SET ROLE ${role}`);
      const sessions = new PostgresPrivySessions(new PostgresRehearsalSession(b, preview), owner.userId);
      expect(await sessions.sessionState()).toEqual({ linked: true, expiresAt: null });
      const token = await sessions.signIn(signed, '192.0.2.15');
      expect((await sessions.sessionState(token)).expiresAt).toBeGreaterThan(Date.now());
      expect((await a(`SELECT action FROM ${preview}.audit_log ORDER BY id DESC LIMIT 1`))[0].action).toBe('auth.login');
      await expect(b(`UPDATE ${preview}.settings SET value='fixture' WHERE key='privy_link'`)).rejects.toMatchObject({ code: '42501' });
      await expect(b(`SELECT amount_units FROM ${preview}.ledger_entries`)).rejects.toMatchObject({ code: '42501' });
      await b(`UPDATE ${preview}.audit_log SET action='fixture'`);
      expect((await a(`SELECT action FROM ${preview}.audit_log ORDER BY id DESC LIMIT 1`))[0].action).toBe('auth.login');
      await expect(b(`DELETE FROM ${preview}.audit_log`)).rejects.toMatchObject({ code: '42501' });
      // Security Center session controls work under the restricted grants: count and sign out other sessions.
      const other = await sessions.signIn(signed, '192.0.2.16');
      expect(await sessions.sessionState(token)).toMatchObject({ activeSessions: 2 });
      expect(await sessions.revokeOtherSessions(token)).toBe(1);
      expect(await sessions.sessionState(other)).toEqual({ linked: true, expiresAt: null });
      expect(await sessions.sessionState(token)).toMatchObject({ activeSessions: 1 });
      // Authenticator setup under RLS: only the operator (schema owner) can create a setup code; the runtime can
      // consume it, enroll, verify, and never forge a new code.
      const setup = await new PostgresRehearsalSession(a, preview).transaction(q => issueSetupCode(q));
      await expect(b(`UPDATE ${preview}.settings SET value=$1 WHERE key='privy_mfa_enroll_v1'`,
        [JSON.stringify({ codeHash: 'a'.repeat(64), expiresAt: Date.now() + 60_000 })])).rejects.toMatchObject({ code: '42501' });
      await expect(b(`INSERT INTO ${preview}.settings(key,value,updated_at) VALUES('privy_mfa_enroll_v1','{}',0)`))
        .rejects.toMatchObject({ code: '42501' });
      const { secret } = await sessions.mfa.beginEnrollment(token, { enrollCode: setup }, '192.0.2.15');
      await sessions.mfa.confirmEnrollment(token, totpAt(base32Decode(secret), Date.now()), '192.0.2.15');
      expect((await sessions.sessionState(token) as { mfa?: { verified: boolean } }).mfa).toEqual({ enrolled: true, verified: true });
      expect((await a(`SELECT action FROM ${preview}.audit_log ORDER BY id DESC LIMIT 1`))[0].action).toBe('auth.mfa.enrolled');
      await sessions.logout(token);
      expect(await sessions.sessionState(token)).toEqual({ linked: true, expiresAt: null });
    } finally {
      await a('ROLLBACK');
      await b('RESET ROLE');
      if (schemaCreated) await a(`DROP SCHEMA ${preview} CASCADE`);
      if (roleCreated) await a(`DROP ROLE ${role}`);
      _setPrivyKeyForTests(null);
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('serializes a Privy login against owner rebinding and revokes the old identity across connections', async () => {
    const app = 'cmtestprivyapp00000000001';
    const owner = { userId: 'did:privy:owner0000000001', linkedAt: 1_800_000_000_000 };
    const successor = { userId: 'did:privy:owner0000000002', linkedAt: owner.linkedAt + 1 };
    const key = await generateKeyPair('ES256');
    vi.stubEnv('MIA_PRIVY_APP_ID', app);
    _setPrivyKeyForTests({ keys: [await exportJWK(key.publicKey)] });
    const oldProof = await new SignJWT({ sid: 'test-privy-session' }).setProtectedHeader({ alg: 'ES256' }).setIssuer('privy.io')
      .setAudience(app).setSubject(owner.userId).setIssuedAt().setExpirationTime('10m').sign(key.privateKey);
    const settings = `"${schema}".settings`;
    const sessionTable = `"${schema}".sessions`;
    const activeRows = `SELECT token_hash FROM ${sessionTable}`;
    let changing = false;
    try {
      await a(`INSERT INTO ${settings}(key,value,updated_at) VALUES('privy_link',$1,$2)`, [JSON.stringify(owner), owner.linkedAt]);
      const first = new PostgresPrivySessions(new PostgresRehearsalSession(a, schema));
      const second = new PostgresPrivySessions(new PostgresRehearsalSession(b, schema));
      const session = await first.signIn(oldProof, 'fixture-owner');
      expect(await second.activeSessionExpiry(session)).toBeGreaterThan(Date.now());

      await a('BEGIN'); changing = true;
      await a(`UPDATE ${settings} SET value=$1, updated_at=$2 WHERE key='privy_link'`, [JSON.stringify(successor), successor.linkedAt]);
      await a(`DELETE FROM ${sessionTable}`); // Canonical rebind revokes all sessions under the same lock.
      let reportLockRequest!: () => void;
      const lockRequested = new Promise<void>(resolve => { reportLockRequest = resolve; });
      const observed: PgQuery = (sql, params) => {
        const result = b(sql, params);
        if (sql.includes("key='privy_link' FOR UPDATE")) reportLockRequest();
        return result;
      };
      const racing = new PostgresPrivySessions(new PostgresRehearsalSession(observed, schema));
      const rejected = expect(racing.signIn(oldProof, 'fixture-owner')).rejects.toMatchObject({ statusCode: 401 });
      await lockRequested;
      await a('COMMIT'); changing = false;

      await rejected;
      expect(await a(activeRows)).toEqual([]);
      expect(await second.activeSessionExpiry(session)).toBeNull();

      await a('BEGIN'); changing = true;
      await a(`UPDATE ${settings} SET value=$1, updated_at=$2 WHERE key='privy_link'`, [JSON.stringify(owner), owner.linkedAt]);
      await a(`DELETE FROM ${sessionTable}`);
      await a('COMMIT'); changing = false;
      expect(await second.activeSessionExpiry(session)).toBeNull();
    } finally {
      if (changing) await a('ROLLBACK');
      await a(`DELETE FROM ${settings} WHERE key='privy_link'`);
      _setPrivyKeyForTests(null);
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('shares Privy login lockouts and the in-flight global budget across PostgreSQL connections', async () => {
    const key = 'privy_auth_throttle_v1';
    const clear = () => a(`DELETE FROM "${schema}".settings WHERE key=$1`, [key]);
    const first = new PostgresRehearsalSession(a, schema);
    const second = new PostgresRehearsalSession(b, schema);
    const layers = [new PostgresPrivySessions(first), new PostgresPrivySessions(second)];
    const client = 'fixture-client-locked';
    vi.stubEnv('MIA_PRIVY_APP_ID', 'cmtestprivyapp00000000001');
    try {
      await clear();
      for (let i = 0; i < authFailurePolicy.perClient; i++)
        await expect(layers[i % layers.length].signIn('invalid', client)).rejects.toMatchObject({ statusCode: 401 });
      await expect(layers[1].signIn('invalid', client)).rejects.toBeInstanceOf(RateLimitError);
      const throttle = await a(`SELECT value FROM "${schema}".settings WHERE key=$1`, [key]);
      expect(throttle[0].value).not.toContain(client);
      await clear();

      async function attempts(db: PostgresRehearsalSession, prefix: string) {
        const allowed: string[] = [];
        let denied = 0;
        for (let i = 0; i <= authFailurePolicy.global / 2; i++) {
          try { allowed.push(await db.transaction(query => reservePrivyAttempt(query, prefix + i))); }
          catch (error) { if (!(error instanceof RateLimitError)) throw error; denied++; }
        }
        return { allowed, denied };
      }
      const [left, right] = await Promise.all([attempts(first, 'a-'), attempts(second, 'b-')]);
      expect(left.allowed.length + right.allowed.length).toBe(authFailurePolicy.global);
      expect(left.denied + right.denied).toBe(2);
      await second.transaction(query => settlePrivyAttempt(query, (left.allowed[0] ?? right.allowed[0])!, 'unavailable'));
      await expect(first.transaction(query => reservePrivyAttempt(query, 'new-client'))).rejects.toBeInstanceOf(RateLimitError);
    } finally { await clear(); vi.unstubAllEnvs(); }
  });

  it('rejects a Privy proof that expires while a second connection holds the audit lock', async () => {
    const app = 'cmtestprivyapp00000000001';
    const owner = { userId: 'did:privy:owner0000000001', linkedAt: 1_800_000_000_000 };
    const key = await generateKeyPair('ES256');
    const issuedAt = Date.now();
    const proof = await new SignJWT({ sid: 'test-privy-session' }).setProtectedHeader({ alg: 'ES256' }).setIssuer('privy.io')
      .setAudience(app).setSubject(owner.userId).setIssuedAt().setExpirationTime(Math.floor(issuedAt / 1000) + 5).sign(key.privateKey);
    const settings = `"${schema}".settings`;
    const audit = `"${schema}".audit_log`;
    const sessions = () => a(`SELECT token_hash FROM "${schema}".sessions ORDER BY token_hash`);
    const before = await sessions();
    const holder = (await a('SELECT pg_backend_pid() AS pid'))[0].pid;
    const waiter = (await b('SELECT pg_backend_pid() AS pid'))[0].pid;
    let holding = false;
    let auditAcquired = false;
    let reportLockRequest!: () => void;
    const lockRequested = new Promise<void>(resolve => { reportLockRequest = resolve; });
    const observed: PgQuery = async (sql, params) => {
      if (sql.includes('clock_timestamp()') && auditAcquired) return [{ now: String(issuedAt + 8_000) }];
      const result = b(sql, params);
      if (sql.startsWith('LOCK TABLE audit_log')) {
        reportLockRequest();
        await result;
        auditAcquired = true;
      }
      return result;
    };
    vi.stubEnv('MIA_PRIVY_APP_ID', app);
    _setPrivyKeyForTests({ keys: [await exportJWK(key.publicKey)] });
    try {
      await a(`INSERT INTO ${settings}(key,value,updated_at) VALUES('privy_link',$1,$2)`, [JSON.stringify(owner), owner.linkedAt]);
      await a('BEGIN'); holding = true;
      await a(`LOCK TABLE ${audit} IN SHARE ROW EXCLUSIVE MODE`);
      const racing = new PostgresPrivySessions(new PostgresRehearsalSession(observed, schema));
      const signIn = racing.signIn(proof, 'fixture-audit-wait').catch((error: unknown) => error);
      try {
        await Promise.race([lockRequested, signIn.then(() => { throw new Error('Sign-in did not reach the audit lock'); })]);
        await vi.waitFor(async () => {
          expect(await a('SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS waiting', [holder, waiter]))
            .toEqual([{ waiting: true }]);
        });
      } finally {
        await a('ROLLBACK'); holding = false;
        expect(await signIn).toMatchObject({ statusCode: 401, message: expect.stringContaining('expired') });
      }
      expect(await sessions()).toEqual(before);
      const events = await a(`SELECT * FROM ${audit} ORDER BY id`);
      expect(events.at(-1)).toMatchObject({ actor: 'anonymous', action: 'auth.login.failed' });
      expect(verifyAuditChain(events).ok).toBe(true);
    } finally {
      if (holding) await a('ROLLBACK');
      await a(`DELETE FROM ${settings} WHERE key IN ('privy_link','privy_auth_throttle_v1')`);
      _setPrivyKeyForTests(null);
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('serializes competing PAPER allocations across two independent connections', async () => {
    const ownerA = new PostgresPaperAllocation(new PostgresRehearsalSession(a, schema));
    const ownerB = new PostgresPaperAllocation(new PostgresRehearsalSession(b, schema));
    const one = { direction: 'WITHDRAW' as const, amount: 80, requestId: 'a0000000-0000-4000-8000-000000000010' };
    const two = { ...one, requestId: 'a0000000-0000-4000-8000-000000000011' };
    const results = await Promise.allSettled([ownerA.change(one), ownerB.change(two)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find(r => r.status === 'rejected');
    expect(String(failed?.reason)).toContain('available paper cash');
    const winner = results[0].status === 'fulfilled' ? one : two;
    expect(await ownerB.change(winner)).toMatchObject({ replayed: true });
    expect(await a(`SELECT SUM(amount_units)::text AS balance FROM "${schema}".ledger_entries`)).toEqual([{ balance: '4345000000' }]);
    expect(verifyAuditChain(await a(`SELECT * FROM "${schema}".audit_log ORDER BY id`)).ok).toBe(true);
    expect(await new PostgresPaperReconciliation(new PostgresRehearsalSession(a, schema)).check())
      .toMatchObject({ ok:true, ledger:{ cash:43.45, unitsMissing:0, unitsDivergence:0 }, fillEvidenceMismatches:0 });
    // Prove the independent read-only repeatable snapshot across actual connections.
    const reader = new PostgresRehearsalSession(a, schema);
    await reader.readSnapshot(async query => {
      const balance = () => query('SELECT SUM(amount_units)::text AS balance FROM ledger_entries');
      expect(await balance()).toEqual([{ balance: '4345000000' }]);
      await ownerB.change({ direction:'DEPOSIT', amount:1, requestId:'a0000000-0000-4000-8000-000000000012' });
      expect(await balance()).toEqual([{ balance: '4345000000' }]);
    });
    expect(await new PostgresPaperReconciliation(reader).check()).toMatchObject({ ok:true, ledger:{ cash:44.45 } });

  });

  it('preserves an imported PAPER allocation cancellation across independent connections', async () => {
    const target = 'mia_rehearsal_cancel_' + randomUUID().replace(/-/g, '').slice(0, 20);
    const dir = mkdtempSync(join(tmpdir(), 'mia-pg-allocation-cancel-'));
    const requestId = 'a0000000-0000-4000-8000-000000000013';
    const newRequestId = 'a0000000-0000-4000-8000-000000000014';
    try {
      freshDb(false);
      ledger(PAPER_ACCOUNT, 'DEPOSIT', 123.45, 'synthetic-cancellation-fixture');
      expect(finalizePaperAllocation(requestId.toUpperCase())).toEqual({ status: 'CANCELLED', requestId });
      const key = Buffer.alloc(32, 51), evidence = Buffer.alloc(32, 52);
      const backup = createBackup({ dir, key, nowTs: 1_800_000_000_000 });
      const stage = join(dir, 'stage');
      stageBackupRestore(join(dir, backup.file), stage, key, evidence);
      expect(await importPostgresSnapshot(stage, target, a)).toMatchObject({
        destinationVerified: true, persisted: true, runtimeActivated: false,
      });

      const sessionA = new PostgresRehearsalSession(a, target);
      const ownerA = new PostgresPaperAllocation(sessionA);
      const ownerB = new PostgresPaperAllocation(new PostgresRehearsalSession(b, target));
      const readState = () => sessionA.readSnapshot(async query => ({
        cash: (await query('SELECT SUM(amount_units)::text AS value FROM ledger_entries WHERE account=$1', [PAPER_ACCOUNT]))[0].value,
        ledger: await query('SELECT * FROM ledger_entries ORDER BY id'),
        audit: await query('SELECT * FROM audit_log ORDER BY id'),
      }));
      const before = await readState();
      expect(before.cash).toBe('12345000000');
      expect(before.audit).toMatchObject([{ actor: 'owner', action: ALLOCATION_CANCEL_ACTION, detail: JSON.stringify({ requestId }) }]);
      const cancelled = await Promise.allSettled([
        ownerA.change({ direction: 'DEPOSIT', amount: 25, requestId }),
        ownerB.change({ direction: 'WITHDRAW', amount: 1, requestId: requestId.toUpperCase() }),
      ]);
      expect(cancelled).toEqual(Array.from({ length: 2 }, () => ({ status: 'rejected', reason: expect.objectContaining({
        statusCode: 409, message: 'This PAPER allocation request was cancelled',
      }) })));
      expect(await readState()).toEqual(before);

      const next = { direction: 'DEPOSIT' as const, amount: 25, requestId: newRequestId };
      const receipt = await ownerB.change(next);
      expect(receipt).toEqual({ ledgerId: `allocation_${newRequestId}`, replayed: false });
      expect(await ownerA.change(next)).toEqual({ ...receipt, replayed: true });
      const after = await readState();
      expect(after.cash).toBe('14845000000');
      expect(after.ledger).toHaveLength(before.ledger.length + 1);
      expect(after.audit).toHaveLength(before.audit.length + 1);
      expect(after.audit[0]).toEqual(before.audit[0]);
      expect(verifyAuditChain(after.audit).ok).toBe(true);
      expect(await new PostgresPaperReconciliation(sessionA).check()).toMatchObject({ ok: true, ledger: { cash: 148.45 } });
    } finally {
      try { await a(`DROP SCHEMA IF EXISTS "${target}" CASCADE`); }
      finally { closeDb(); rmSync(dir, { recursive: true, force: true }); }
    }
  }, 60_000);

  it('serializes independent lease contenders and duplicate dispatch claims, then fences takeover', async () => {
    const sa = new PostgresRehearsalSession(a, schema), sb = new PostgresRehearsalSession(b, schema);
    const leasesA = new PostgresLeases(sa), leasesB = new PostgresLeases(sb);
    const laneA = new PostgresLaneCheckpoints(sa), laneB = new PostgresLaneCheckpoints(sb);
    const [fa, fb] = await Promise.all([
      leasesA.acquireOrRenew('engine', 'invocation-a', 60_000),
      leasesB.acquireOrRenew('engine', 'invocation-b', 60_000),
    ]);
    expect([fa, fb].filter(Boolean)).toHaveLength(1);
    const owner = (fa ?? fb)!;
    const active = fa ? leasesA : leasesB;
    const standby = fa ? leasesB : leasesA;
    const renewed = (await active.renew(owner, 60_000))!;
    expect(renewed).toMatchObject({ epoch: owner.epoch, acquired_at: owner.acquired_at });
    const [one, two] = await Promise.all([laneA.scheduleDue('scan', owner, 60_000), laneB.scheduleDue('scan', owner, 60_000)]);
    expect(one).toEqual(two); expect(one?.attempt).toBe(1);
    const claims = (await Promise.all([
      laneA.claim('scan', owner, 1), laneB.claim('scan', owner, 1),
    ])).filter(x => x !== null);
    expect(claims).toHaveLength(1);
    expect(await laneA.pending(owner)).toEqual([]);
    expect(await active.release(owner)).toBe(true);
    const successor = (await standby.acquireOrRenew('engine', 'new-invocation', 60_000))!;
    expect(successor.epoch).toBe(owner.epoch + 1);
    await expect(laneB.finish(claims[0], 'COMPLETED')).rejects.toThrow(/lease lost/i);
    expect(await active.release(owner)).toBe(false);
    expect(await active.renew(owner, 60_000)).toBeNull();
    const fresh = (await laneA.schedule('scan', successor))!;
    expect(fresh.attempt).toBe(2);
    const next = (await laneB.claim('scan', successor, fresh.attempt))!;
    expect(await laneB.finish(next, 'COMPLETED')).toBe(true);
    expect(await laneA.scheduleDue('scan', successor, 60_000)).toBeNull();
    expect(await laneA.claim('scan', successor, 2)).toBeNull();
    expect(await a(`SELECT attempt::text,interrupted_attempts::text,state FROM "${schema}".brainos_lane_checkpoints`)).toEqual([
      { attempt: '2', interrupted_attempts: '1', state: 'COMPLETED' },
    ]);
    expect(await standby.release(successor)).toBe(true);
  });

  it('serializes takeover and recovery across independent connections; never restores entry authority', async () => {
    const sa = new PostgresRehearsalSession(a, schema), sb = new PostgresRehearsalSession(b, schema);
    const leasesA = new PostgresLeases(sa), leasesB = new PostgresLeases(sb);
    const sessionA = new PostgresDurableSessions(sa), sessionB = new PostgresDurableSessions(sb);
    const former = (await leasesA.acquireOrRenew('engine', 'former-session-owner', 60_000))!;
    await a(`INSERT INTO "${schema}".brainos_sessions(session_id,version,state,environment,mind,lease_holder,
      lease_acquired_at,lease_epoch,fence_epoch,suspend_reason,started_at,updated_at) VALUES
      ('brainos-autopilot',1,'RUNNING','PAPER','SPOT_PAPER',$1,$2,$3,1,'NONE',$2,$2)`,
      [former.holder, former.acquired_at, former.epoch]);
    expect(await leasesA.release(former)).toBe(true);
    const successor = (await leasesB.acquireOrRenew('engine', 'successor-session-owner', 60_000))!;
    await expect(sessionA.recoverAfterTakeover(former)).rejects.toThrow(/lease lost/i);
    const [left, right] = await Promise.all([
      sessionA.recoverAfterTakeover(successor), sessionB.recoverAfterTakeover(successor),
    ]);
    expect(left).toEqual(right);
    expect(left).toMatchObject({state:'ENTRY_SUSPENDED_RISK_HALT', version:3, lease_holder:null,
      lease_epoch:null, suspend_reason:'RECONCILIATION_MISMATCH'});
    expect(await a(`SELECT kind,version::text FROM "${schema}".brainos_session_events ORDER BY version`)).toEqual([
      {kind:'BOOT_RECOVERY_STARTED',version:'2'}, {kind:'BOOT_RECOVERY_LOCKED',version:'3'},
    ]);
    await leasesB.release(successor);
  });
  it('denies unresolved orders in the same consistent rehearsal reconciliation without modifying them', async () => {
    const reconciliation = new PostgresPaperReconciliation(new PostgresRehearsalSession(a, schema));
    expect(await reconciliation.check()).toMatchObject({ ok:true, unresolvedOrders:0, missingProtection:0 });
    const id = 'fixture-unresolved';
    await b(`INSERT INTO "${schema}".orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at)
      VALUES($1,$1,$2,'binance-paper','fixture','BUY','MARKET',1,'SUBMITTED','ENTRY',1,1)`, [id, PAPER_ACCOUNT]);
    try {
      expect(await reconciliation.check()).toMatchObject({ ok:false, ledger:{ok:true}, fillEvidenceMismatches:0, unresolvedOrders:1 });
      expect(await b(`SELECT status FROM "${schema}".orders WHERE id=$1`, [id])).toEqual([{status:'SUBMITTED'}]);
    } finally { await b(`DELETE FROM "${schema}".orders WHERE id=$1`, [id]); }
    expect(await reconciliation.check()).toMatchObject({ ok:true, unresolvedOrders:0, auditIntact:true });
    const tail = (await b(`SELECT id, hash FROM "${schema}".audit_log ORDER BY id DESC LIMIT 1`))[0];
    await b(`UPDATE "${schema}".audit_log SET hash='corrupt-fixture' WHERE id=$1`, [tail.id]);
    try { expect(await reconciliation.check()).toMatchObject({ok:false, auditIntact:false, ledger:{ok:true}}); }
    finally { await b(`UPDATE "${schema}".audit_log SET hash=$1 WHERE id=$2`, [tail.hash, tail.id]); }
    expect(await reconciliation.check()).toMatchObject({ok:true, auditIntact:true});
  });

  it('serializes eight competing exact cash withdrawals on eight real PostgreSQL connections', async () => {
    const clients = Array.from({length:8}, () => new pg.Client({ connectionString:testUrl(), connectionTimeoutMillis:5000, statement_timeout:20000 }));
    try {
      await Promise.all(clients.map(c => c.connect()));
      const pids = await Promise.all(clients.map(async c => (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid));
      expect(new Set(pids).size).toBe(8);
      const balance = async () => BigInt(String((await a(`SELECT SUM(amount_units)::text AS cash FROM "${schema}".ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].cash));
      const before = await balance();
      const amountUnits = (before / 3n / 1_000_000n) * 1_000_000n;
      expect(amountUnits).toBeGreaterThan(0n);
      expect(before / amountUnits).toBe(3n);
      const outcomes = await Promise.allSettled(clients.map(client => {
        const query: PgQuery = async (sql, params = []) => (await client.query(sql, params)).rows;
        return new PostgresPaperAllocation(new PostgresRehearsalSession(query, schema)).change({
          direction:'WITHDRAW', amount:Number(amountUnits)/100_000_000, requestId:randomUUID(),
        });
      }));
      expect(outcomes.filter(r=>r.status==='fulfilled')).toHaveLength(3);
      const denials=outcomes.filter(r=>r.status==='rejected');
      expect(denials).toHaveLength(5);
      for (const denial of denials) expect(String(denial.reason)).toContain('available paper cash');
      expect(await balance()).toBe(before-3n*amountUnits);
      expect(verifyAuditChain(await a(`SELECT * FROM "${schema}".audit_log ORDER BY id`)).ok).toBe(true);
      expect(await new PostgresPaperReconciliation(new PostgresRehearsalSession(a, schema)).check()).toMatchObject({ok:true});
    } finally { await Promise.allSettled(clients.map(c=>c.end())); }
  }, 60_000);

  it('reconciles lost commit acknowledgement exactly once through an independent connection', async () => {
    const independent = new PostgresPaperAllocation(new PostgresRehearsalSession(b, schema));
    await independent.change({direction:'DEPOSIT',amount:10,requestId:randomUUID()});
    const request = {direction:'WITHDRAW' as const,amount:1,requestId:randomUUID()};
    const lostAck: PgQuery = async (sql, params) => {
      const rows = await a(sql, params);
      if (sql === 'COMMIT') throw new Error('injected acknowledgement loss after actual COMMIT');
      return rows;
    };
    const uncertain = new PostgresPaperAllocation(new PostgresRehearsalSession(lostAck, schema));
    await expect(uncertain.change(request)).rejects.toThrow(/outcome unconfirmed/);
    await expect(uncertain.change(request)).rejects.toThrow(/discard this connection/);
    const receipt = await independent.change(request);
    expect(receipt.replayed).toBe(true);
    expect(await b(`SELECT amount_units::text FROM "${schema}".ledger_entries WHERE id=$1`, [receipt.ledgerId]))
      .toEqual([{amount_units:'-100000000'}]);
    expect(await b(`SELECT COUNT(*)::text AS n FROM "${schema}".audit_log WHERE action='bot.allocation' AND detail::jsonb->>'requestId'=$1`, [request.requestId]))
      .toEqual([{n:'1'}]);
    expect(verifyAuditChain(await b(`SELECT * FROM "${schema}".audit_log ORDER BY id`)).ok).toBe(true);
    expect(await new PostgresPaperReconciliation(new PostgresRehearsalSession(b, schema)).check()).toMatchObject({ok:true});
  });

  it('rolls back a lane completion when its locked lease expires while waiting on a domain row', async () => {
    const sa = new PostgresRehearsalSession(a, schema), sb = new PostgresRehearsalSession(b, schema);
    const leasesA = new PostgresLeases(sa), leasesB = new PostgresLeases(sb);
    const lanesA = new PostgresLaneCheckpoints(sa), lanesB = new PostgresLaneCheckpoints(sb);
    // Shorter than the lock timeout, so the lease expires while the completion still waits on the row lock.
    const fence = (await leasesA.acquireOrRenew('engine', 'expiry-owner', 3_000))!;
    const dispatch = (await lanesA.schedule('protection', fence))!;
    const claim = (await lanesA.claim(dispatch.lane, fence, dispatch.attempt))!;
    const pidA = (await a('SELECT pg_backend_pid() AS pid'))[0].pid;
    const pidB = (await b('SELECT pg_backend_pid() AS pid'))[0].pid;

    // Deliberately hold the domain row from an independent connection to simulate
    // a stalled writer. Prove actual PostgreSQL blocking, not just elapsed caller time.
    await b('BEGIN');
    let finish: Promise<PromiseSettledResult<boolean>> | undefined;
    try {
      await b(`SELECT lane FROM "${schema}".brainos_lane_checkpoints WHERE lane=$1 FOR UPDATE`, [claim.lane]);
      finish = lanesA.finish(claim, 'COMPLETED').then(
        value => ({status:'fulfilled',value}), reason => ({status:'rejected',reason}));
      let blocked = false;
      for (let i = 0; i < 80 && !blocked; i++) {
        blocked = (await b('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked', [pidA, pidB]))[0].blocked === true;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(blocked).toBe(true);
      // Wait on the actual database clock until the *locked* fence is expired.
      // The extra millisecond crosses the inclusive end of the lease contract.
      await b(`SELECT pg_sleep(GREATEST(0, ($1::bigint + 1 - floor(extract(epoch FROM clock_timestamp())*1000))/1000.0)::double precision)`,
        [fence.expires_at]);
      expect((await b('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint > $1::bigint AS expired', [fence.expires_at]))[0].expired).toBe(true);
    } finally { await b('ROLLBACK'); }
    const outcome = await finish;
    expect(outcome?.status).toBe('rejected');
    if (!outcome || outcome.status !== 'rejected') throw new Error('Expired completion unexpectedly succeeded');
    expect(String(outcome.reason)).toMatch(/Engine lease lost/);
    expect(await b(`SELECT state,finished_at FROM "${schema}".brainos_lane_checkpoints WHERE lane=$1`, [claim.lane]))
      .toEqual([{state:'RUNNING',finished_at:null}]);
    expect(await leasesA.renew(fence, 60_000)).toBeNull();
    const successor = (await leasesB.acquireOrRenew('engine', 'expiry-successor', 60_000))!;
    expect(successor.epoch).toBe(fence.epoch + 1);
    await expect(lanesA.finish(claim, 'COMPLETED')).rejects.toThrow(/Engine lease lost/);
    const next = (await lanesB.schedule(claim.lane, successor))!;
    expect(next.attempt).toBe(claim.attempt + 1);
    expect(await lanesB.finish((await lanesB.claim(next.lane, successor, next.attempt))!, 'COMPLETED')).toBe(true);
    expect(await b(`SELECT state,interrupted_attempts::text FROM "${schema}".brainos_lane_checkpoints WHERE lane=$1`, [claim.lane]))
      .toEqual([{state:'COMPLETED',interrupted_attempts:'1'}]);
    expect(await leasesB.release(successor)).toBe(true);
  }, 30_000);

  it('preserves one canonical client order identity under competing writes and unresolved reconciliation', async () => {
    const sa = new PostgresRehearsalSession(a, schema), sb = new PostgresRehearsalSession(b, schema);
    const key = 'entry-fixture-duplicate';
    const financialRows = () => a(`SELECT (SELECT count(*)::text FROM "${schema}".fills) AS fills,
      (SELECT count(*)::text FROM "${schema}".positions) AS positions,
      (SELECT count(*)::text FROM "${schema}".ledger_entries) AS ledger`);
    const before = await financialRows();
    // Exercise the actually imported canonical unique constraint, with synthetic
    // fixture rows only. This is not a PostgreSQL order executor or venue adapter.
    const insert = (session: PostgresRehearsalSession, id: string) => session.transaction(query => query(
      `INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at)
       VALUES($1,$2,$3,'binance-paper','fixture','BUY','MARKET',1,'SUBMITTED','ENTRY',1,1) RETURNING id`, [id, key, PAPER_ACCOUNT]));
    try {
      const attempts = await Promise.allSettled([insert(sa, 'order-fixture-a'), insert(sb, 'order-fixture-b')]);
      expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1);
      const rejected = attempts.filter(x => x.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toMatchObject({code:'23505'});
      const rows = () => b(`SELECT id,client_order_id,status,filled_qty FROM "${schema}".orders WHERE client_order_id=$1`, [key]);
      const original = await rows();
      expect(original).toHaveLength(1);
      expect(original[0]).toMatchObject({client_order_id:key,status:'SUBMITTED',filled_qty:0});
      await expect(insert(sb, 'order-fixture-retry')).rejects.toMatchObject({code:'23505'});
      expect(await new PostgresPaperReconciliation(sa).check()).toMatchObject({ok:false,unresolvedOrders:1});
      expect(await rows()).toEqual(original);
      expect(await financialRows()).toEqual(before);
    } finally { await b(`DELETE FROM "${schema}".orders WHERE client_order_id=$1`, [key]); }
    expect(await new PostgresPaperReconciliation(sb).check()).toMatchObject({ok:true,unresolvedOrders:0});
  });

  it.each([
    { limit: 'last PAPER position slot', policy: { maxConcurrentPositions: 1 }, denial: /^LAST_MOMENT_RISK_DENY: MAX_CONCURRENT_POSITIONS / },
    { limit: 'aggregate PAPER open risk', policy: { maxOpenRiskPct: 0.55 }, denial: /^LAST_MOMENT_RISK_DENY: AGGREGATE_OPEN_RISK / },
  ])('serializes the $limit and recovers the exact entry receipt after a lost commit acknowledgement', async ({ policy, denial }) => {
    await withPaperAdmissionFixture(a, testUrl(), policy, async ({ target, observed, readState, requests: [winning, losing] }) => {
      const firstPid = (await a('SELECT pg_backend_pid() AS pid'))[0].pid;
      const contenderPid = (await b('SELECT pg_backend_pid() AS pid'))[0].pid;
      expect(firstPid).not.toBe(contenderPid);
      const sessionA = new PostgresRehearsalSession(a, target), sessionB = new PostgresRehearsalSession(b, target);
      const { fence, at, report: ethReport } = winning;
      const before = await readState();
      let reportLedgerLocked = () => {};
      let releaseLedger = () => {};
      const ledgerLocked = new Promise<void>(resolve => { reportLedgerLocked = resolve; });
      const ledgerRelease = new Promise<void>(resolve => { releaseLedger = resolve; });
      let committedWithoutAck = 0;
      const lostAck: PgQuery = async (sql, params) => {
        const rows = await a(sql, params);
        if (sql === 'LOCK TABLE ledger_entries IN SHARE ROW EXCLUSIVE MODE') {
          reportLedgerLocked();
          await ledgerRelease;
        }
        if (sql === 'COMMIT') {
          committedWithoutAck++;
          throw new Error('injected acknowledgement loss after actual PostgreSQL entry COMMIT');
        }
        return rows;
      };
      const uncertain = new PostgresEntrySettlement(new PostgresRehearsalSession(lostAck, target));
      const firstEntry = uncertain.settle(winning);
      let contender: ReturnType<PostgresEntrySettlement['settle']> | undefined;
      try {
        await Promise.race([ledgerLocked, firstEntry]);
        contender = new PostgresEntrySettlement(sessionB).settle(losing);
        await expect.poll(async () => (await observed('SELECT $1::integer = ANY(pg_blocking_pids($2::integer)) AS blocked',
          [firstPid, contenderPid]))[0].blocked, { timeout: 5_000, interval: 25 }).toBe(true);
        expect(await readState()).toEqual(before);
      } finally {
        releaseLedger();
        await Promise.allSettled([firstEntry, contender]);
      }
      await expect(firstEntry).rejects.toThrow(/outcome unconfirmed/);
      await expect(uncertain.settle(winning)).rejects.toThrow(/discard this connection/);
      expect(committedWithoutAck).toBe(1);
      expect(await contender).toMatchObject({ ok: false, reason: expect.stringMatching(denial) });

      const after = await readState();
      const buy = after.orders.find(o => o.client_order_id === `entry-${ethReport.candidateId}`)!;
      expect(buy).toMatchObject({ status: 'FILLED', side: 'BUY', decision_id: ethReport.id });
      // The entry, its protective stop, and the contender's gate refusal recorded as a REJECTED order (as SQLite records it).
      expect(after.orders).toHaveLength(before.orders.length + 3);
      expect(after.orders.find(o => o.client_order_id === `entry-${losing.report.candidateId}`))
        .toMatchObject({ status: 'REJECTED', reject_reason: expect.stringMatching(denial) });
      expect(after.orders.find(o => o.client_order_id === `stop-${buy.position_id}`)).toMatchObject({
        status: 'ACTIVE', purpose: 'PROTECTIVE_STOP', side: 'SELL', qty: buy.qty,
      });
      expect(after.fills).toHaveLength(before.fills.length + 1);
      expect(after.positions).toHaveLength(before.positions.length + 1);
      expect(after.ledger).toHaveLength(before.ledger.length + 2);
      expect(after.audit).toHaveLength(before.audit.length + 1);
      const fill = after.fills.find(f => f.order_id === buy.id)!;
      expect(after.ledger.filter(row => row.ref === buy.id).map(row => row.kind).sort()).toEqual(['BUY', 'FEE']);
      const costUnits = toUnits(Number(fill.qty) * Number(fill.price)) + toUnits(Number(fill.fee));
      expect(before.cash - after.cash).toBe(BigInt(costUnits));
      expect(await new PostgresPaperReconciliation(sessionB).check()).toMatchObject({
        ok: true, ledger: { ok: true, unitsMissing: 0, unitsDivergence: 0 },
        missingProtection: 0, fillEvidenceMismatches: 0, auditIntact: true,
      });

      const neverPrice = vi.fn(() => { throw new Error('receipt recovery must not price a new fill'); });
      const retry = { ...winning, priceEntry: neverPrice };
      const independent = new PostgresEntrySettlement(sessionB);
      const receipt = {
        ok: true, orderId: buy.id, positionId: buy.position_id, costUnits,
      };
      expect(await independent.settle(retry)).toEqual(receipt);
      expect(await independent.settle({ ...retry, authorization: { ...retry.authorization, expiresAt: at } })).toEqual(receipt);
      expect(await independent.settle({ ...retry, actor: 'owner' })).toMatchObject({ ok: false });
      expect(await independent.settle({ ...retry, report: { ...ethReport, stopLoss: ethReport.stopLoss * 0.99 } })).toMatchObject({ ok: false });
      expect(neverPrice).not.toHaveBeenCalled();
      expect(await readState()).toEqual(after);

      expect(await new PostgresLeases(sessionA).release(fence)).toBe(true);
      const successor = (await new PostgresLeases(sessionB).acquireOrRenew('engine', 'admission-successor', 60_000))!;
      expect(successor.epoch).toBe(fence.epoch + 1);
      await expect(new PostgresEntrySettlement(sessionA).settle(retry)).rejects.toThrow(/Engine lease lost/);
      expect(await readState()).toEqual(after);
    });
  }, 60_000);

  it('recovers the original PAPER entry receipt after a lost acknowledgement and independent exits', async () => {
    await withPaperAdmissionFixture(a, testUrl(), {}, async ({ target, observed, readState, requests: [request] }) => {
      const client = new pg.Client({ connectionString: testUrl(), connectionTimeoutMillis: 5_000, statement_timeout: 20_000 });
      try {
        await client.connect();
        const committedBuy: PgQuery = async (sql, params = []) => (await client.query(sql, params)).rows;
        const backendIds = await Promise.all([committedBuy, a, b, observed].map(async query =>
          (await query('SELECT pg_backend_pid() AS pid'))[0].pid));
        expect(new Set(backendIds).size).toBe(4);

        const before = await readState();
        let unacknowledgedCommits = 0;
        const lostAck: PgQuery = async (sql, params) => {
          const rows = await committedBuy(sql, params);
          if (sql === 'COMMIT') {
            unacknowledgedCommits++;
            throw new Error('injected acknowledgement loss after actual PostgreSQL entry COMMIT');
          }
          return rows;
        };
        const uncertain = new PostgresEntrySettlement(new PostgresRehearsalSession(lostAck, target));
        await expect(uncertain.settle(request)).rejects.toThrow(/outcome unconfirmed/);
        await expect(uncertain.settle(request)).rejects.toThrow(/discard this connection/);
        expect(unacknowledgedCommits).toBe(1);

        const opened = await readState();
        const buy = opened.orders.find(order => order.client_order_id === `entry-${request.report.candidateId}`)!;
        expect(buy).toMatchObject({ side: 'BUY', status: 'FILLED', decision_id: request.report.id });
        const orderId = String(buy.id), positionId = String(buy.position_id);
        const entryFill = opened.fills.find(fill => fill.order_id === orderId)!;
        const entryDebits = opened.ledger.filter(row => row.ref === orderId);
        expect(entryDebits.map(row => row.kind).sort()).toEqual(['BUY', 'FEE']);
        const costUnits = toUnits(Number(entryFill.qty) * Number(entryFill.price)) + toUnits(Number(entryFill.fee));
        expect(before.cash - opened.cash).toBe(BigInt(costUnits));

        const recoverySession = new PostgresRehearsalSession(a, target);
        const recovery = new PostgresEntrySettlement(recoverySession);
        const exits = new PostgresExitSettlement(new PostgresRehearsalSession(b, target));
        const checkpoints = () => observed(`SELECT * FROM "${target}".brainos_lane_checkpoints ORDER BY lane`);
        const initialCheckpoints = await checkpoints();
        expect(initialCheckpoints).toContainEqual(expect.objectContaining({ lane: 'protection', state: 'COMPLETED' }));
        const neverPrice = vi.fn(() => { throw new Error('receipt recovery must not price a new fill'); });
        const retry = {
          ...request, priceEntry: neverPrice, authorization: { ...request.authorization, expiresAt: request.at },
        };
        const { id, stepSize, minQty } = market.instruments.get(request.report.instrumentId)!;
        const steps = [
          { reason: 'TP1', fraction: request.report.takeProfit[0].fraction, mid: request.report.takeProfit[0].price * 1.001, closed: false },
          { reason: 'STOP', fraction: 1, mid: request.report.stopLoss * 0.999, closed: true },
        ];

        let previous = opened;
        for (const { reason, fraction, mid, closed } of steps) {
          const expectedQty = Number(previous.positions.find(position => position.id === positionId)!.qty);
          const at = await postgresClock(observed);
          setBook(id, mid, at);
          const result = await exits.settle({
            positionId, at, expectedQty, wantQty: expectedQty * fraction, reason, feeRate: DEFAULT_POLICY.feeRate,
            fence: request.fence, lot: { stepSize, minQty },
            priceExit(qty, _stopFillBufferPct, dbNow) {
              const book = market.deep.get(id)?.book;
              const fill = bookFreshForExecution(book, dbNow) ? walkBook(book, 'sell', qty) : null;
              return fill?.filledFully ? { price: fill.avgPrice, impactBps: fill.impactBps, basis: 'BOOK' } : null;
            },
          });
          expect(result).toMatchObject({ closed });
          expect(result!.qty).toBeGreaterThan(0);
          const after = await readState();
          const position = after.positions.find(row => row.id === positionId)!;
          expect(position.status).toBe(closed ? 'CLOSED' : 'OPEN');
          expect(position.qty).toBeCloseTo(expectedQty - result!.qty, 10);
          expect(after.orders.find(order => order.client_order_id === `stop-${positionId}`))
            .toMatchObject(closed ? { status: 'CANCELLED' } : { status: 'ACTIVE', qty: position.qty });
          expect(after.orders).toHaveLength(previous.orders.length + 1);
          expect(after.fills).toHaveLength(previous.fills.length + 1);
          expect(after.ledger).toHaveLength(previous.ledger.length + 2);
          expect(after.audit).toHaveLength(previous.audit.length + 1);
          const sell = after.fills.find(fill => fill.id === result!.fillId)!;
          const proceeds = toUnits(Number(sell.qty) * Number(sell.price)) + toUnits(-Number(sell.fee));
          expect(after.cash - previous.cash).toBe(BigInt(proceeds));
          expect(after.fills.find(fill => fill.id === entryFill.id)).toEqual(entryFill);
          expect(after.ledger.filter(row => row.ref === orderId)).toEqual(entryDebits);

          expect(await recovery.settle(retry)).toEqual({ ok: true, orderId, positionId, costUnits });
          expect(neverPrice).not.toHaveBeenCalled();
          expect(await readState()).toEqual(after);
          expect(await checkpoints()).toEqual(initialCheckpoints);
          await verifyExitFixtureClean(recoverySession);
          previous = after;
        }
      } finally { await client.end(); }
    });
  }, 60_000);

  it('rolls back an entry when its PostgreSQL connection dies during COMMIT and recovers on a new connection', async () => {
    await withPaperAdmissionFixture(a, testUrl(), {}, async ({ target, observed, readState, requests: [request] }) => {
      const victim = new pg.Client({ connectionString: testUrl(), connectionTimeoutMillis: 5_000, statement_timeout: 20_000 });
      victim.on('error', () => {});
      try {
        await victim.connect();
        const write: PgQuery = async (sql, params = []) => (await victim.query(sql, params)).rows;
        const [{ pid: victimPid }] = await write('SELECT pg_backend_pid() AS pid');
        const [{ pid: blockerPid }] = await b('SELECT pg_backend_pid() AS pid');
        expect(victimPid).not.toBe(blockerPid);

        // A test-only deferred constraint puts the real server-side COMMIT at a known wait point.
        // The trigger has no financial side effects and runs only in the isolated fixture schema.
        await a(`CREATE FUNCTION "${target}".pause_fixture_commit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            PERFORM pg_catalog.pg_advisory_xact_lock(17004, pg_catalog.hashtext(TG_TABLE_SCHEMA));
            RETURN NEW;
          END;
        $$`);
        await a(`CREATE CONSTRAINT TRIGGER pause_fixture_commit AFTER INSERT ON "${target}".fills
          DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "${target}".pause_fixture_commit()`);

        const before = await readState();
        const interrupted = new PostgresEntrySettlement(new PostgresRehearsalSession(write, target));
        await b('BEGIN');
        const result = Promise.allSettled([b('SELECT pg_advisory_xact_lock(17004, hashtext($1))', [target])
          .then(() => interrupted.settle(request))]);
        try {
          await expect.poll(async () => (await observed(`SELECT query, wait_event_type,
              $2::integer = ANY(pg_blocking_pids(pid)) AS blocked FROM pg_stat_activity WHERE pid = $1`,
            [victimPid, blockerPid]))[0], { timeout: 5_000, interval: 25 })
            .toMatchObject({ query: 'COMMIT', wait_event_type: 'Lock', blocked: true });
          expect(await readState()).toEqual(before);
          expect(await observed('SELECT pg_terminate_backend($1::integer, 5000::bigint) AS terminated', [victimPid]))
            .toEqual([{ terminated: true }]);
        } finally {
          await b('ROLLBACK');
          await result;
        }
        expect(await result).toEqual([{ status: 'rejected', reason: expect.objectContaining({
          message: expect.stringMatching(/transaction outcome unconfirmed/),
        }) }]);
        await expect(interrupted.settle(request)).rejects.toThrow(/discard this connection/);
        expect(await readState()).toEqual(before);

        const recoveredSession = new PostgresRehearsalSession(b, target);
        await verifyExitFixtureClean(recoveredSession);
        const recovered = new PostgresEntrySettlement(recoveredSession);
        const receipt = await recovered.settle(request);
        expect(receipt).toMatchObject({ ok: true });
        if (!receipt.ok) throw new Error(receipt.reason);
        const after = await readState();
        expect(after.orders).toHaveLength(before.orders.length + 2);
        expect(after.orders.find(order => order.id === receipt.orderId)).toMatchObject({ status: 'FILLED', side: 'BUY' });
        const fill = after.fills.find(item => item.order_id === receipt.orderId)!;
        expect(after.orders.find(order => order.client_order_id === `stop-${receipt.positionId}`))
          .toMatchObject({ status: 'ACTIVE', side: 'SELL', qty: fill.qty });
        expect(after.fills).toHaveLength(before.fills.length + 1);
        expect(after.positions).toHaveLength(before.positions.length + 1);
        expect(after.ledger).toHaveLength(before.ledger.length + 2);
        expect(after.audit).toHaveLength(before.audit.length + 1);
        expect(after.ledger.filter(row => row.ref === receipt.orderId).map(row => [row.kind, String(row.amount_units)]).sort()).toEqual([
          ['BUY', String(toUnits(-Number(fill.qty) * Number(fill.price)))], ['FEE', String(toUnits(-Number(fill.fee)))],
        ]);
        expect(before.cash - after.cash).toBe(BigInt(receipt.costUnits));
        const noRepricing = vi.fn(() => { throw new Error('A recovered receipt must not price another fill'); });
        const replay = new PostgresEntrySettlement(new PostgresRehearsalSession(a, target));
        expect(await replay.settle({ ...request, priceEntry: noRepricing })).toEqual(receipt);
        expect(noRepricing).not.toHaveBeenCalled();
        expect(await readState()).toEqual(after);
        await verifyExitFixtureClean(recoveredSession);
      } finally { await victim.end(); }
    });
  }, 60_000);

  it.each([
    { expiring: 'authority', reason: 'ENTRY_AUTHORITY_EXPIRED_DURING_SETTLEMENT' },
    { expiring: 'the executable book', reason: 'ENTRY_BOOK_EXPIRED_DURING_SETTLEMENT' },
  ])('rolls back all staged PAPER entry records when $expiring expires at the commit boundary', async ({ expiring, reason }) => {
    await withPaperAdmissionFixture(a, testUrl(), {}, async ({ target, observed, readState, requests: [request] }) => {
      const before = await readState();
      const at = await postgresClock(observed);
      const expiresAt = at + 1_500;
      const expiringRequest = { ...request, at };
      const refreshFixtureBook = expiring === 'the executable book'
        ? stageExpiringFixtureBook(request.report.instrumentId, at, expiresAt)
        : undefined;
      if (refreshFixtureBook) {
        expect(expiringRequest.authorization.expiresAt).toBeGreaterThan(expiresAt);
        expect(Date.parse(expiringRequest.report.consensus.expiresAt)).toBeGreaterThan(expiresAt);
      } else {
        expiringRequest.authorization = { ...request.authorization, expiresAt };
      }
      let staged: Awaited<ReturnType<typeof readState>> | undefined;
      const waitForExpiry: PgQuery = async (sql, params) => {
        const rows = await a(sql, params);
        if (sql.startsWith('INSERT INTO audit_log') && params?.[2] === 'fill.recorded.v1') {
          staged = await readState(a);
          expect(await readState()).toEqual(before);
          await expect.poll(() => postgresClock(observed), { timeout: 5_000, interval: 25 }).toBeGreaterThan(expiresAt);
          if (refreshFixtureBook) {
            // A later book cannot extend the lifetime of the exact quote used for the staged fill.
            refreshFixtureBook(await postgresClock(observed));
          }
        }
        return rows;
      };
      const interrupted = new PostgresEntrySettlement(new PostgresRehearsalSession(waitForExpiry, target));
      await expect(interrupted.settle(expiringRequest)).rejects.toThrow(reason);
      expect(staged?.orders).toHaveLength(before.orders.length + 2);
      expect(staged?.fills).toHaveLength(before.fills.length + 1);
      expect(staged?.positions).toHaveLength(before.positions.length + 1);
      expect(staged?.ledger).toHaveLength(before.ledger.length + 2);
      expect(staged?.audit).toHaveLength(before.audit.length + 1);
      expect(staged?.cash).toBeLessThan(before.cash);
      expect(await readState()).toEqual(before);
    });
  }, 60_000);

  it('does not replay a consumed lane dispatch after a lost commit acknowledgement', async () => {
    const sa = new PostgresRehearsalSession(a, schema), sb = new PostgresRehearsalSession(b, schema);
    const leasesA = new PostgresLeases(sa), leasesB = new PostgresLeases(sb);
    const lanesA = new PostgresLaneCheckpoints(sa), lanesB = new PostgresLaneCheckpoints(sb);
    const fence = (await leasesA.acquireOrRenew('engine', 'claim-owner', 60_000))!;
    const initial = (await lanesA.schedule('research', fence))!;
    const client = new pg.Client({connectionString:testUrl(),connectionTimeoutMillis:5000,statement_timeout:20000});
    try {
      await client.connect();
      let commits = 0;
      const lostAck: PgQuery = async (sql, params = []) => {
        const rows = (await client.query(sql, params)).rows;
        if (sql === 'COMMIT') { commits++; throw new Error('injected acknowledgement loss after actual COMMIT'); }
        return rows;
      };
      const uncertain = new PostgresLaneCheckpoints(new PostgresRehearsalSession(lostAck, schema));
      await expect(uncertain.claim(initial.lane, fence, initial.attempt)).rejects.toThrow(/outcome unconfirmed/);
      await expect(uncertain.claim(initial.lane, fence, initial.attempt)).rejects.toThrow(/discard this connection/);
      expect(commits).toBe(1);
      // Independent connection confirms the token was consumed and the exact
      // attempt persisted. Never reconstruct a claim that was not acknowledged.
      expect(await lanesB.pending(fence)).toEqual([]);
      expect(await lanesB.claim(initial.lane, fence, initial.attempt)).toBeNull();
      expect(await b(`SELECT attempt::text,state FROM "${schema}".brainos_lane_checkpoints WHERE lane=$1`, [initial.lane]))
        .toEqual([{attempt:String(initial.attempt),state:'RUNNING'}]);
      expect(await leasesA.release(fence)).toBe(true);
      const successor = (await leasesB.acquireOrRenew('engine', 'claim-successor', 60_000))!;
      expect(successor.epoch).toBe(fence.epoch + 1);
      await expect(lanesA.claim(initial.lane, fence, initial.attempt)).rejects.toThrow(/Engine lease lost/);
      const next = (await lanesB.schedule(initial.lane, successor))!;
      expect(next.attempt).toBe(initial.attempt + 1);
      expect(await lanesB.finish((await lanesB.claim(next.lane, successor, next.attempt))!, 'COMPLETED')).toBe(true);
      expect(await b(`SELECT state,interrupted_attempts::text FROM "${schema}".brainos_lane_checkpoints WHERE lane=$1`, [next.lane]))
        .toEqual([{state:'COMPLETED',interrupted_attempts:'1'}]);
      expect(await leasesB.release(successor)).toBe(true);
    } finally { await client.end(); }
  });

  // Reuse the incumbent OMS fixture and encrypted migration for each independent
  // exit rehearsal. No hand-authored financial rows or replacement writer.
  async function importExitFixture(target: string, fixtureDir: string, query: PgQuery) {
    freshDb();
    market.reset();
    const {inst, last} = seedInstrument('ETHUSDT', {seed: 5});
    acceptPolicy('owner', DEFAULT_POLICY);
    updateControl('owner', {mode:'PAPER'});
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000, 'synthetic-exit-fixture');
    const report: DecisionReport = {
      createdAt: new Date().toISOString(), id: 'dec-pg-exit-fixture', candidateId: 'cand-pg-exit-fixture',
      traceId: 'tr-pg-exit-fixture', asset: inst.base, instrumentId: inst.id, market: 'crypto', venue: 'binance',
      strategy: {id:'trend_pullback',version:'1.0.0'}, regime: 'TREND_UP', direction: 'LONG',
      reason:'synthetic exit fault fixture',supportingEvidence:[],opposingEvidence:[],
      entryCondition:'fixture',invalidation:'fixture',
      entryRef: last, stopLoss: last * 0.97,
      takeProfit: [{price:last*1.045,fraction:0.5,r:1.5},{price:last*1.09,fraction:0.5,r:3}],
      consensus: {id:'q',state:'STRONG_CONSENSUS',support:0.7,opposition:0.1,expiresAt:new Date(Date.now()+60_000).toISOString()},
      decision: 'PAPER_TRADE', opportunity: {score:70,version:'v',factors:[],missing:[]},
      risk:null,positionSize:null,expectedCosts:{feesUsd:null,spreadBps:null,slippageBps:null,costR:null,funding:'N/A (spot)'},
      riskAssessment:[],missingInformation:[],dataFreshness:{quoteAgeMs:0,candleAgeMs:0,bookAgeMs:0,status:'fixture'},
      finalDecision:'ENTER',steps:[],indicators:[],disclaimer:'Synthetic fixture — not market evidence',
    };
    const entry = submitFixtureEntry(report, 'bot');
    expect(entry).toMatchObject({ok:true});
    const position = openPositions()[0];
    expect(position?.qty).toBeGreaterThan(4 * inst.stepSize);
    const key = Buffer.alloc(32, 41), evidence = Buffer.alloc(32, 43);
    const backup = createBackup({dir:fixtureDir,key,nowTs:Date.now()});
    const stage = join(fixtureDir,'stage');
    stageBackupRestore(join(fixtureDir,backup.file),stage,key,evidence);
    expect(await importPostgresSnapshot(stage,target,query)).toMatchObject({destinationVerified:true,persisted:true,runtimeActivated:false});
    return {inst, last, position};
  }

  async function readExitFixtureState(target: string, query: PgQuery) {
    return {
      orders:await query(`SELECT * FROM "${target}".orders ORDER BY id`),
      fills:await query(`SELECT * FROM "${target}".fills ORDER BY id`),
      positions:await query(`SELECT * FROM "${target}".positions ORDER BY id`),
      ledger:await query(`SELECT * FROM "${target}".ledger_entries ORDER BY id`),
      audit:await query(`SELECT * FROM "${target}".audit_log ORDER BY id`),
      cash:BigInt(String((await query(`SELECT SUM(amount_units)::text AS balance FROM "${target}".ledger_entries WHERE account=$1`,[PAPER_ACCOUNT]))[0].balance)),
    };
  }

  async function verifyExitFixtureClean(session: PostgresRehearsalSession) {
    expect(await new PostgresPaperReconciliation(session).check()).toMatchObject({
      ok:true, unresolvedOrders:0, missingProtection:0, fillEvidenceMismatches:0,
      auditIntact:true, ledger:{ok:true,unitsMissing:0,unitsDivergence:0},
    });
  }

  it('rolls back a killed exit writer and reconciles a committed partial exit across independent connections', async () => {
    // TITAN T07/T40: exercise the actual F1 exit unit of work, not an invented
    // ledger table or a stub transaction. Isolate this fixture from other cases.
    const target = 'mia_rehearsal_exit_' + randomUUID().replace(/-/g, '').slice(0, 20);
    const fixtureDir = mkdtempSync(join(tmpdir(), 'mia-pg-exit-fault-'));
    const victim = new pg.Client({ connectionString: testUrl(), connectionTimeoutMillis: 5_000, statement_timeout: 20_000 });
    const ackClient = new pg.Client({ connectionString: testUrl(), connectionTimeoutMillis: 5_000, statement_timeout: 20_000 });
    // Terminating an idle backend inside an open transaction emits an error on
    // node-postgres. Consume only that victim's expected disconnection event.
    victim.on('error', () => {});
    try {
      const {inst, position} = await importExitFixture(target, fixtureDir, a);
      // Explicit synthetic BOOK evidence, priced by the canonical depth walk.
      // This tests settlement, not real-market freshness or venue qualification.
      const book = market.deep.get(inst.id)?.book;
      const priceExit: PostgresExitRequest['priceExit'] = qty => {
        const fill = walkBook(book, 'sell', qty);
        return fill?.filledFully ? {price:fill.avgPrice,impactBps:fill.impactBps,basis:'BOOK'} : null;
      };

      const sa = new PostgresRehearsalSession(a,target), sb = new PostgresRehearsalSession(b,target);
      const leasesA = new PostgresLeases(sa), leasesB = new PostgresLeases(sb);
      const readState = (query: PgQuery) => readExitFixtureState(target,query);
      const verifyClean = () => verifyExitFixtureClean(sb);
      const fence = (await leasesA.acquireOrRenew('engine','titan-exit-writer',60_000))!;
      const before = await readState(b);
      await verifyClean();
      const at = async () => Number((await b('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text AS now'))[0].now);
      const request: PostgresExitRequest = {
        positionId:position.id,expectedQty:position.qty,wantQty:position.qty/2,
        reason:'TP1',feeRate:DEFAULT_POLICY.feeRate,fence,lot:{stepSize:inst.stepSize,minQty:inst.minQty},
        at:await at(),priceExit,
      };

      await victim.connect();
      const victimPid = (await victim.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      expect(victimPid).not.toBe((await b('SELECT pg_backend_pid() AS pid'))[0].pid);
      const victimQuery: PgQuery = async (sql,params=[]) => (await victim.query(sql,params)).rows;
      let uncommitted: Awaited<ReturnType<typeof readState>> | undefined;
      let observerBeforeKill: Awaited<ReturnType<typeof readState>> | undefined;
      let terminated = false;
      const killBeforeCommit: PgQuery = async (sql,params=[]) => {
        if (sql === 'COMMIT') {
          // Prove the canonical mutations occurred, were not externally visible,
          // and then terminate the real backend BEFORE sending COMMIT.
          uncommitted = await readState(victimQuery);
          observerBeforeKill = await readState(b);
          terminated = (await b('SELECT pg_terminate_backend($1::integer,5000::bigint) AS terminated',[victimPid]))[0].terminated === true;
        }
        return victimQuery(sql,params);
      };
      const killed = new PostgresExitSettlement(new PostgresRehearsalSession(killBeforeCommit,target));
      await expect(killed.settle(request)).rejects.toThrow(/outcome unconfirmed/);
      expect(terminated).toBe(true);
      expect(uncommitted?.orders).toHaveLength(before.orders.length+1);
      expect(uncommitted?.fills).toHaveLength(before.fills.length+1);
      expect(uncommitted?.ledger).toHaveLength(before.ledger.length+2);
      expect(uncommitted?.audit).toHaveLength(before.audit.length+1);
      expect(uncommitted?.positions[0].qty).not.toBe(position.qty);
      expect(observerBeforeKill).toEqual(before);
      await expect(killed.settle(request)).rejects.toThrow(/discard this connection/);
      expect(await readState(b)).toEqual(before);
      await verifyClean();

      // Separate failure: actually commit on the independent connection, then
      // suppress the acknowledgement in the test adapter. Do not describe this
      // injected lost ACK as a real network interruption during COMMIT.
      await ackClient.connect();
      const ackPid = (await ackClient.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      expect(ackPid).not.toBe(victimPid);
      expect(ackPid).not.toBe((await b('SELECT pg_backend_pid() AS pid'))[0].pid);
      let commits=0;
      const lostAck: PgQuery = async (sql,params=[]) => {
        const rows=(await ackClient.query(sql,params)).rows;
        if (sql==='COMMIT') { commits++; throw new Error('injected lost acknowledgement after real PostgreSQL COMMIT'); }
        return rows;
      };
      const uncertain = new PostgresExitSettlement(new PostgresRehearsalSession(lostAck,target));
      const retry = {...request,at:await at()};
      await expect(uncertain.settle(retry)).rejects.toThrow(/outcome unconfirmed/);
      await expect(uncertain.settle(retry)).rejects.toThrow(/discard this connection/);
      expect(commits).toBe(1);
      const partial = await readState(b);
      const remaining = Number(partial.positions[0].qty);
      expect(remaining).toBeGreaterThan(0);
      expect(remaining).toBeLessThan(position.qty);
      expect(partial.positions[0].status).toBe('OPEN');
      expect(partial.orders.find(o=>o.client_order_id===`stop-${position.id}`)).toMatchObject({status:'ACTIVE',qty:remaining});
      expect(partial.orders).toHaveLength(before.orders.length+1);
      expect(partial.fills).toHaveLength(before.fills.length+1);
      expect(partial.ledger).toHaveLength(before.ledger.length+2);
      expect(partial.audit).toHaveLength(before.audit.length+1);
      const exitOrder = partial.orders.find(o=>o.client_order_id===`exit-${position.id}-1`);
      const exitFill = partial.fills.find(f=>f.order_id===exitOrder?.id);
      expect(exitFill).toBeDefined();
      expect(partial.cash-before.cash).toBe(BigInt(toUnits(Number(exitFill!.qty)*Number(exitFill!.price)))+BigInt(toUnits(-Number(exitFill!.fee))));
      await verifyClean();
      expect(await new PostgresExitSettlement(sa).settle({...retry,at:await at()})).toBeNull();
      expect(await readState(b)).toEqual(partial);

      // A takeover cannot replay the old lease, even with the current quantity.
      expect(await leasesA.release(fence)).toBe(true);
      const successor = (await leasesB.acquireOrRenew('engine','titan-exit-successor',60_000))!;
      expect(successor.epoch).toBe(fence.epoch+1);
      const close = {...retry,expectedQty:remaining,wantQty:remaining,reason:'MANUAL',at:await at()};
      await expect(new PostgresExitSettlement(sa).settle(close)).rejects.toThrow(/Engine lease lost/);
      expect(await readState(b)).toEqual(partial);
      expect(await new PostgresExitSettlement(sb).settle({...close,fence:successor,at:await at()})).toMatchObject({closed:true,qty:remaining});
      const closed=await readState(b);
      expect(closed.positions[0]).toMatchObject({status:'CLOSED',qty:0});
      expect(closed.orders.find(o=>o.client_order_id===`stop-${position.id}`)).toMatchObject({status:'CANCELLED'});
      expect(closed.orders.map(o=>o.client_order_id).filter(id=>String(id).startsWith('exit-')).sort())
        .toEqual([`exit-${position.id}-1`,`exit-${position.id}-2`]);
      expect(closed.fills).toHaveLength(before.fills.length+2);
      expect(closed.ledger).toHaveLength(before.ledger.length+4);
      expect(closed.audit).toHaveLength(before.audit.length+2);
      await verifyClean();
      expect(await leasesB.release(successor)).toBe(true);
    } finally {
      await Promise.allSettled([victim.end(),ackClient.end()]);
      try { await a(`DROP SCHEMA IF EXISTS "${target}" CASCADE`); }
      finally { closeDb(); market.reset(); rmSync(fixtureDir,{recursive:true,force:true}); }
    }
  }, 60_000);

  it('settles one partial exit under twelve competing real PostgreSQL writers', async () => {
    // QN01/QN02/QN12 + TITAN T40: same canonical exit, stale observed quantity
    // for every contender. Exercise real independent connections and observed
    // lock contention, not a mutex mock, fixture-only order, or live venue.
    const target = 'mia_rehearsal_exit_' + randomUUID().replace(/-/g, '').slice(0, 20);
    const fixtureDir = mkdtempSync(join(tmpdir(), 'mia-pg-exit-race-'));
    const clients = Array.from({length:12}, () => new pg.Client({
      connectionString:testUrl(), connectionTimeoutMillis:5_000, statement_timeout:20_000,
    }));
    try {
      const {inst, last, position} = await importExitFixture(target, fixtureDir, a);
      await Promise.all(clients.map(client => client.connect()));
      const pids = await Promise.all(clients.map(async client =>
        Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)));
      expect(new Set(pids).size).toBe(12);
      const observerPids = [
        Number((await a('SELECT pg_backend_pid() AS pid'))[0].pid),
        Number((await b('SELECT pg_backend_pid() AS pid'))[0].pid),
      ];
      expect(pids.some(pid => observerPids.includes(pid))).toBe(false);

      const leases = new PostgresLeases(new PostgresRehearsalSession(a,target));
      const fence = (await leases.acquireOrRenew('engine','qn-exit-race',60_000))!;
      const readState = () => readExitFixtureState(target,b);
      const verifyClean = () => verifyExitFixtureClean(new PostgresRehearsalSession(b,target));
      await verifyClean();
      const before = await readState();
      const at = Number((await b('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text AS now'))[0].now);
      // Fixture-only book anchored to the database clock. It is depth-walked,
      // not substituted with a ticker or represented as prospective evidence.
      setBook(inst.id,last,at);
      const book = market.deep.get(inst.id)?.book;
      let priceCalls = 0;
      const request: PostgresExitRequest = {
        positionId:position.id, expectedQty:position.qty, wantQty:position.qty/2,
        reason:'TP1', feeRate:DEFAULT_POLICY.feeRate, fence,
        lot:{stepSize:inst.stepSize,minQty:inst.minQty}, at,
        priceExit:(qty,_buffer,dbNow) => {
          priceCalls++;
          if (!bookFreshForExecution(book,dbNow)) return null;
          const fill = walkBook(book,'sell',qty);
          return fill?.filledFully ? {price:fill.avgPrice,impactBps:fill.impactBps,basis:'BOOK'} : null;
        },
      };
      const writers = clients.map(client => {
        const query: PgQuery = async (sql,params=[]) => (await client.query(sql,params)).rows;
        return new PostgresExitSettlement(new PostgresRehearsalSession(query,target));
      });

      // Hold the actual *first* canonical fence lock before launching all 12
      // writers, then prove each backend is waiting before releasing it.
      await a('BEGIN');
      let attempts: Promise<PromiseSettledResult<Awaited<ReturnType<PostgresExitSettlement['settle']>>>[]> | undefined;
      try {
        await a(`SELECT epoch FROM "${target}".runtime_lease_epochs WHERE name=$1 FOR UPDATE`,[fence.name]);
        attempts = Promise.allSettled(writers.map(writer => writer.settle(request)));
        let blocked = 0;
        for (let i=0; i<80 && blocked!==12; i++) {
          blocked = Number((await b(`SELECT count(*)::text AS n FROM unnest($1::integer[]) AS worker(pid)
            WHERE cardinality(pg_blocking_pids(worker.pid)) > 0`,[pids]))[0].n);
          if (blocked!==12) await new Promise(resolve => setTimeout(resolve,25));
        }
        expect(blocked).toBe(12);
        expect(await readState()).toEqual(before);
        expect(priceCalls).toBe(0);
      } finally {
        await a('ROLLBACK');
        if (attempts) await attempts;
      }
      const outcomes = await attempts!;
      const fulfilled = outcomes.flatMap(outcome => outcome.status==='fulfilled' ? [outcome.value] : []);
      expect(fulfilled).toHaveLength(12);
      expect(fulfilled.filter(value=>value===null)).toHaveLength(11);
      const [winner] = fulfilled.filter(value=>value!==null);
      expect(winner).toMatchObject({closed:false});
      expect(winner!.qty).toBeGreaterThan(0);
      expect(winner!.qty).toBeLessThan(position.qty);
      expect(priceCalls).toBe(1);

      const after = await readState();
      expect(after.orders).toHaveLength(before.orders.length+1);
      expect(after.fills).toHaveLength(before.fills.length+1);
      expect(after.ledger).toHaveLength(before.ledger.length+2);
      expect(after.audit).toHaveLength(before.audit.length+1);
      expect(after.positions).toHaveLength(before.positions.length);
      const remaining = Number(after.positions.find(row=>row.id===position.id)?.qty);
      expect(remaining).toBeCloseTo(position.qty-winner!.qty,10);
      expect(remaining).toBeGreaterThan(0);
      expect(after.positions.find(row=>row.id===position.id)).toMatchObject({status:'OPEN'});
      expect(after.orders.find(row=>row.client_order_id===`stop-${position.id}`)).toMatchObject({status:'ACTIVE',qty:remaining});
      const exitOrders = after.orders.filter(row=>String(row.client_order_id).startsWith(`exit-${position.id}-`));
      expect(exitOrders).toHaveLength(1);
      expect(exitOrders[0]).toMatchObject({client_order_id:`exit-${position.id}-1`,id:winner!.orderId,status:'FILLED',
        qty:winner!.qty,filled_qty:winner!.qty});
      const fills = after.fills.filter(row=>row.order_id===winner!.orderId);
      expect(fills).toHaveLength(1);
      expect(fills[0]).toMatchObject({id:winner!.fillId,qty:winner!.qty,price:winner!.price});
      const ledgerRows = after.ledger.filter(row=>row.ref===winner!.orderId);
      const sellUnits = BigInt(toUnits(Number(fills[0].qty)*Number(fills[0].price)));
      const feeUnits = BigInt(toUnits(-Number(fills[0].fee)));
      expect(ledgerRows.map(row=>({kind:row.kind,units:String(row.amount_units)})).sort((left,right)=>
        String(left.kind).localeCompare(String(right.kind)))).toEqual([
        {kind:'FEE',units:String(feeUnits)},{kind:'SELL',units:String(sellUnits)},
      ]);
      expect(after.cash-before.cash).toBe(sellUnits+feeUnits);
      expect(verifyAuditChain(after.audit).ok).toBe(true);
      await verifyClean();

      // Retrying the same observed state after settlement is a no-op. A stale
      // lease also cannot mutate the remaining quantity after a real takeover.
      expect(await writers[0].settle(request)).toBeNull();
      expect(await leases.release(fence)).toBe(true);
      const successor = (await leases.acquireOrRenew('engine','qn-exit-race-successor',60_000))!;
      expect(successor.epoch).toBe(fence.epoch+1);
      await expect(writers[1].settle({...request,expectedQty:remaining,wantQty:remaining})).rejects.toThrow(/Engine lease lost/);
      expect(await readState()).toEqual(after);
      expect(priceCalls).toBe(1);
      expect(await leases.release(successor)).toBe(true);
      await verifyClean();
    } finally {
      await Promise.allSettled(clients.map(client=>client.end()));
      try { await a(`DROP SCHEMA IF EXISTS "${target}" CASCADE`); }
      finally { closeDb(); market.reset(); rmSync(fixtureDir,{recursive:true,force:true}); }
    }
  }, 60_000);

  it('fails the account protection read closed on a lock wait, then reads normally once the lock is gone', async () => {
    const reader = new PostgresRehearsalSession(b, schema);
    await a('BEGIN');
    try {
      await a(`LOCK TABLE "${schema}".positions IN ACCESS EXCLUSIVE MODE`);
      const started = Date.now();
      await expect(readAccountProtectionPostgres(reader, { account: PAPER_ACCOUNT })).rejects.toThrow(/statement timeout/);
      expect(Date.now() - started).toBeLessThan(RISK_READ_TIMEOUT_MS + 5_000);
    } finally { await a('ROLLBACK'); }
    // The failed read rolled back cleanly: the same connection serves the next read, with integer counts and text ids.
    const facts = await readAccountProtectionPostgres(reader, { account: PAPER_ACCOUNT });
    expect(Number.isSafeInteger(facts.unreconciledOrders)).toBe(true);
    expect(facts.unprotectedPositionIds.every(id => typeof id === 'string')).toBe(true);
    expect((await b('SHOW statement_timeout'))[0].statement_timeout).toBe('20s');
  }, 30_000);
  it('denies a gate evaluation that cannot read a blocked snapshot within the timeout', async () => {
    const reader = new PostgresRehearsalSession(b, schema);
    const proposal = { instrumentId: 'crypto:binance:ETHUSDT', strategyId: 'trend_pullback', side: 'buy' as const, entryPrice: 100, stopPrice: 97,
      idempotencyKey: 'k-blocked', traceId: 't-blocked' };
    await a('BEGIN');
    try {
      await a(`LOCK TABLE "${schema}".positions IN ACCESS EXCLUSIVE MODE`);
      const started = Date.now();
      const decision = await readRiskPostgres(reader, proposal, Date.now(), { storage: storageStatus });
      expect(decision.decision).toBe('DENY');
      expect(decision.reasonCodes.join()).toMatch(/RISK_ENGINE_EXCEPTION|POLICY_NOT_ACCEPTED/);
      expect(Date.now() - started).toBeLessThan(RISK_READ_TIMEOUT_MS + 5_000);
    } finally { await a('ROLLBACK'); }
    // The connection is still usable for the next evaluation.
    expect((await readRiskPostgres(reader, proposal, Date.now(), { storage: storageStatus })).decision).toBe('DENY');
  }, 30_000);
  it('cancels a blocked consensus commit at its 250 ms budget, rolls it back and returns no receipt', async () => {
    const committer = new PostgresRehearsalSession(b, schema);
    const baseline = (await b('SHOW statement_timeout'))[0].statement_timeout;
    const record = { schema_version: '1.0', consensus_id: `qci_blocked_${Date.now()}`, candidate_id: 'cand_blocked', event_id: 'evt-blocked',
      instrument_id: 'binance:spot:ETHUSDT', strategy_id: 'trend_pullback', strategy_version: '1.0.0', trace_id: 'tr-blocked', state: 'STRONG_CONSENSUS',
      reason_codes: ['BLOCKED'], created_at: new Date(Date.now() - 1_000).toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(), analysis_ms: 1,
      method: { id: 'domain-capped-weighted-v4', support_threshold: 0.5, max_opposition: 0.25, min_response_ratio: 0.6, calibration: 'NOT_CALIBRATED' },
      workers: { eligible: 0, responding: 0, abstaining: 0, failed: 0, quarantined: 0, rejected_packets: 0 }, domains: [], dependency_groups: 0,
      weighted_support: 0.7, weighted_opposition: 0.1, vetoes: [], challenge: [], missing_inputs: [], coordinator_version: 'blocked-test' } as ConsensusRecord;
    await a('BEGIN');
    try {
      await a(`LOCK TABLE "${schema}".consensus_records IN ACCESS EXCLUSIVE MODE`);
      const started = Date.now();
      await expect(commitPostgresConsensus(committer, record, [])).rejects.toThrow('QCI_EVIDENCE_NOT_DURABLY_COMMITTED');
      // The statement timeout (250 ms), not the 5 s lock timeout, ended the wait.
      expect(Date.now() - started).toBeLessThan(POSTGRES_LOCK_TIMEOUT_MS);
    } finally { await a('ROLLBACK'); }
    expect(await b(`SELECT 1 FROM "${schema}".consensus_records WHERE id=$1`, [record.consensus_id])).toHaveLength(0);
    expect((await b('SHOW statement_timeout'))[0].statement_timeout).toBe(baseline);
    // Unblocked, the same connection commits on time and the receipt verifies.
    const receipt = await commitPostgresConsensus(committer, record, []);
    expect(await postgresCommittedConsensus(async (sql, params) => b(sql.replace(/consensus_records/, `"${schema}".consensus_records`), params),
      record.consensus_id, Date.now(), receipt)).not.toBeNull();
  }, 30_000);
  it('fails a write unit closed when it cannot take a lock within the lock timeout', async () => {
    const writer = new PostgresRehearsalSession(b, schema);
    await a('BEGIN');
    try {
      await a(`LOCK TABLE "${schema}".ledger_entries IN SHARE ROW EXCLUSIVE MODE`);
      const started = Date.now();
      await expect(writer.transaction(query => lockFinancialTables(query))).rejects.toThrow(/lock timeout/);
      expect(Date.now() - started).toBeGreaterThanOrEqual(POSTGRES_LOCK_TIMEOUT_MS - 250);
      expect(Date.now() - started).toBeLessThan(POSTGRES_LOCK_TIMEOUT_MS + 5_000);
    } finally { await a('ROLLBACK'); }
    // The unit rolled back cleanly: the same connection takes the locks at once, and the timeout ended with it.
    await writer.transaction(query => lockFinancialTables(query));
    expect((await b('SHOW lock_timeout'))[0].lock_timeout).toBe('0');
  }, 30_000);
});
