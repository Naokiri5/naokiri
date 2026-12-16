import { join } from 'node:path';
import { expect } from 'vitest';
import { submitFixtureEntry } from './entryFixtures.js';
import { freshDb, seedInstrument } from './helpers.js';
import { updateControl } from '../src/core/mode.js';
import type { DecisionReport } from '../src/decision/engine.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { ledger, openPositions, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';

/** Stage an OMS-created PAPER position and active stop in an isolated rehearsal schema. */
export async function stagePaperExitFixture(query: PgQuery, schema: string, dir: string) {
  freshDb();
  market.reset();
  const { inst, last } = seedInstrument('ETHUSDT', { seed: 5 });
  acceptPolicy('owner', DEFAULT_POLICY);
  updateControl('owner', { mode: 'PAPER' });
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
  const backup = createBackup({ dir, key, nowTs: Date.now() });
  const stage = join(dir, 'stage');
  stageBackupRestore(join(dir, backup.file), stage, key, evidence);
  expect(await importPostgresSnapshot(stage, schema, query)).toMatchObject({ destinationVerified: true, persisted: true, runtimeActivated: false });
  return { inst, last, position };
}

export async function readPaperExitState(query: PgQuery, schema: string) {
  return {
    orders: await query(`SELECT * FROM "${schema}".orders ORDER BY id`),
    fills: await query(`SELECT * FROM "${schema}".fills ORDER BY id`),
    positions: await query(`SELECT * FROM "${schema}".positions ORDER BY id`),
    ledger: await query(`SELECT * FROM "${schema}".ledger_entries ORDER BY id`),
    audit: await query(`SELECT * FROM "${schema}".audit_log ORDER BY id`),
    cash: BigInt(String((await query(`SELECT SUM(amount_units)::text AS balance FROM "${schema}".ledger_entries WHERE account=$1`, [PAPER_ACCOUNT]))[0].balance)),
  };
}
