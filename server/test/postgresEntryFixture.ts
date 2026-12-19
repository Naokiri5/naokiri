import { randomUUID } from 'node:crypto';
import { storageStatus } from '../src/ops/storage.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { expect } from 'vitest';
import { seedFixtureEntryEvidence } from './entryFixtures.js';
import { freshDb, seedInstrument, seedProtectionCheckpoint } from './helpers.js';
import { setupOwner } from '../src/api/auth.js';
import { config } from '../src/config.js';
import { updateControl } from '../src/core/mode.js';
import { closeDb } from '../src/db/db.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { issueEntryAuthorization } from '../src/exec/authorization.js';
import type { PostgresEntryRequest } from '../src/exec/postgresSettlement.js';
import { bookFreshForExecution, QUALITY_LIMITS, walkBook } from '../src/market/quality.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { openPaperSpotSession } from '../src/ops/durableSession.js';
import { laneCheckpoint } from '../src/ops/laneCheckpoint.js';
import { acquireOrRenewLease } from '../src/ops/lease.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { postgresClock } from '../src/ops/postgresRehearsalSession.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { classifyEntryScope, strategyConfigVersion } from '../src/ops/tradingMandate.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { evaluateRisk } from '../src/risk/gate.js';
import { acceptPolicy, DEFAULT_POLICY, type RiskPolicy } from '../src/risk/policy.js';

function fixtureEntryReport({ inst, last }: ReturnType<typeof seedInstrument>, strategy: string, at: number) {
  const id = randomUUID();
  return seedFixtureEntryEvidence({
    createdAt: new Date(at).toISOString(), id: 'dec-' + id, candidateId: 'cand-' + id, traceId: 'tr-' + id,
    asset: inst.base, instrumentId: inst.id, market: 'crypto', venue: 'binance',
    strategy: { id: strategy, version: '1.0.0' }, regime: 'TREND_UP', direction: 'LONG',
    reason: 'synthetic entry admission fixture', supportingEvidence: [], opposingEvidence: [],
    entryCondition: 'fixture', invalidation: 'fixture', entryRef: last, stopLoss: last * 0.97,
    takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(at + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'fixture', factors: [], missing: [] },
    risk: null, positionSize: null, expectedCosts: { feesUsd: null, spreadBps: null, slippageBps: null, costR: null, funding: 'N/A (spot)' },
    riskAssessment: [], missingInformation: [], dataFreshness: { quoteAgeMs: 0, candleAgeMs: 0, bookAgeMs: 0, status: 'fixture' },
    finalDecision: 'ENTER', steps: [], indicators: [], disclaimer: 'Synthetic fixture, no market or performance evidence',
  });
}

function fixtureAuthorization(report: DecisionReport, at: number) {
  const risk = evaluateRisk({
    instrumentId: report.instrumentId, strategyId: report.strategy.id, strategyVersion: report.strategy.version,
    side: 'buy', entryPrice: report.entryRef, stopPrice: report.stopLoss,
    idempotencyKey: `entry-${report.candidateId}`, traceId: report.traceId,
  }, at);
  const issued = issueEntryAuthorization(risk, {
    account: PAPER_ACCOUNT, instrumentId: report.instrumentId, decisionId: report.id,
    actor: 'bot', mode: 'PAPER', issuedAt: at, expiresAt: Date.parse(report.consensus.expiresAt),
  });
  if (!risk.sizing || 'reason' in issued) throw new Error(`Synthetic authorization refused: ${risk.reasonCodes.join(', ')}`);
  return { ...issued.authorization, sizing: risk.sizing };
}

