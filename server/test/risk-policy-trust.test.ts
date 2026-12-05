import { beforeEach, describe, expect, it } from 'vitest';
import { updateControl } from '../src/core/mode.js';
import { run } from '../src/db/db.js';
import { market } from '../src/market/store.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import { evaluateRisk } from '../src/risk/gate.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { freshDb, seedInstrument } from './helpers.js';

describe('canonical stored risk policy', () => {
  let instrumentId: string;
  let entryPrice: number;
  beforeEach(() => {
    freshDb();
    market.reset();
    const asset = seedInstrument('ETHUSDT', { seed: 2 });
    instrumentId = asset.inst.id;
    entryPrice = asset.last;
    acceptPolicy('owner', DEFAULT_POLICY);
    updateControl('owner', { mode: 'PAPER' });
    ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
  });

  it.each([
    ['daily loss above weekly loss', { dailyLossPct: 9, weeklyLossPct: 8 }],
    ['drawdown warning above halt', { drawdownWarnPct: 10, drawdownHaltPct: 8 }],
    ['per-trade risk above portfolio cap', { riskPerTradePct: 2, maxOpenRiskPct: 1 }],
    ['combined reserves above 100%', { minUnallocatedReservePct: 80, minSettlementReservePct: 30 }],
    ['frequency window without a cap', { entryFrequencyWindowMs: 10_000 }],
  ])('rejects a persisted policy with %s before sizing', (_description, patch) => {
    const proposal = { instrumentId, strategyId: 'trend_pullback', side: 'buy' as const, entryPrice,
      stopPrice: entryPrice * 0.97, idempotencyKey: 'stored-policy-fixture', traceId: 'trace' };
    expect(evaluateRisk(proposal).decision).toBe('ALLOW');

    const invalid = { ...DEFAULT_POLICY, ...patch };
    expect(() => acceptPolicy('owner', invalid)).toThrow();
    run('UPDATE risk_policy_versions SET policy=? WHERE version=1', JSON.stringify(invalid));

    expect(evaluateRisk(proposal)).toMatchObject({ decision: 'DENY', policyVersion: 1, sizing: null,
      reasonCodes: ['POLICY_INVALID: stored risk policy fails validation'] });
  });
});
