import { submitFixtureEntry } from './entryFixtures.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freshDb, promoteStrategiesWithEvidence, seedInstrument, setBook } from './helpers.js';
import { closeDb, openDb, get, run } from '../src/db/db.js';
import { market } from '../src/market/store.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { cashBalance, ledger, PAPER_ACCOUNT, openPositions } from '../src/portfolio/ledger.js';
import { monitorPositions, executeExit, closeAllPositions } from '../src/exec/oms.js';
import { setCrashHook } from '../src/exec/crashpoint.js';
import { paperSettlementCursor } from '../src/exec/fillEvents.js';
import { acquireOrRenewLease, LeaseLostError } from '../src/ops/lease.js';
import { evaluateRisk } from '../src/risk/gate.js';
import { seedStrategies } from '../src/lab/lab.js';
import { listIncidents, acknowledgeIncident, reportUnprotected, REALERT_MS } from '../src/exec/incidents.js';
import type { DecisionReport } from '../src/decision/engine.js';

/** P0 execution safety: a position that cannot be exited becomes a persistent, de-duplicated, owner-acknowledged incident. */
function report(id: string, last: number): DecisionReport {
  const cid = `cand_${Math.random().toString(36).slice(2)}`;
  return { id: `dec_${cid}`, candidateId: cid, traceId: 'tr', asset: id.split(':')[2], instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } as any } as DecisionReport;
}
const notifications = () => get<{ n: number }>("SELECT COUNT(*) n FROM notifications WHERE severity='CRITICAL' AND title LIKE 'Protection unverified%'")!.n;
const stale = (id: string) => { market.deep.get(id)!.book!.ts = Date.now() - 10 * 60_000; market.tickers.get(id)!.receivedAt = Date.now() - 10 * 60_000; };
const riskFor = (id: string, last: number) => evaluateRisk({ instrumentId: id, strategyId: 'trend_pullback', side: 'buy', entryPrice: last, stopPrice: last * 0.97, idempotencyKey: `k${Math.random()}`, traceId: 't' });

