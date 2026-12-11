import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { freshDb, setBook } from './helpers.js';
import { readPaperExitState, stagePaperExitFixture } from './postgresExitFixture.js';
import { closeDb, getDb } from '../src/db/db.js';
import { PostgresExitSettlement, type PostgresExitRequest } from '../src/exec/postgresSettlement.js';
import { validateEvent } from '../src/fabric/contracts.js';
import { stepExit, type ExitState } from '../src/lab/exits.js';
import { bookFreshForExecution, walkBook } from '../src/market/quality.js';
import { market } from '../src/market/store.js';
import { createBackup, stageBackupRestore } from '../src/ops/backup.js';
import { importPostgresSnapshot, type PgQuery } from '../src/ops/postgresMigration.js';
import { postgresClock, PostgresRehearsalSession } from '../src/ops/postgresRehearsalSession.js';
import { PostgresLeases } from '../src/ops/postgresLease.js';
import type { LeaseFence } from '../src/ops/leaseContract.js';
import { PostgresLaneCheckpoints, type LaneCadences } from '../src/ops/postgresLaneCheckpoint.js';
import { BRAINOS_LANES, type BrainosLane, type LaneClaim } from '../src/ops/laneCheckpointContract.js';
import { runDurableLaneTick, runDurableProtectionPass, type DurableLaneExecutors } from '../src/ops/postgresLaneTick.js';
import { PAPER_ACCOUNT } from '../src/portfolio/accountIdentity.js';
import { toUnits } from '../src/portfolio/money.js';
import { PostgresPaperReconciliation } from '../src/portfolio/postgresReconciliation.js';
import { DEFAULT_POLICY } from '../src/risk/policy.js';

/** Same isolated loopback-only guard as postgres-distributed.test.ts; never a remote or production DSN. */
const configured = process.env.MIA_TEST_POSTGRES_URL;
if (process.env.MIA_REQUIRE_POSTGRES_TESTS === '1' && !configured)
  throw new Error('Dedicated PostgreSQL 16 verification requires MIA_TEST_POSTGRES_URL');
function testUrl() {
  const url = new URL(configured ?? '');
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
      url.username !== 'mia_ci' || url.pathname !== '/mia_rehearsal_ci' ||
      url.search || url.hash || !url.port)
    throw new Error('PostgreSQL lane tick tests require the isolated loopback CI database');
  return url.toString();
}

const cadenceOf = (ms: number) => Object.fromEntries(BRAINOS_LANES.map(l => [l, ms])) as LaneCadences;
const SLOW = cadenceOf(3_600_000);
const IMMEDIATE = cadenceOf(1);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function stopAtBook({ inst, position }: Awaited<ReturnType<typeof stagePaperExitFixture>>, observedAt: number) {
  setBook(inst.id, position.stop_price * 0.99, observedAt);
  const book = structuredClone(market.deep.get(inst.id)?.book);
  const depth = walkBook(book, 'sell', position.qty);
  if (!book || !bookFreshForExecution(book, observedAt) || !depth?.filledFully) throw new Error('Expected executable fixture book');
  const bid = book.bids[0][0];
  expect(bid).toBeLessThan(position.stop_price);

  function request(fence: LeaseFence, at: number): PostgresExitRequest {
    const metadata = JSON.parse(position.targets) as Pick<ExitState, 'qtyInit' | 'targets' | 'trailAfterR'> & { lastPx?: number };
    const state: ExitState = { ...metadata, entry: position.entry_price, stop: position.stop_price,
      initialStop: position.initial_stop, qtyLeft: position.qty, barsHeld: 0, maxHoldBars: Infinity, mfe: position.mfe, mae: position.mae };
    const last = metadata.lastPx ?? position.entry_price;
    const exits = stepExit(state, { o: last, h: Math.max(last, bid), l: Math.min(last, bid), c: bid }, 0, false);
    const [exit] = exits;
    if (exits.length !== 1 || exit.reason !== 'STOP' || exit.qty !== position.qty) throw new Error('Expected the full position stop');
    return {
      positionId: position.id, expectedQty: position.qty, wantQty: exit.qty, reason: exit.reason,
      feeRate: DEFAULT_POLICY.feeRate, fence, lot: { stepSize: inst.stepSize, minQty: inst.minQty }, at,
      priceExit(qty, _stopFillBufferPct, dbNow, consumedQty) {
        // Check the captured book at the locked database clock. This fixture has one exit and consumes no earlier depth.
        const fill = consumedQty === 0 && bookFreshForExecution(book, dbNow) ? walkBook(book, 'sell', qty) : null;
        return fill?.filledFully ? { price: fill.avgPrice, impactBps: fill.impactBps, basis: 'BOOK' } : null;
      },
    };
  }
  return { depth, request };
}

