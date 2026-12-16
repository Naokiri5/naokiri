// PHOENIX PH03: the entry-history throttles of the risk gate must read the same facts, and reach the same reason
// codes, from the incumbent SQLite store and from the PostgreSQL rehearsal of the same snapshot.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import { freshDb } from './helpers.js';
import { closeDb, run } from '../src/db/db.js';
import { setupOwner } from '../src/api/auth.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { DEFAULT_POLICY, type RiskPolicy } from '../src/risk/policy.js';
import { entryHistoryVerdict, lossStreakVerdict, type EntryHistoryArgs } from '../src/risk/entryThrottleContract.js';
import { readEntryHistorySqlite } from '../src/risk/sqliteEntryThrottle.js';
import { readEntryHistoryPostgres } from '../src/risk/postgresEntryThrottle.js';

const key = Buffer.alloc(32, 81);
const evidence = Buffer.alloc(32, 83);
const schema = 'mia_rehearsal_throttle';
const BTC = 'crypto:binance:BTCUSDT', ETH = 'crypto:binance:ETHUSDT', SOL = 'crypto:binance:SOLUSDT';
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const policy: RiskPolicy = { ...DEFAULT_POLICY, postExitCooldownMs: 30 * MIN, stopLossCooldownMs: 120 * MIN,
  entryFrequencyWindowMs: 60 * MIN, maxEntriesPerWindow: 2 };