async function entryFinancialState(query: PgQuery, schema: string) {
  return {
    orders: await query(`SELECT * FROM "${schema}".orders ORDER BY id`),
    fills: await query(`SELECT * FROM "${schema}".fills ORDER BY id`),
    positions: await query(`SELECT * FROM "${schema}".positions ORDER BY id`),
    ledger: await query(`SELECT * FROM "${schema}".ledger_entries ORDER BY id`),
    audit: await query(`SELECT * FROM "${schema}".audit_log ORDER BY id`),
    cash: BigInt(String((await query(`SELECT SUM(amount_units)::text AS balance FROM "${schema}".ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].balance)),
  };
}

export async function withPaperAdmissionFixture(query: PgQuery, connectionString: string, policy: Partial<RiskPolicy>, runCase: (fixture: {
  target: string; observed: PgQuery; readState(query?: PgQuery): ReturnType<typeof entryFinancialState>;
  requests: readonly [PostgresEntryRequest, PostgresEntryRequest];
}) => Promise<void>) {
  const target = 'mia_rehearsal_admission_' + randomUUID().replace(/-/g, '').slice(0, 20);
  const fixtureDir = mkdtempSync(join(tmpdir(), 'mia-pg-entry-admission-'));
  const monitor = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000, statement_timeout: 20_000 });
  const offline = config.offline;
  try {
    freshDb();
    market.reset();
    setupOwner('isolated paper admission fixture');
    const riskPolicy: RiskPolicy = { ...DEFAULT_POLICY, ...policy };
    acceptPolicy('owner', riskPolicy);
    updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000, 'synthetic-admission-fixture');
    const lease = acquireOrRenewLease('engine', 'pg-admission-holder', 60_000)!;
    const fence = { name: lease.name, holder: lease.holder, acquired_at: lease.acquired_at, epoch: lease.epoch };
    seedProtectionCheckpoint(fence);
    const authorizedAt = Date.now();
    storeIntegrityResult({ ok: true, checks: [] }, 'takeover', authorizedAt, fence);
    try {
      config.offline = false;
      expect(openPaperSpotSession({
        running: true, role: 'LEADER', startedAt: authorizedAt - 1_000, lastTickerAt: authorizedAt,
        lastScanAt: authorizedAt, lastMonitorAt: Number(laneCheckpoint('protection')!.finished_at), monitorFailing: false,
      }, fence, { capitalCeiling: 8_000, durationHours: 24 }, authorizedAt)).toMatchObject({ state: 'RUNNING' });
    } finally {
      config.offline = offline;
    }

    const eth = seedInstrument('ETHUSDT', { seed: 2 });
    const sol = seedInstrument('SOLUSDT', { seed: 11 });
    const decisionAt = Date.now();
    const ethReport = fixtureEntryReport(eth, 'trend_pullback', decisionAt);
    const solReport = fixtureEntryReport(sol, 'donchian_breakout', decisionAt);
    const originalAuthorizations = [fixtureAuthorization(ethReport, decisionAt), fixtureAuthorization(solReport, decisionAt)];
    expect(originalAuthorizations[0].sizing.remainingOpenRisk).toBe(originalAuthorizations[1].sizing.remainingOpenRisk);
    expect(originalAuthorizations.reduce((cost, authorization) => cost + authorization.maxCost, 0)).toBeLessThan(8_000);

    const key = Buffer.alloc(32, 45), evidence = Buffer.alloc(32, 47);
    const backup = createBackup({ dir: fixtureDir, key, nowTs: Date.now() });
    const stage = join(fixtureDir, 'stage');
    stageBackupRestore(join(fixtureDir, backup.file), stage, key, evidence);
    expect(await importPostgresSnapshot(stage, target, query)).toMatchObject({
      destinationVerified: true, persisted: true, runtimeActivated: false,
    });
    await monitor.connect();
    const observed: PgQuery = async (sql, params = []) => (await monitor.query(sql, params)).rows;
    const at = await postgresClock(observed);
    const request = (report: DecisionReport, authorization: PostgresEntryRequest['authorization']): PostgresEntryRequest => ({
      fence, at, report, authorization, actor: 'bot', riskGate: { storage: storageStatus }, storeAuthority: { offline: config.offline },
      admission: { scope: classifyEntryScope(report), strategyConfigVersion: strategyConfigVersion() },
      priceEntry(qty, dbNow) {
        const book = market.deep.get(report.instrumentId)?.book;
        const fill = bookFreshForExecution(book, dbNow) ? walkBook(book, 'buy', qty) : null;
        if (!book || !fill?.filledFully) return { reason: 'FIXTURE_BOOK_NOT_EXECUTABLE' };
        return { price: fill.avgPrice, impactBps: fill.impactBps, basis: 'BOOK', bookAt: book.ts };
      },
    });
    await runCase({
      target, observed, readState: (query = observed) => entryFinancialState(query, target),
      requests: [request(ethReport, originalAuthorizations[0]), request(solReport, originalAuthorizations[1])],
    });
  } finally {
    config.offline = offline;
    await Promise.allSettled([monitor.end()]);
    try { await query(`DROP SCHEMA IF EXISTS "${target}" CASCADE`); }
    finally { closeDb(); market.reset(); rmSync(fixtureDir, { recursive: true, force: true }); }
  }
}

/** Move the exact synthetic book near expiry and return a way to model a later replacement. */
export function stageExpiringFixtureBook(instrumentId: string, at: number, expiresAt: number) {
  const depth = market.deep.get(instrumentId);
  const originalBook = depth?.book;
  if (!depth || !originalBook) throw new Error('expected executable fixture book');
  depth.book = { ...originalBook, ts: expiresAt - QUALITY_LIMITS.maxExecBookAgeMs };
  expect(bookFreshForExecution(depth.book, at)).toBe(true);
  return (refreshedAt: number) => { depth.book = { ...originalBook, ts: refreshedAt }; };
}
