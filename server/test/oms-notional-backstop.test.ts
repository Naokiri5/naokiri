/**
 * The OMS re-checks the position notional cap at the executed price. Through the normal depth walk that check cannot
 * fire: the gate sizes the cap at the worst permitted entry, and the slippage check bounds the fill below it. This file
 * forces the fill above the cap through a module seam so the backstop itself stays covered.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const seam = vi.hoisted(() => ({ extraSlipFrac: 0 }));
vi.mock('../src/market/quality.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/market/quality.js')>();
  return {
    ...real,
    walkBook: (...args: Parameters<typeof real.walkBook>) => {
      const w = real.walkBook(...args);
      // Inflate only the fill price; impactBps stays inside the slippage policy so the backstop is the guard that acts.
      return w && { ...w, slipFrac: w.slipFrac + seam.extraSlipFrac };
    },
  };
});

const { freshDb, seedInstrument } = await import('./helpers.js');
const { acceptPolicy, DEFAULT_POLICY } = await import('../src/risk/policy.js');
const { updateControl } = await import('../src/core/mode.js');
const { ledger, PAPER_ACCOUNT, accountState, openPositions } = await import('../src/portfolio/ledger.js');
const { submitFixtureEntry: submitEntry } = await import('./entryFixtures.js');
const { market } = await import('../src/market/store.js');
const { all } = await import('../src/db/db.js');
const riskGate = await import('../src/risk/gate.js');
const { toUnits, fromUnits } = await import('../src/portfolio/money.js');

function report(id: string, last: number) {
  return { id: 'dec_backstop', createdAt: new Date().toISOString(), candidateId: 'cand_backstop', traceId: 'tr', asset: id.split(':')[2],
    instrumentId: id, market: 'crypto', venue: 'binance', strategy: { id: 'trend_pullback', version: '1.0.0' }, regime: 'TREND_UP',
    entryRef: last, stopLoss: last * 0.97, takeProfit: [{ price: last * 1.045, fraction: 0.5, r: 1.5 }, { price: last * 1.09, fraction: 0.5, r: 3 }],
    consensus: { id: 'q', state: 'STRONG_CONSENSUS', support: 0.7, opposition: 0.1, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    decision: 'PAPER_TRADE', opportunity: { score: 70, version: 'v', factors: [], missing: [] } } as never;
}

describe('OMS notional backstop', () => {
  let id = ''; let last = 0;
  beforeEach(() => {
    seam.extraSlipFrac = 0;
    freshDb(); market.reset(); ({ inst: { id }, last } = seedInstrument('ETHUSDT', { seed: 2 }) as never);
    acceptPolicy('owner', { ...DEFAULT_POLICY, maxPositionNotionalPct: 1 });
    updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
  });

  it('refuses a fill above the cap at the executed price and books nothing', () => {
    // 1% above the best ask exceeds the 20 bps headroom the gate sized for.
    seam.extraSlipFrac = 0.01;
    const result = submitEntry(report(id, last), 'bot');
    expect(result).toMatchObject({ ok: false });
    expect(result.reason).toMatch(/^POSITION_NOTIONAL_LIMIT/);
    expect(openPositions()).toHaveLength(0);
    expect(all('SELECT id FROM fills')).toHaveLength(0);
    expect(all("SELECT id FROM ledger_entries WHERE kind != 'DEPOSIT'")).toHaveLength(0);
    expect(accountState().cash).toBe(10_000);
  });

  it('checks the independently rounded BUY and FEE debits against exact cash under the write lock', () => {
    // This is a final-defense test: freeze the upstream sizing, as if it were stale.
    // The real gate usually leaves cash headroom. The book and canonical settlement still run.
    const ask = market.price(id)!.ask!;
    const desiredNotional = 100.000005005001;
    const qty = desiredNotional / ask;
    const notional = ask * qty;
    const fee = notional * DEFAULT_POLICY.feeRate;
    const cashUnits = toUnits(notional + fee);
    const debitUnits = toUnits(notional) + toUnits(fee);
    expect(debitUnits).toBe(cashUnits + 1);
    expect(notional + fee).toBeLessThanOrEqual(fromUnits(cashUnits) + 1e-9);
    ledger(PAPER_ACCOUNT, 'WITHDRAW', fromUnits(cashUnits) - 10_000);
    const original = riskGate.evaluateRisk({ instrumentId: id, strategyId: 'trend_pullback',
      strategyVersion: '1.0.0', side: 'buy', entryPrice: last, stopPrice: last * 0.97,
      idempotencyKey: 'entry-cand_backstop', traceId: 'tr' }, Date.now());
    const spy = vi.spyOn(riskGate, 'evaluateRisk').mockReturnValue({ ...original, decision: 'ALLOW', sizing: {
      ...original.sizing!, qty, limitPrice: ask * 1.002, maxCost: 120, maxNotional: 120,
      conservativeStopFill: last * 0.96, riskBudget: 100, remainingOpenRisk: 100,
    } });
    try {
      const result = submitEntry(report(id, last), 'bot');
      expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/^INSUFFICIENT_CASH/) });
      expect(all('SELECT id FROM fills')).toHaveLength(0);
      expect(openPositions()).toHaveLength(0);
      expect(accountState().cash).toBe(fromUnits(cashUnits));
    } finally { spy.mockRestore(); }
  });

  it('accepts the same capped entry without the seam', () => {
    expect(submitEntry(report(id, last), 'bot')).toMatchObject({ ok: true });
  });
});