describe.skipIf(!configured)('durable PostgreSQL lane tick (two independent connections)', () => {
  const schema = 'mia_rehearsal_ci_' + randomUUID().replace(/-/g, '').slice(0, 20);
  let root: string | undefined;
  let first: pg.Client | undefined;
  let second: pg.Client | undefined;
  let a: PgQuery, b: PgQuery;
  let sa: PostgresRehearsalSession, sb: PostgresRehearsalSession;
  let leasesA: PostgresLeases, leasesB: PostgresLeases;
  let lanesA: PostgresLaneCheckpoints, lanesB: PostgresLaneCheckpoints;

  beforeAll(async () => {
    const url = testUrl();
    first = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
    second = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
    await first.connect(); await second.connect();
    a = async (sql, params = []) => (await first!.query(sql, params)).rows;
    b = async (sql, params = []) => (await second!.query(sql, params)).rows;
    expect((await a('SELECT pg_backend_pid() AS pid'))[0].pid).not.toBe((await b('SELECT pg_backend_pid() AS pid'))[0].pid);
    freshDb(false);
    getDb();
    root = mkdtempSync(join(tmpdir(), 'mia-lane-tick-test-'));
    const key = Buffer.alloc(32, 35), evidence = Buffer.alloc(32, 36);
    const backup = createBackup({ dir: root, key, nowTs: 1_800_000_000_000 });
    const stage = join(root, 'stage');
    stageBackupRestore(join(root, backup.file), stage, key, evidence);
    await importPostgresSnapshot(stage, schema, a);
    sa = new PostgresRehearsalSession(a, schema); sb = new PostgresRehearsalSession(b, schema);
    leasesA = new PostgresLeases(sa); leasesB = new PostgresLeases(sb);
    lanesA = new PostgresLaneCheckpoints(sa); lanesB = new PostgresLaneCheckpoints(sb);
  }, 60_000);
  afterAll(async () => {
    try { if (a) await a(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally {
      await Promise.allSettled([first?.end(), second?.end()]);
      closeDb();
      if (root) rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
  beforeEach(async () => {
    await a(`DELETE FROM "${schema}".brainos_lane_dispatches`);
    await a(`DELETE FROM "${schema}".brainos_lane_checkpoints`);
    await a(`DELETE FROM "${schema}".runtime_leases`);
  });

  function recorder(failing: BrainosLane[] = []) {
    const ran: BrainosLane[] = [];
    const executors: DurableLaneExecutors = Object.fromEntries(BRAINOS_LANES.map(lane => [lane, async () => {
      ran.push(lane);
      if (failing.includes(lane)) throw new Error(`${lane} boom`);
    }]));
    return { ran, executors };
  }
  const checkpointRows = () => a(`SELECT lane,attempt::text,state FROM "${schema}".brainos_lane_checkpoints ORDER BY lane`);

  it('runs protection before any entry lane and persists completed checkpoints', async () => {
    const fence = (await leasesA.acquireOrRenew('engine', 'tick-order', 60_000))!;
    const { ran, executors } = recorder();
    const report = await runDurableLaneTick({ checkpoints: lanesA, fence, cadences: SLOW, executors, budgetMs: 10_000 });
    expect(ran).toEqual(['positionBooks', 'protection', 'ticker', 'scan', 'background', 'research']);
    expect(report.lanes.every(l => l.status === 'COMPLETED' && l.attempt === 1)).toBe(true);
    expect(report.protectionCompleted).toBe(true);
    expect((await checkpointRows()).every(r => r.state === 'COMPLETED')).toBe(true);
    expect(await lanesA.pending(fence)).toEqual([]);
    expect(await leasesA.release(fence)).toBe(true);
  });

  it('completes protection while the combined tick waits for books', async () => {
    const fence = (await leasesA.acquireOrRenew('engine', 'tick-independent-protection', 60_000))!;
    const books = deferred();
    const parked = deferred();
    const combinedRuns: BrainosLane[] = [];
    const isolatedRuns: BrainosLane[] = [];
    const main = runDurableLaneTick({ checkpoints: lanesA, fence, cadences: SLOW, budgetMs: 10_000, executors: {
      positionBooks: async () => { parked.resolve(); await books.promise; },
      protection: async () => { combinedRuns.push('protection'); },
      ticker: async () => { combinedRuns.push('ticker'); },
      scan: async () => { combinedRuns.push('scan'); },
    } });
    try {
      await Promise.race([parked.promise, main.then(() => { throw new Error('Combined tick did not reach its book gate'); })]);
      expect((await lanesB.pending(fence)).map(intent => intent.lane)).toEqual(['protection']);
      const execute = async (claim: LaneClaim) => { isolatedRuns.push(claim.lane); };
      let elapsed = 0;
      const checkpoints = {
        async scheduleDueGroup(...args: Parameters<typeof lanesB.scheduleDueGroup>) {
          const intents = await lanesB.scheduleDueGroup(...args);
          elapsed += 8;
          return intents;
        },
        claim: lanesB.claim.bind(lanesB), finish: lanesB.finish.bind(lanesB),
      };
      expect(await runDurableProtectionPass({ checkpoints, fence, cadences: SLOW, executor: execute, now: () => elapsed }))
        .toMatchObject({ lane: 'protection', status: 'COMPLETED', attempt: 1, ms: 8 });
      expect(await runDurableProtectionPass({ checkpoints: lanesB, fence, cadences: SLOW, executor: execute }))
        .toMatchObject({ lane: 'protection', status: 'SKIPPED', reason: 'not_due' });
      expect(isolatedRuns).toEqual(['protection']);
      expect(combinedRuns).toEqual([]);
      expect(await b(`SELECT lane,state FROM "${schema}".brainos_lane_checkpoints ORDER BY lane`))
        .toEqual([{ lane: 'positionBooks', state: 'RUNNING' }, { lane: 'protection', state: 'COMPLETED' }]);
      expect(await lanesB.pending(fence)).toEqual([]);
    } finally { books.resolve(); await main; }
    const report = await main;
    expect(report.protectionCompleted).toBe(false);
    expect(report.lanes.find(lane => lane.lane === 'scan')).toMatchObject({ status: 'SKIPPED', reason: 'protection_not_completed' });
    expect(combinedRuns).toEqual([]);
    expect(await leasesA.release(fence)).toBe(true);
  });

  it('settles a PAPER stop while the combined tick waits for books', async () => {
    const target = 'mia_rehearsal_stop_' + randomUUID().replace(/-/g, '').slice(0, 20);
    const dir = mkdtempSync(join(tmpdir(), 'mia-protection-stop-'));
    try {
      const fixture = await stagePaperExitFixture(a, target, dir);
      const { inst, position } = fixture;
      const mainSession = new PostgresRehearsalSession(a, target);
      const protectionSession = new PostgresRehearsalSession(b, target);
      const mainCheckpoints = new PostgresLaneCheckpoints(mainSession);
      const protectionCheckpoints = new PostgresLaneCheckpoints(protectionSession);
      const settlement = new PostgresExitSettlement(protectionSession);
      const leases = new PostgresLeases(mainSession);
      const fence = (await leases.acquireOrRenew('engine', 'parked-book-protection', 60_000))!;
      const before = await readPaperExitState(a, target);
      const activeStopId = `stop-${position.id}`;
      expect(before.positions).toMatchObject([{ id: position.id, account: PAPER_ACCOUNT, status: 'OPEN', qty: position.qty }]);
      expect(before.orders.find(order => order.client_order_id === activeStopId)).toMatchObject({
        purpose: 'PROTECTIVE_STOP', status: 'ACTIVE', qty: position.qty, stop_price: position.stop_price,
      });

      const stop = stopAtBook(fixture, await postgresClock(a));

      const books = deferred();
      const parked = deferred();
      let mainEntries = 0;
      const main = runDurableLaneTick({ checkpoints: mainCheckpoints, fence, cadences: SLOW, budgetMs: 10_000, executors: {
        positionBooks: async () => { parked.resolve(); await books.promise; },
        ticker: async () => { mainEntries++; },
        scan: async () => { mainEntries++; },
      } });
      try {
        await Promise.race([parked.promise, main.then(() => { throw new Error('Combined tick did not reach its book gate'); })]);
        const requests: PostgresExitRequest[] = [];
        const executor = async (claim: LaneClaim) => {
          const request = stop.request(claim.fence, await postgresClock(b));
          requests.push(request);
          const result = await settlement.settle(request);
          if (!result?.closed) throw new Error('Expected the BOOK-backed PAPER stop to settle');
        };
        const runProtection = () => runDurableProtectionPass({ checkpoints: protectionCheckpoints, fence, cadences: SLOW, executor });
        expect(await runProtection()).toMatchObject({ lane: 'protection', status: 'COMPLETED', attempt: 1 });
        expect(await a(`SELECT lane,state FROM "${target}".brainos_lane_checkpoints ORDER BY lane`)).toEqual([
          { lane: 'positionBooks', state: 'RUNNING' }, { lane: 'protection', state: 'COMPLETED' },
        ]);

        const after = await readPaperExitState(a, target);
        const exitOrder = after.orders.find(order => order.client_order_id === `exit-${position.id}-1`)!;
        const principal = position.qty * stop.depth.avgPrice;
        const fee = principal * DEFAULT_POLICY.feeRate;
        expect(after.orders).toHaveLength(before.orders.length + 1);
        expect(exitOrder).toMatchObject({ account: PAPER_ACCOUNT, side: 'SELL', purpose: 'EXIT_STOP', status: 'FILLED', filled_qty: position.qty });
        expect(after.orders.find(order => order.client_order_id === activeStopId)).toMatchObject({ status: 'CANCELLED' });
        expect(after.positions).toMatchObject([{ id: position.id, status: 'CLOSED', qty: 0, exit_reason: 'STOP', exit_price: stop.depth.avgPrice }]);
        expect(after.fills).toHaveLength(before.fills.length + 1);
        const fills = after.fills.filter(fill => fill.order_id === exitOrder.id);
        expect(fills).toMatchObject([{ qty: position.qty, price: stop.depth.avgPrice, fee }]);
        expect(after.ledger).toHaveLength(before.ledger.length + 2);
        expect(after.ledger.filter(row => row.ref === exitOrder.id).map(row => [row.kind, String(row.amount_units)]).sort()).toEqual([
          ['FEE', String(toUnits(-fee))], ['SELL', String(toUnits(principal))],
        ]);
        expect(after.cash - before.cash).toBe(BigInt(toUnits(principal)) + BigInt(toUnits(-fee)));
        const fillEvent = after.audit.at(-1)!;
        expect(after.audit).toHaveLength(before.audit.length + 1);
        expect(fillEvent).toMatchObject({ actor: 'oms', action: 'fill.recorded.v1' });
        expect(validateEvent(JSON.parse(String(fillEvent.detail)))).toMatchObject({ ok: true, event: {
          eventId: fills[0].id, causationId: exitOrder.id, instrumentId: inst.id, payload: { side: 'SELL', closed: true, positionId: position.id, qty: position.qty },
        } });
        expect(await new PostgresPaperReconciliation(mainSession).check()).toMatchObject({
          ok: true, unresolvedOrders: 0, missingProtection: 0, fillEvidenceMismatches: 0, auditIntact: true,
        });

        expect(await runProtection()).toMatchObject({ status: 'SKIPPED', reason: 'not_due' });
        expect(requests).toHaveLength(1);
        expect(await settlement.settle(requests[0])).toBeNull();
        expect(await readPaperExitState(a, target)).toEqual(after);
      } finally { books.resolve(); await main; }
      expect((await main).lanes.find(lane => lane.lane === 'scan')).toMatchObject({ status: 'SKIPPED', reason: 'protection_not_completed' });
      expect(mainEntries).toBe(0);
      expect(await leases.release(fence)).toBe(true);
    } finally {
      try { await a(`DROP SCHEMA IF EXISTS "${target}" CASCADE`); }
      finally { closeDb(); market.reset(); rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it('rolls back an expired PAPER stop behind a financial row lock', async () => {
    const target = 'mia_rehearsal_blocked_' + randomUUID().replace(/-/g, '').slice(0, 20);
    const dir = mkdtempSync(join(tmpdir(), 'mia-blocked-stop-'));
    try {
      const fixture = await stagePaperExitFixture(a, target, dir);
      const { position } = fixture;
      const successorSession = new PostgresRehearsalSession(a, target);
      const oldSession = new PostgresRehearsalSession(b, target);
      const oldCheckpoints = new PostgresLaneCheckpoints(oldSession);
      const oldSettlement = new PostgresExitSettlement(oldSession);
      const oldLeases = new PostgresLeases(oldSession);
      const before = await readPaperExitState(a, target);
      const blockerPid = (await a('SELECT pg_backend_pid() AS pid'))[0].pid;
      const protectionPid = (await b('SELECT pg_backend_pid() AS pid'))[0].pid;
      const old = await oldLeases.acquireOrRenew('engine', 'blocked-reflex', 6_000);
      if (!old) throw new Error('Expected an initial engine lease');
      const submittedAt = await postgresClock(b);
      const oldRequest = stopAtBook(fixture, submittedAt).request(old, submittedAt);
      const priceExit = vi.fn(oldRequest.priceExit);
      const execute = vi.fn(async (claim: LaneClaim) => {
        await oldSettlement.settle({ ...oldRequest, fence: claim.fence, priceExit });
      });

      await a('BEGIN');
      let outcome: Promise<PromiseSettledResult<Awaited<ReturnType<typeof runDurableProtectionPass>>>[]> | undefined;
      try {
        expect(await a(`SELECT id FROM "${target}".positions WHERE id=$1 AND account=$2 FOR UPDATE`, [position.id, PAPER_ACCOUNT]))
          .toEqual([{ id: position.id }]);
        outcome = Promise.allSettled([runDurableProtectionPass({
          checkpoints: oldCheckpoints, fence: old, cadences: SLOW, executor: execute,
        })]);
        // The protecting transaction already owns the engine fence and is now blocked on the exact financial row.
        await expect.poll(async () => (await a('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked',
          [protectionPid, blockerPid]))[0].blocked, { timeout: 4_000, interval: 20 }).toBe(true);
        expect(priceExit).not.toHaveBeenCalled();
        await a(`SELECT pg_sleep(GREATEST(0, ($1::bigint + 1 - floor(extract(epoch FROM clock_timestamp())*1000))/1000.0)::double precision)`,
          [old.expires_at]);
        expect(await postgresClock(a)).toBeGreaterThan(old.expires_at);
      } finally {
        await a('ROLLBACK');
        await outcome;
      }
      expect(await outcome).toMatchObject([{ status: 'fulfilled', value: {
        lane: 'protection', status: 'FAILED', reason: 'lease_lost_before_finish', attempt: 1,
      } }]);
      // Pricing remained executable after the lock released, so lease expiry must roll the financial transaction back.
      expect(priceExit).toHaveReturnedWith(expect.objectContaining({ basis: 'BOOK' }));
      expect(execute).toHaveBeenCalledTimes(1);
      await expect(execute.mock.results[0].value).rejects.toThrow(/Engine lease lost/);
      expect(await readPaperExitState(a, target)).toEqual(before);
      const checkpoint = () => a(`SELECT attempt::text,lease_epoch::text,state,interrupted_attempts::text
        FROM "${target}".brainos_lane_checkpoints WHERE lane='protection'`);
      expect(await checkpoint()).toEqual([{ attempt: '1', lease_epoch: String(old.epoch), state: 'RUNNING', interrupted_attempts: '0' }]);
      expect(await oldLeases.renew(old, 60_000)).toBeNull();

      const successorLeases = new PostgresLeases(successorSession);
      const current = await successorLeases.acquireOrRenew('engine', 'fresh-reflex', 60_000);
      if (!current) throw new Error('Expected takeover of the expired engine lease');
      expect(current.epoch).toBe(old.epoch + 1);
      const recoveryAt = await postgresClock(a);
      const recovery = stopAtBook(fixture, recoveryAt);
      await expect(oldSettlement.settle(recovery.request(old, recoveryAt))).rejects.toThrow(/Engine lease lost/);
      const staleExecutor = vi.fn();
      expect(await runDurableProtectionPass({ checkpoints: oldCheckpoints, fence: old, cadences: SLOW, executor: staleExecutor }))
        .toMatchObject({ status: 'SKIPPED', reason: 'lease_lost' });
      expect(staleExecutor).not.toHaveBeenCalled();
      expect(await readPaperExitState(a, target)).toEqual(before);

      const settlement = new PostgresExitSettlement(successorSession);
      const successorCheckpoints = new PostgresLaneCheckpoints(successorSession);
      const run = () => runDurableProtectionPass({ checkpoints: successorCheckpoints, fence: current,
        cadences: SLOW, executor: async claim => {
          const result = await settlement.settle(recovery.request(claim.fence, recoveryAt));
          if (!result?.closed) throw new Error('Expected the replacement generation to settle the PAPER stop');
        } });
      expect(await run()).toMatchObject({ status: 'COMPLETED', attempt: 2 });
      expect(await checkpoint()).toEqual([{ attempt: '2', lease_epoch: String(current.epoch), state: 'COMPLETED', interrupted_attempts: '1' }]);
      const after = await readPaperExitState(a, target);
      expect(after.positions).toMatchObject([{ id: position.id, status: 'CLOSED', qty: 0, exit_reason: 'STOP' }]);
      expect(after.orders.find(order => order.client_order_id === `stop-${position.id}`)).toMatchObject({ status: 'CANCELLED' });
      expect(after.orders).toHaveLength(before.orders.length + 1);
      expect(after.fills).toHaveLength(before.fills.length + 1);
      expect(after.ledger).toHaveLength(before.ledger.length + 2);
      expect(after.audit).toHaveLength(before.audit.length + 1);
      expect(await new PostgresPaperReconciliation(oldSession).check()).toMatchObject({ ok: true, auditIntact: true, fillEvidenceMismatches: 0 });
      expect(await run()).toMatchObject({ status: 'SKIPPED', reason: 'not_due' });
      expect(await readPaperExitState(a, target)).toEqual(after);
    } finally {
      try { await a(`DROP SCHEMA IF EXISTS "${target}" CASCADE`); }
      finally { closeDb(); market.reset(); rmSync(dir, { recursive: true, force: true }); }
    }
  }, 30_000);

  it('recovers a timed-out PAPER stop in the same lease generation', async () => {
    const target = 'mia_rehearsal_lock_timeout_' + randomUUID().replace(/-/g, '').slice(0, 20);
    const dir = mkdtempSync(join(tmpdir(), 'mia-stop-lock-timeout-'));
    try {
      const fixture = await stagePaperExitFixture(a, target, dir);
      const { position } = fixture;
      const protectingSession = new PostgresRehearsalSession(b, target);
      const recoverySession = new PostgresRehearsalSession(a, target);
      const leases = new PostgresLeases(recoverySession);
      const lease = (await leases.acquireOrRenew('engine', 'deadline-reflex', 60_000))!;
      const { name, holder, acquired_at, epoch } = lease;
      const fence: LeaseFence = { name, holder, acquired_at, epoch };
      const before = await readPaperExitState(a, target);
      const blockerPid = (await a('SELECT pg_backend_pid() AS pid'))[0].pid;
      const protectionPid = (await b('SELECT pg_backend_pid() AS pid'))[0].pid;
      const submittedAt = await postgresClock(b);
      const blockedRequest = stopAtBook(fixture, submittedAt).request(fence, submittedAt);
      const priceExit = vi.fn(blockedRequest.priceExit);
      const settlement = new PostgresExitSettlement(protectingSession);
      const execute = vi.fn(async (claim: LaneClaim) => {
        await settlement.settle({ ...blockedRequest, fence: claim.fence, priceExit });
      });
      const { executors, ran } = recorder();
      const checkpoint = () => a(`SELECT attempt::text,lease_epoch::text,state,interrupted_attempts::text
        FROM "${target}".brainos_lane_checkpoints WHERE lane='protection'`);

      await b("SET lock_timeout = '2s'");
      try {
        await a('BEGIN');
        let outcome: Promise<PromiseSettledResult<Awaited<ReturnType<typeof runDurableLaneTick>>>[]> | undefined;
        try {
          expect(await a(`SELECT id FROM "${target}".positions WHERE id=$1 AND account=$2 FOR UPDATE`, [position.id, PAPER_ACCOUNT]))
            .toEqual([{ id: position.id }]);
          outcome = Promise.allSettled([runDurableLaneTick({
            checkpoints: new PostgresLaneCheckpoints(protectingSession), fence, cadences: SLOW,
            budgetMs: 10_000, executors: { ...executors, protection: execute },
          })]);
          await expect.poll(async () => (await a('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked',
            [protectionPid, blockerPid]))[0].blocked, { timeout: 3_000, interval: 20 }).toBe(true);

          // Let PostgreSQL cancel the wait while the blocker still holds the row.
          const [failed] = await outcome;
          if (failed.status === 'rejected') throw failed.reason;
          const report = failed.value;
          expect(report.protectionCompleted).toBe(false);
          expect(report.lanes.find(lane => lane.lane === 'protection')).toMatchObject({
            status: 'FAILED', attempt: 1, reason: expect.stringMatching(/lock timeout/),
          });
          for (const lane of ['ticker', 'scan']) {
            expect(report.lanes.find(run => run.lane === lane)).toMatchObject({ status: 'SKIPPED', reason: 'protection_not_completed' });
            expect(ran).not.toContain(lane);
          }
          expect(await a(`SELECT lane FROM "${target}".brainos_lane_dispatches WHERE lane IN ('ticker','scan')`)).toEqual([]);
          expect(execute).toHaveBeenCalledTimes(1);
          await expect(execute.mock.results[0].value).rejects.toMatchObject({ code: '55P03' });
          expect(priceExit).not.toHaveBeenCalled();
          expect(await checkpoint()).toEqual([{ attempt: '1', lease_epoch: String(fence.epoch), state: 'FAILED', interrupted_attempts: '0' }]);
          expect(await postgresClock(a)).toBeLessThan(lease.expires_at);
          expect(await readPaperExitState(a, target)).toEqual(before);
        } finally {
          await a('ROLLBACK');
          await outcome;
        }
      } finally { await b('RESET lock_timeout'); }

      const recoveryAt = await postgresClock(a);
      const freshStop = stopAtBook(fixture, recoveryAt);
      const recoveryRequest = freshStop.request(fence, recoveryAt);
      const recovery = new PostgresExitSettlement(recoverySession);
      const recover = vi.fn(async (claim: LaneClaim) => {
        expect(claim.fence).toEqual(fence);
        expect(await recovery.settle({ ...recoveryRequest, fence: claim.fence })).toMatchObject({ closed: true });
      });
      const checkpoints = new PostgresLaneCheckpoints(recoverySession);
      const run = (cadences: LaneCadences) => runDurableProtectionPass({ checkpoints, fence, cadences, executor: recover });
      expect(await run(IMMEDIATE)).toMatchObject({ status: 'COMPLETED', reason: null, attempt: 2 });
      expect(await checkpoint()).toEqual([{ attempt: '2', lease_epoch: String(fence.epoch), state: 'COMPLETED', interrupted_attempts: '0' }]);
      const after = await readPaperExitState(a, target);
      expect(after.positions).toMatchObject([{ id: position.id, status: 'CLOSED', qty: 0, exit_reason: 'STOP' }]);
      expect(after.orders.find(order => order.client_order_id === `stop-${position.id}`)).toMatchObject({ status: 'CANCELLED' });
      expect(after.orders.find(order => order.client_order_id === `exit-${position.id}-1`)).toMatchObject({
        account: PAPER_ACCOUNT, side: 'SELL', status: 'FILLED', purpose: 'EXIT_STOP', filled_qty: position.qty,
      });
      expect(after.orders).toHaveLength(before.orders.length + 1);
      expect(after.fills).toHaveLength(before.fills.length + 1);
      expect(after.ledger).toHaveLength(before.ledger.length + 2);
      const principal = position.qty * freshStop.depth.avgPrice;
      expect(after.cash - before.cash).toBe(BigInt(toUnits(principal)) + BigInt(toUnits(-principal * DEFAULT_POLICY.feeRate)));
      expect(after.audit).toHaveLength(before.audit.length + 1);
      expect(await new PostgresPaperReconciliation(protectingSession).check()).toMatchObject({
        ok: true, unresolvedOrders: 0, missingProtection: 0, fillEvidenceMismatches: 0, auditIntact: true,
      });
      expect(await run(SLOW)).toMatchObject({ status: 'SKIPPED', reason: 'not_due' });
      expect(recover).toHaveBeenCalledTimes(1);
      expect(await recovery.settle(recoveryRequest)).toBeNull();
      expect(await readPaperExitState(a, target)).toEqual(after);
      expect(await leases.release(fence)).toBe(true);
    } finally {
      try { await a(`DROP SCHEMA IF EXISTS "${target}" CASCADE`); }
      finally { closeDb(); market.reset(); rmSync(dir, { recursive: true, force: true }); }
    }
  }, 30_000);

  it('refuses stale protection completion after takeover', async () => {
    const old = (await leasesA.acquireOrRenew('engine', 'protection-old-fence', 60_000))!;
    const executor = deferred();
    const running = deferred();
    const firstPass = runDurableProtectionPass({ checkpoints: lanesA, fence: old, cadences: SLOW,
      executor: async () => { running.resolve(); await executor.promise; } });
    let currentRuns = 0;
    try {
      await Promise.race([running.promise, firstPass.then(() => { throw new Error('Protection pass did not reach its executor'); })]);
      expect(await leasesB.release(old)).toBe(true);
      const current = (await leasesB.acquireOrRenew('engine', 'protection-fresh-fence', 60_000))!;
      const execute = async () => { currentRuns++; };
      expect(await runDurableProtectionPass({ checkpoints: lanesB, fence: old, cadences: SLOW, executor: execute }))
        .toMatchObject({ status: 'SKIPPED', reason: 'lease_lost' });
      expect(await runDurableProtectionPass({ checkpoints: lanesB, fence: current, cadences: SLOW, executor: execute }))
        .toMatchObject({ status: 'COMPLETED', attempt: 2 });
      expect(currentRuns).toBe(1);
      expect(await leasesB.release(current)).toBe(true);
    } finally { executor.resolve(); await firstPass; }
    expect(await firstPass).toMatchObject({ status: 'FAILED', reason: 'lease_lost_before_finish', attempt: 1 });
    expect(await checkpointRows()).toEqual([{ lane: 'protection', attempt: '2', state: 'COMPLETED' }]);
  });

  it('quarantines an unconfirmed protection claim without execution', async () => {
    const fence = (await leasesA.acquireOrRenew('engine', 'protection-uncertain-claim', 60_000))!;
    const client = new pg.Client({ connectionString: testUrl(), connectionTimeoutMillis: 5_000, statement_timeout: 20_000 });
    let executions = 0;
    const executor = async () => { executions++; };
    try {
      await client.connect();
      let claimed = false;
      const interrupted: PgQuery = async (sql, params = []) => {
        const rows = (await client.query(sql, params)).rows;
        if (sql.includes('INSERT INTO brainos_lane_checkpoints')) claimed = true;
        if (sql === 'COMMIT' && claimed) throw new Error('injected acknowledgement loss after actual COMMIT');
        return rows;
      };
      const uncertain = new PostgresLaneCheckpoints(new PostgresRehearsalSession(interrupted, schema));
      const input = { checkpoints: uncertain, fence, cadences: SLOW, executor };
      await expect(runDurableProtectionPass(input)).rejects.toThrow(/outcome unconfirmed/);
      await expect(runDurableProtectionPass(input)).rejects.toThrow(/discard this connection/);
      expect(await runDurableProtectionPass({ ...input, checkpoints: lanesB })).toMatchObject({ status: 'SKIPPED', reason: 'not_due' });
      expect(executions).toBe(0);
      expect(await checkpointRows()).toEqual([{ lane: 'protection', attempt: '1', state: 'RUNNING' }]);
      expect(await leasesA.release(fence)).toBe(true);
      const successor = (await leasesB.acquireOrRenew('engine', 'protection-uncertain-successor', 60_000))!;
      expect(await runDurableProtectionPass({ ...input, checkpoints: lanesB, fence: successor }))
        .toMatchObject({ lane: 'protection', status: 'COMPLETED', attempt: 2 });
      expect(executions).toBe(1);
      expect(await checkpointRows()).toEqual([{ lane: 'protection', attempt: '2', state: 'COMPLETED' }]);
      expect(await leasesB.release(successor)).toBe(true);
    } finally { await client.end(); }
  });

  it('skips entry lanes, without scheduling them, when protection fails', async () => {
    const fence = (await leasesA.acquireOrRenew('engine', 'tick-protection-fail', 60_000))!;
    const { ran, executors } = recorder(['protection']);
    const report = await runDurableLaneTick({ checkpoints: lanesA, fence, cadences: SLOW, executors, budgetMs: 10_000 });
    const by = Object.fromEntries(report.lanes.map(l => [l.lane, l]));
    expect(by.protection).toMatchObject({ status: 'FAILED', reason: 'protection boom' });
    expect(by.ticker).toMatchObject({ status: 'SKIPPED', reason: 'protection_not_completed' });
    expect(by.scan).toMatchObject({ status: 'SKIPPED', reason: 'protection_not_completed' });
    expect(ran).not.toContain('ticker');
    expect(ran).not.toContain('scan');
    expect(report.protectionCompleted).toBe(false);
    expect((await checkpointRows()).map(r => r.lane)).not.toContain('ticker');
    expect(await a(`SELECT state FROM "${schema}".brainos_lane_checkpoints WHERE lane='protection'`)).toEqual([{ state: 'FAILED' }]);
    expect(await leasesA.release(fence)).toBe(true);
  });

  it('runs each executor exactly once for a duplicate tick and for two concurrent ticks on two connections', async () => {
    const fence = (await leasesA.acquireOrRenew('engine', 'tick-duplicate', 60_000))!;
    const one = recorder();
    await runDurableLaneTick({ checkpoints: lanesA, fence, cadences: SLOW, executors: one.executors, budgetMs: 10_000 });
    const again = await runDurableLaneTick({ checkpoints: lanesB, fence, cadences: SLOW, executors: one.executors, budgetMs: 10_000 });
    expect(one.ran).toHaveLength(6);
    expect(again.lanes.every(l => l.status === 'SKIPPED' && (l.reason === 'not_due' || l.reason === 'protection_not_completed'))).toBe(true);
    expect(again.protectionCompleted).toBe(false);
    expect(await leasesA.release(fence)).toBe(true);

    await a(`DELETE FROM "${schema}".brainos_lane_checkpoints`);
    const fresh = (await leasesA.acquireOrRenew('engine', 'tick-concurrent', 60_000))!;
    const left = recorder(), right = recorder();
    const [x, y] = await Promise.all([
      runDurableLaneTick({ checkpoints: lanesA, fence: fresh, cadences: SLOW, executors: left.executors, budgetMs: 10_000 }),
      runDurableLaneTick({ checkpoints: lanesB, fence: fresh, cadences: SLOW, executors: right.executors, budgetMs: 10_000 }),
    ]);
    for (const lane of BRAINOS_LANES)
      expect([...left.ran, ...right.ran].filter(l => l === lane), lane).toHaveLength(1);
    for (const lane of BRAINOS_LANES)
      expect([x, y].flatMap(r => r.lanes).filter(l => l.lane === lane && l.status === 'COMPLETED'), lane).toHaveLength(1);
    expect((await checkpointRows()).every(r => r.attempt === '1' && r.state === 'COMPLETED')).toBe(true);
    expect(await leasesA.release(fresh)).toBe(true);
  });

  it('records a throwing executor as FAILED without replay, and the next tick makes a new attempt', async () => {
    const fence = (await leasesA.acquireOrRenew('engine', 'tick-retry', 60_000))!;
    let calls = 0;
    const failing: DurableLaneExecutors = { positionBooks: async () => { calls++; throw new Error('books unavailable'); } };
    const first = await runDurableLaneTick({ checkpoints: lanesA, fence, cadences: IMMEDIATE, executors: failing, budgetMs: 10_000 });
    expect(first.lanes.find(l => l.lane === 'positionBooks')).toMatchObject({ status: 'FAILED', attempt: 1, reason: 'books unavailable' });
    expect(calls).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 5));
    const healthy: DurableLaneExecutors = { positionBooks: async () => { calls++; } };
    const next = await runDurableLaneTick({ checkpoints: lanesB, fence, cadences: IMMEDIATE, executors: healthy, budgetMs: 10_000 });
    expect(next.lanes.find(l => l.lane === 'positionBooks')).toMatchObject({ status: 'COMPLETED', attempt: 2 });
    expect(calls).toBe(2);
    expect(await a(`SELECT attempt::text,state FROM "${schema}".brainos_lane_checkpoints WHERE lane='positionBooks'`))
      .toEqual([{ attempt: '2', state: 'COMPLETED' }]);
    expect(await leasesA.release(fence)).toBe(true);
  });

  it('skips everything for a stale lease after takeover and never claims the old attempt', async () => {
    const old = (await leasesA.acquireOrRenew('engine', 'tick-old-owner', 60_000))!;
    const stale = (await lanesA.schedule('protection', old))!;
    expect(await leasesA.release(old)).toBe(true);
    const successor = (await leasesB.acquireOrRenew('engine', 'tick-successor', 60_000))!;
    expect(successor.epoch).toBe(old.epoch + 1);
    const { ran, executors } = recorder();
    const report = await runDurableLaneTick({ checkpoints: lanesA, fence: old, cadences: SLOW, executors, budgetMs: 10_000 });
    expect(ran).toEqual([]);
    expect(report.lanes).toHaveLength(6);
    expect(report.lanes.every(l => l.status === 'SKIPPED' && l.reason === 'lease_lost')).toBe(true);
    expect(report.protectionCompleted).toBe(false);
    expect(await checkpointRows()).toEqual([]);
    // The stale intent is not claimable by the old fence and is superseded for the successor.
    await expect(lanesA.claim('protection', old, stale.attempt)).rejects.toThrow(/Engine lease lost/);
    const fresh = await runDurableLaneTick({ checkpoints: lanesB, fence: successor, cadences: SLOW, executors, budgetMs: 10_000 });
    expect(fresh.lanes.find(l => l.lane === 'protection')).toMatchObject({ status: 'COMPLETED' });
    expect(await leasesB.release(successor)).toBe(true);
  });

  it('never skips protection for budget but skips entry and background when the budget is exhausted', async () => {
    const fence = (await leasesA.acquireOrRenew('engine', 'tick-budget', 60_000))!;
    let t = 0;
    const ran: BrainosLane[] = [];
    const executors: DurableLaneExecutors = Object.fromEntries(BRAINOS_LANES.map(lane => [lane, async () => { ran.push(lane); t += 1_000; }]));
    const report = await runDurableLaneTick({ checkpoints: lanesA, fence, cadences: SLOW, executors, budgetMs: 10, now: () => t });
    expect(ran).toEqual(['positionBooks', 'protection']);
    for (const lane of ['ticker', 'scan', 'background', 'research'] as const)
      expect(report.lanes.find(l => l.lane === lane)).toMatchObject({ status: 'SKIPPED', reason: 'budget' });
    expect(report).toMatchObject({ protectionCompleted: true, budgetExhausted: true });
    expect((await checkpointRows()).map(r => r.lane)).toEqual(['positionBooks', 'protection']);
    expect(await leasesA.release(fence)).toBe(true);
  });

  it('does not replay a lane after a lost commit acknowledgement on its claim', async () => {
    const fence = (await leasesA.acquireOrRenew('engine', 'tick-lost-ack', 60_000))!;
    const client = new pg.Client({ connectionString: testUrl(), connectionTimeoutMillis: 5000, statement_timeout: 20000 });
    try {
      await client.connect();
      let sawClaim = false, lostAcks = 0;
      const lostAck: PgQuery = async (sql, params = []) => {
        const rows = (await client.query(sql, params)).rows;
        if (/INSERT INTO brainos_lane_checkpoints/.test(sql)) sawClaim = true;
        if (sql === 'COMMIT' && sawClaim) { lostAcks++; throw new Error('injected acknowledgement loss after actual COMMIT'); }
        return rows;
      };
      const uncertain = new PostgresLaneCheckpoints(new PostgresRehearsalSession(lostAck, schema));
      const lost = recorder();
      await expect(runDurableLaneTick({ checkpoints: uncertain, fence, cadences: SLOW, executors: lost.executors, budgetMs: 10_000 }))
        .rejects.toThrow(/outcome unconfirmed/);
      expect(lostAcks).toBe(1);
      expect(lost.ran).toEqual([]);
      // The claim committed (attempt RUNNING). An independent connection must not replay it.
      const retry = recorder();
      const report = await runDurableLaneTick({ checkpoints: lanesB, fence, cadences: SLOW, executors: retry.executors, budgetMs: 10_000 });
      expect(retry.ran).not.toContain('positionBooks');
      expect(report.lanes.find(l => l.lane === 'positionBooks')).toMatchObject({ status: 'SKIPPED', reason: 'not_due' });
      expect(await b(`SELECT attempt::text,state FROM "${schema}".brainos_lane_checkpoints WHERE lane='positionBooks'`))
        .toEqual([{ attempt: '1', state: 'RUNNING' }]);
      expect(await leasesA.release(fence)).toBe(true);
    } finally { await client.end(); }
  });
});
