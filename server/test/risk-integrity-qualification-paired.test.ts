// BrainOS G2: the risk gate's runtime integrity latch, evidence integrity guard and strategy qualification verdict
// must be identical from the incumbent SQLite store and from the PostgreSQL rehearsal of the same snapshot. Evidence
// findings re-hash stored outcome rows, so the PostgreSQL reader must rebuild them with the incumbent field types.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb, seedBacktestFixture, seedInstrument } from './helpers.js';
import { submitFixtureEntry } from './entryFixtures.js';
import { closeDb, get, J, run } from '../src/db/db.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { market } from '../src/market/store.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { setSetting } from '../src/core/settings.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { executeExit } from '../src/exec/oms.js';
import { linkClosedTrades } from '../src/ditas/tradeOutcomes.js';
import { acknowledgeEvidenceFindings, evaluateEvidenceIntegrity, HASH_CHECK_KEY, LINK_GRACE_MS } from '../src/ditas/evidenceIntegrity.js';
import { postgresEvidenceIntegrity } from '../src/ditas/postgresEvidenceIntegrity.js';
import { runtimeIntegrityStatus, RUNTIME_INTEGRITY_KEY, RUNTIME_INTEGRITY_MAX_AGE_MS, storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { postgresRuntimeIntegrity } from '../src/ops/postgresRuntimeIntegrity.js';
import { strategyQualification } from '../src/lab/evidence.js';
import { postgresStrategyQualification } from '../src/lab/postgresQualification.js';
import { readRiskSnapshot } from '../src/risk/postgresRiskRead.js';
import type { DecisionReport } from '../src/decision/engine.js';

const key = Buffer.alloc(32, 101);
const evidence = Buffer.alloc(32, 103);
const schema = 'mia_rehearsal_integrity';

function report(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return { id: `dec_${cid}`, createdAt: new Date().toISOString(), candidateId: cid, traceId: 'tr', asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance',
    strategy: { id: 'trend_pullback', version: '1.0.0' }, direction: 'LONG', confidence: 0.7,
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as unknown as DecisionReport;
}
function closedTrade(id: string, last: number) {
  const r = report(id, last);
  run('INSERT INTO decisions(id,candidate_id,instrument,market,direction,strategy,decision,score,risk_decision,consensus_id,created_at,report) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    r.id, r.candidateId, id, 'crypto', 'LONG', r.strategy.id, r.decision, 70, 'ALLOW', 'q', Date.now(), J(r));
  const entry = submitFixtureEntry(r, 'bot');
  expect(entry, JSON.stringify(entry)).toMatchObject({ ok: true });
  const position = openPositions().find((p) => p.id === entry.positionId)!;
  executeExit(position.id, position.qty, 'TEST');
  return position.id;
}
/** An unexplained ledger credit on the exit makes the trade's settlement disagree with its fills. */
function mismatch(positionId: string) {
  const exitOrder = get<{ id: string }>("SELECT id FROM orders WHERE position_id=? AND purpose LIKE 'EXIT_%'", positionId)!.id;
  ledger(PAPER_ACCOUNT, 'SELL', 25, exitOrder, 'unexplained credit', Date.now());
}

describe('integrity and qualification: SQLite and PostgreSQL rehearsal agree', () => {
  let root: string, pg: PGlite, query: PgQuery, id: string, last: number;
  beforeEach(() => {
    freshDb(); market.reset();
    ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    root = mkdtempSync(join(tmpdir(), 'mia-integrity-'));
  });
  afterEach(async () => { await pg?.close(); pg = undefined as unknown as PGlite; closeDb(); market.reset(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    query = async (sql, params = []) => (await pg.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const read = <T>(action: (q: PgQuery) => Promise<T>) => readRiskSnapshot(new PostgresRehearsalSession(query, schema), action);

  it('runtime integrity: same verdict for clean, failed, stale, future-dated and malformed results', async () => {
    const t0 = Date.now();
    storeIntegrityResult({ ok: false, checks: [{ name: 'ledger', ok: false, detail: 'does not reconcile' }] } as any, 'runtime', t0);
    await importSnapshot();
    for (const nowTs of [t0, t0 + RUNTIME_INTEGRITY_MAX_AGE_MS + 1, t0 - 1]) {
      const postgres = await read(q => postgresRuntimeIntegrity(q, nowTs));
      expect(postgres).toEqual(runtimeIntegrityStatus(nowTs));
    }
    expect((await read(q => postgresRuntimeIntegrity(q, t0))).reasons[0]).toMatch(/^RUNTIME_INTEGRITY_FAILED: ledger/);
    for (const value of ['{not json', '{"checkedAt":1}', 'null']) {
      run('UPDATE settings SET value=? WHERE key=?', value, RUNTIME_INTEGRITY_KEY);
      await query('UPDATE settings SET value=$1 WHERE key=$2', [value, RUNTIME_INTEGRITY_KEY]);
      expect(await read(q => postgresRuntimeIntegrity(q, t0))).toEqual(runtimeIntegrityStatus(t0));
    }
    expect((await read(q => postgresRuntimeIntegrity(q, t0))).ok).toBe(true); // stored JSON null means nothing checked yet
  });

  it('strategy qualification: same verdict for qualifying, failing, missing and corrupt evidence', async () => {
    seedBacktestFixture('trend_pullback', { id: 'bt_q', instrument: 'crypto:fixture:Q' });
    run("DELETE FROM backtests WHERE strategy_id='range_reversion'");
    seedBacktestFixture('range_reversion', { qualifying: false, id: 'bt_nq' });
    run("INSERT INTO backtests(id,strategy_id,created_at,instrument,interval,result) VALUES ('bt_bad','breakout_momentum',1,'x','1h','{not json')");
    await importSnapshot();
    for (const strategyId of ['trend_pullback', 'range_reversion', 'breakout_momentum', 'no_such_strategy']) {
      const postgres = await read(q => postgresStrategyQualification(q, strategyId));
      expect(postgres).toEqual(strategyQualification(strategyId));
    }
    expect(strategyQualification('trend_pullback').verdict).toBe('QUALIFIED');
    expect(strategyQualification('range_reversion').verdict).not.toBe('QUALIFIED');
  });

  it('evidence integrity: same findings for mismatched, acknowledged, unlinked, flagged and vanished records', async () => {
    const clean = closedTrade(id, last);
    const mismatched = closedTrade(id, last);
    const other = closedTrade(id, last);
    mismatch(mismatched); mismatch(other);
    linkClosedTrades(Date.now() + 1);
    // A closed position with no outcome record: unlinked once the grace period passes.
    const t = Date.now();
    const unlinked = 'pos_unlinked';
    run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,closed_at,planned_risk)
      VALUES (?,?,?,'crypto','LONG','trend_pullback',1,100,95,95,'{}','CLOSED',?,?,5)`, unlinked, PAPER_ACCOUNT, id, t - 2_000, t - 1_000);
    // Flag an intact record, a mismatched one and a vanished id: findings re-hash each stored row.
    setSetting(HASH_CHECK_KEY, { checkedAt: t, checked: 3, tampered: [clean, mismatched, 'pos_vanished'], lastAttemptAt: t, lastError: null });
    // Acknowledge exactly the reviewed version of one mismatch.
    const reviewed = evaluateEvidenceIntegrity(t).findings.mismatched.filter(f => f.positionId === other);
    acknowledgeEvidenceFindings('owner', reviewed, t);
    await importSnapshot();
    for (const nowTs of [t, t + LINK_GRACE_MS + 1_000]) {
      const sqlite = evaluateEvidenceIntegrity(nowTs);
      const postgres = await read(q => postgresEvidenceIntegrity(q, nowTs));
      expect(postgres).toEqual(sqlite);
      expect(sqlite.findings.mismatched.map(f => f.positionId)).toEqual([mismatched]);
      expect(sqlite.findings.tampered.every(f => f.contentHash === f.storedHash)).toBe(true);
    }
    const late = evaluateEvidenceIntegrity(t + LINK_GRACE_MS + 1_000);
    expect(late.findings.unlinked).toEqual([unlinked]);
    expect(late.reasons.some(r => r.startsWith('TAMPERED_RECORD_MISSING: 1'))).toBe(true);
    expect(late.reasons.some(r => r.startsWith('HASH_CHECK_STALE'))).toBe(true);
  });

  it('evidence integrity: malformed settings deny identically', async () => {
    run("INSERT INTO settings(key,value,updated_at) VALUES ('evidence.integrity.acknowledged','{not json',1)");
    setSetting(HASH_CHECK_KEY, { checkedAt: 1, checked: -1, tampered: [], lastAttemptAt: 1, lastError: null });
    await importSnapshot();
    const t = Date.now();
    const postgres = await read(q => postgresEvidenceIntegrity(q, t));
    expect(postgres).toEqual(evaluateEvidenceIntegrity(t));
    expect(postgres.reasons).toEqual(['EVIDENCE_INTEGRITY_INVALID: stored acknowledgements are malformed', 'EVIDENCE_INTEGRITY_INVALID: stored hash check is malformed']);
  });
});