function position(id: string, instrument: string, status: 'OPEN' | 'CLOSED', openedAt: number, closedAt: number | null, exitReason: string | null) {
  run(`INSERT INTO positions(id,account,instrument,market,direction,strategy,qty,entry_price,stop_price,initial_stop,targets,status,opened_at,closed_at,
    exit_price,realized_pnl,fees,exit_reason,planned_risk) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  id, PAPER_ACCOUNT, instrument, 'crypto', 'LONG', 'fixture', status === 'OPEN' ? 1 : 0, 100, 95, 95, '{}', status, openedAt, closedAt,
  closedAt === null ? null : 99, closedAt === null ? 0 : -1, 0, exitReason, 5);
}
function order(id: string, clientOrderId: string, instrument: string, status: string) {
  run(`INSERT INTO orders(id,client_order_id,account,venue,instrument,side,type,qty,status,purpose,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, clientOrderId, PAPER_ACCOUNT, 'binance-paper', instrument, 'BUY', 'MARKET', 1, status, 'ENTRY', NOW - MIN, NOW - MIN);
}

describe('entry-history throttles: SQLite and PostgreSQL rehearsal agree', () => {
  let root: string, pg: PGlite, query: PgQuery;
  beforeEach(() => {
    freshDb();
    setupOwner('entry throttle fixture passphrase');
    root = mkdtempSync(join(tmpdir(), 'mia-throttle-'));
    // BTC: stopped out 60 min ago (inside the 120 min stop cooldown); an older take-profit exit must not win the sort.
    position('p-btc-old', BTC, 'CLOSED', NOW - 300 * MIN, NOW - 200 * MIN, 'TP');
    position('p-btc-stop', BTC, 'CLOSED', NOW - 90 * MIN, NOW - 60 * MIN, 'STOP');
    // ETH: ordinary exit 45 min ago (outside the 30 min post-exit cooldown); latest account-wide close is 10 min ago.
    position('p-eth', ETH, 'CLOSED', NOW - 50 * MIN, NOW - 45 * MIN, 'TP');
    position('p-sol-closed', SOL, 'CLOSED', NOW - 20 * MIN, NOW - 10 * MIN, 'TRAIL_STOP');
    position('p-sol-open', SOL, 'OPEN', NOW - 5 * MIN, null, null);
    order('o-pending', 'key-other', ETH, 'PENDING_APPROVAL');
    order('o-filled', 'key-used', BTC, 'FILLED');
  });
  afterEach(async () => { await pg?.close(); pg = undefined as unknown as PGlite; closeDb(); if (root) rmSync(root, { recursive: true, force: true }); });

  async function importSnapshot() {
    const backup = createBackup({ dir: root, key, nowTs: Date.now() });
    const stage = join(root, `stage-${Math.random().toString(36).slice(2)}`);
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    pg = new PGlite();
    query = async (sql, params = []) => (await pg.query<Record<string, unknown>>(sql, params)).rows;
    await importPostgresSnapshot(stage, schema, query);
    await query(`SET search_path TO ${schema}`);
  }
  const session = () => new PostgresRehearsalSession(query, schema);
  const args = (instrumentId: string, idempotencyKey: string, nowTs = NOW): EntryHistoryArgs =>
    ({ account: PAPER_ACCOUNT, instrumentId, idempotencyKey, nowTs, windowMs: policy.entryFrequencyWindowMs! });
  const verdicts = (facts: ReturnType<typeof readEntryHistorySqlite>, losses: number, nowTs = NOW) =>
    ({ streak: lossStreakVerdict(facts, losses, policy, nowTs), history: entryHistoryVerdict(facts, policy, nowTs) });

  it('reads identical facts and reaches identical verdicts across the fixture cases', async () => {
    await importSnapshot();
    const cases: Array<[EntryHistoryArgs, number]> = [
      [args(BTC, 'key-new'), 0],
      [args(BTC, 'key-used'), 3],
      [args(ETH, 'key-new'), 3],
      [args(ETH, 'key-other'), 0],
      [args(SOL, 'key-new', NOW + 500 * MIN), 5],
      [args('crypto:binance:ADAUSDT', 'key-new'), 0],
    ];
    for (const [a, losses] of cases) {
      const sqlite = readEntryHistorySqlite(a);
      const postgres = await readEntryHistoryPostgres(session(), a);
      expect(postgres).toEqual(sqlite);
      expect(verdicts(postgres, losses, a.nowTs)).toEqual(verdicts(sqlite, losses, a.nowTs));
    }
  });

  it('produces the expected reason codes for each throttle', async () => {
    await importSnapshot();
    const btc = verdicts(await readEntryHistoryPostgres(session(), args(BTC, 'key-used')), 3);
    expect(btc.history.deny).toEqual(['DUPLICATE_REQUEST (idempotency key reused)', 'ASSET_POST_EXIT_COOLDOWN', 'ENTRY_FREQUENCY_CAP']);
    expect(btc.history.evaluated).toEqual({ assetCooldownUntilMs: NOW + 60 * MIN, recentFilledEntries: 3 });
    expect(btc.streak.deny).toEqual([`LOSS_STREAK_COOLDOWN until ${new Date(NOW - 10 * MIN + policy.cooldownMinutesAfterLossStreak * MIN).toISOString()}`]);

    const eth = verdicts(await readEntryHistoryPostgres(session(), args(ETH, 'key-new')), 0);
    expect(eth.history.deny).toEqual(['PENDING_ENTRY_ORDER_EXISTS', 'ENTRY_FREQUENCY_CAP']);
    expect(eth.history.evaluated.assetCooldownUntilMs).toBe(NOW - 15 * MIN);

    // A later clock leaves the window and the stop cooldown; the streak then asks for review, not a block.
    const later = NOW + 500 * MIN;
    const sol = verdicts(await readEntryHistoryPostgres(session(), args(SOL, 'key-new', later)), 3, later);
    expect(sol.history.deny).toEqual([]);
    expect(sol.streak).toEqual({ deny: [], review: ['LOSS_STREAK_REVIEW (3 consecutive losses)'] });
  });

  it('fails closed on a future-dated entry and on an exit dated after the clock, in both stores', async () => {
    position('p-future', ETH, 'CLOSED', NOW + 10 * MIN, NOW + 20 * MIN, 'TP');
    await importSnapshot();
    const a = args(ETH, 'key-new');
    const sqlite = verdicts(readEntryHistorySqlite(a), 0);
    const postgres = verdicts(await readEntryHistoryPostgres(session(), a), 0);
    expect(postgres).toEqual(sqlite);
    expect(postgres.history.deny).toEqual(expect.arrayContaining(['INVALID_EXIT_HISTORY', 'INVALID_ENTRY_HISTORY']));
  });

  it('breaks a tie on equal close times by id in both stores, so the same exit sets the cooldown', async () => {
    const ADA = 'crypto:binance:ADAUSDT';
    position('p-ada-B', ADA, 'CLOSED', NOW - 30 * MIN, NOW - 20 * MIN, 'TP');
    position('p-ada-a', ADA, 'CLOSED', NOW - 30 * MIN, NOW - 20 * MIN, 'STOP');
    await importSnapshot();
    const a = args(ADA, 'key-new');
    const sqlite = readEntryHistorySqlite(a);
    expect(sqlite.lastAssetExit).toEqual({ closedAt: NOW - 20 * MIN, exitReason: 'STOP' }); // 'p-ada-a' > 'p-ada-B' bytewise
    expect(await readEntryHistoryPostgres(session(), a)).toEqual(sqlite);
  });

  it('refuses a schema outside the isolated rehearsal namespace', () => {
    expect(() => new PostgresRehearsalSession(async () => [], 'public')).toThrow(/isolated migration rehearsal/);
  });
});