describe('protection incidents', () => {
  let id = ''; let last = 0;
  beforeEach(() => {
    freshDb(); market.reset(); ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any);
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    expect(submitFixtureEntry(report(id, last), 'bot').ok).toBe(true);
  });

  it('provider outage: keeps the position open, opens one incident, alerts once and blocks new entries on the instrument', () => {
    stale(id); monitorPositions(); monitorPositions(); monitorPositions(); // repeated detections (retries)
    expect(openPositions()).toHaveLength(1);
    const inc = listIncidents(); expect(inc).toHaveLength(1);
    expect(inc[0]).toMatchObject({ status: 'OPEN', occurrences: 3 }); expect(inc[0].reason).toMatch(/stale|future-dated|missing/);
    expect(notifications()).toBe(1); // de-duplicated
    expect(riskFor(id, last).reasonCodes.join(' ')).toMatch(/PROTECTION_INCIDENT_OPEN/);
  });

  it('blocks entries across the account until the open position incident recovers', () => {
    const next = seedInstrument('SOLUSDT', { seed: 3 });
    expect(riskFor(next.inst.id, next.last).decision).toBe('ALLOW');
    const incident = reportUnprotected(openPositions()[0], 'previous protective exit did not execute');

    const denied = riskFor(next.inst.id, next.last);
    expect(denied.decision).toBe('DENY');
    expect(denied.reasonCodes).toContain(`PROTECTION_INCIDENT_OPEN:${incident}`);
    expect(submitFixtureEntry(report(next.inst.id, next.last), 'bot')).toMatchObject({ ok: false,
      reason: expect.stringContaining(`PROTECTION_INCIDENT_OPEN:${incident}`) });
    expect(openPositions()).toHaveLength(1);

    monitorPositions();
    expect(listIncidents()[0]).toMatchObject({ id: incident, status: 'RECOVERED' });
    expect(riskFor(next.inst.id, next.last).decision).toBe('ALLOW');
  });

  it('re-alerts only after the re-alert interval', () => {
    const pos = openPositions()[0]; const t0 = Date.now();
    reportUnprotected(pos, 'no book', t0); reportUnprotected(pos, 'no book', t0 + 1000);
    expect(notifications()).toBe(1);
    reportUnprotected(pos, 'no book', t0 + REALERT_MS + 1);
    expect(notifications()).toBe(2); expect(listIncidents()).toHaveLength(1);
  });

  it('a manual exit without a book is refused and recorded as the same incident (duplicate event)', () => {
    const pos = openPositions()[0]; stale(id);
    expect(executeExit(pos.id, pos.qty, 'MANUAL_CLOSE')).toBeNull(); monitorPositions();
    expect(listIncidents()).toHaveLength(1); expect(listIncidents()[0].occurrences).toBe(2);
  });

  it('an exit that throws rolls back, opens an incident, and close-all reports the failure instead of aborting', () => {
    const pos = openPositions()[0];
    setCrashHook((point) => { if (point === 'exit.precommit') throw new Error('disk I/O error'); });
    try {
      const r = closeAllPositions('owner', 'CLOSE ALL');
      expect(r.state).toBe('FAILED');
      expect(r.results).toEqual([{ positionId: pos.id, result: null, error: 'disk I/O error' }]);
    } finally { setCrashHook(null); }
    expect(openPositions()).toHaveLength(1);
    expect(listIncidents()[0]).toMatchObject({ status: 'OPEN' });
    expect(listIncidents()[0].reason).toMatch(/exit failed: disk I\/O error/);
    expect(() => { setCrashHook((point) => { if (point === 'exit.precommit') throw new Error('boom'); }); executeExit(pos.id, pos.qty, 'MANUAL_CLOSE'); }).toThrow('boom');
    setCrashHook(null);
    expect(closeAllPositions('owner', 'CLOSE ALL').state).toBe('CONFIRMED');
  });

  it('delayed (future-dated) quote is treated as unusable', () => {
    const future = Date.now() + 10 * 60_000; market.tickers.get(id)!.receivedAt = future; market.tickers.get(id)!.providerTs = future;
    monitorPositions();
    expect(listIncidents()[0]?.status).toBe('OPEN');
  });

  it.each(['{malformed', '{"qtyInit":1,"targets":[{"price":0,"fraction":0.5,"done":false}]}'])
    ('isolates malformed exit evidence and still protects the next position (%s)', (targets) => {
      const checkAt = 1_900_000_000_000;
      const first = openPositions()[0];
      const second = seedInstrument('SOLUSDT', { seed: 4 });
      const secondEntry = submitFixtureEntry(report(second.inst.id, second.last), 'bot');
      expect(secondEntry.ok).toBe(true);
      run('UPDATE positions SET targets=?, opened_at=1 WHERE id=?', targets, first.id);
      setBook(id, last * 0.96, checkAt);
      setBook(second.inst.id, second.last * 0.96, checkAt);

      monitorPositions(checkAt);

      expect(listIncidents()).toMatchObject([{ position_id: first.id, status: 'OPEN' }]);
      expect(openPositions()).toMatchObject([{ id: first.id, targets, qty: first.qty }]);
      expect(get('SELECT status, exit_reason FROM positions WHERE id=?', secondEntry.positionId)).toEqual({ status: 'CLOSED', exit_reason: 'STOP' });
    });

  it('rolls back a protective exit when the lease expires at the commit boundary', () => {
    const checkAt = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(checkAt);
    const counts = () => get('SELECT (SELECT COUNT(*) FROM orders) AS orders, (SELECT COUNT(*) FROM fills) AS fills, (SELECT COUNT(*) FROM ledger_entries) AS ledgerRows');
    const before = { positions: openPositions(), counts: counts(), cash: cashBalance(PAPER_ACCOUNT), cursor: paperSettlementCursor() };
    try {
      const fence = acquireOrRenewLease('engine', 'protection-test', 1000)!;
      setBook(id, last * 0.96, checkAt);
      setCrashHook((point) => { if (point === 'monitor.precommit') clock.mockReturnValue(checkAt + 1001); });

      expect(() => monitorPositions(checkAt, fence)).toThrow(LeaseLostError);

      expect(openPositions()).toEqual(before.positions);
      expect(counts()).toEqual(before.counts);
      expect(cashBalance(PAPER_ACCOUNT)).toBe(before.cash);
      expect(paperSettlementCursor()).toBe(before.cursor);
      expect(listIncidents()).toEqual([]);
    } finally {
      setCrashHook(null);
      clock.mockRestore();
    }
  });

  it('recovery: fresh data moves it to RECOVERED, lifts the entry block, and the owner must acknowledge with a note', () => {
    stale(id); monitorPositions(); const inc = listIncidents()[0];
    expect(() => acknowledgeIncident('owner', inc.id, 'trying early')).toThrow(/still OPEN/);
    setBook(id, last); market.tickers.get(id)!.receivedAt = Date.now(); monitorPositions();
    expect(listIncidents()[0]).toMatchObject({ id: inc.id, status: 'RECOVERED' });
    expect(riskFor(id, last).reasonCodes.join(' ')).not.toMatch(/PROTECTION_INCIDENT_OPEN/);
    expect(() => acknowledgeIncident('bot', inc.id, 'x x x')).toThrow(/owner/);
    expect(() => acknowledgeIncident('owner', inc.id, '   ')).toThrow(/note/);
    expect(acknowledgeIncident('owner', inc.id, 'provider recovered; stop verified')).toMatchObject({ status: 'ACKNOWLEDGED', acknowledged_by: 'owner' });
    expect(listIncidents()).toHaveLength(0); expect(listIncidents(true)).toHaveLength(1);
    // a new outage after acknowledgement opens a new incident
    stale(id); monitorPositions(); expect(listIncidents()).toHaveLength(1); expect(listIncidents()[0].id).not.toBe(inc.id);
  });

  it('a fresh ticker alone does not recover the incident while the book is too thin to exit', () => {
    stale(id); monitorPositions(); expect(listIncidents()[0].status).toBe('OPEN');
    setBook(id, last); market.tickers.get(id)!.receivedAt = Date.now(); // data fresh again…
    market.deep.get(id)!.book!.bids = [[last * 0.999, 1e-6]]; // …but nowhere near enough depth for the position
    monitorPositions();
    expect(listIncidents()[0].status).toBe('OPEN'); expect(riskFor(id, last).reasonCodes.join(' ')).toMatch(/PROTECTION_INCIDENT_OPEN/);
  });
  it('acknowledgement is atomic with its audit record', () => {
    stale(id); monitorPositions(); setBook(id, last); market.tickers.get(id)!.receivedAt = Date.now(); monitorPositions();
    const inc = listIncidents()[0]; expect(inc.status).toBe('RECOVERED');
    acknowledgeIncident('owner', inc.id, 'verified after recovery');
    expect(get<{ n: number }>("SELECT COUNT(*) n FROM audit_log WHERE action='risk.incident.ack'")!.n).toBe(1);
  });
  it('a position closed some other way does not leave an OPEN incident behind', () => {
    stale(id); monitorPositions(); const pos = openPositions()[0];
    run("UPDATE positions SET status='CLOSED', closed_at=? WHERE id=?", Date.now(), pos.id);
    monitorPositions(); expect(listIncidents()[0].status).toBe('RECOVERED');
  });
});

describe('protection incidents survive a restart', () => {
  const folders: string[] = [];
  afterEach(() => { closeDb(); for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true }); });
  it('an OPEN incident is still OPEN and still blocks entries after closing and reopening the database', () => {
    const folder = mkdtempSync(join(tmpdir(), 'mia-incidents-')); folders.push(folder); const dbPath = join(folder, 'mia.sqlite');
    closeDb(); openDb(dbPath); market.reset();
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 2 }) as any;
    seedStrategies(); promoteStrategiesWithEvidence(); acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
    expect(submitFixtureEntry(report(inst.id, last), 'bot').ok).toBe(true);
    stale(inst.id); monitorPositions();
    closeDb(); openDb(dbPath); // restart
    expect(listIncidents()[0]).toMatchObject({ status: 'OPEN', instrument: inst.id });
    stale(inst.id); monitorPositions(); expect(notifications()).toBe(1); // no duplicate alert after restart
    expect(riskFor(inst.id, last).reasonCodes.join(' ')).toMatch(/PROTECTION_INCIDENT_OPEN/);
  });
});
