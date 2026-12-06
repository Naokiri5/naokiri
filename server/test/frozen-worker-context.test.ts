import { beforeEach, describe, expect, it } from 'vitest';
import { freshDb, seedInstrument } from './helpers.js';
import { market } from '../src/market/store.js';
import { buildContext } from '../src/market/scanner.js';
import { detachWorkerContext, freezeWorkerContext, workerContextEvidence, workerContextHash } from '../src/market/workerContext.js';
import { memoryDetail, recordOpportunity, verifyWorkerContextSnapshot } from '../src/ditas/memory.js';
import { runConsensus } from '../src/qci/coordinator.js';
import { commitConsensus } from '../src/qci/committedEvidence.js';
import { decide } from '../src/decision/engine.js';
import { decisionEvidenceDenial } from '../src/decision/commitment.js';
import { run } from '../src/db/db.js';
import { acceptPolicy, DEFAULT_POLICY } from '../src/risk/policy.js';
import { updateControl } from '../src/core/mode.js';
import { ledger, PAPER_ACCOUNT } from '../src/portfolio/ledger.js';
import type { Candidate } from '../src/workers/types.js';

let instrumentId: string;
let price: number;
function candidate(): Candidate {
  return {
    id: 'snapshot-fixture-candidate', eventId: 'snapshot-fixture-event', traceId: 'snapshot-fixture-trace',
    instrumentId, symbol: 'ETHUSDT', base: 'ETH', market: 'crypto', venue: 'binance',
    strategyId: 'trend_pullback', strategyVersion: '1.0.0', interval: '1h', regime: 'TREND_UP', createdAt: Date.now(),
    signal: { direction: 'long', entryRef: price, stop: price * 0.95, targets: [{ r: 2, fraction: 1 }],
      maxHoldBars: 48, trailAfterR: 1, trigger: 'fixture', invalidation: 'fixture', reasons: ['synthetic fixture'] },
  };
}

describe('canonical frozen worker observation', () => {
  beforeEach(() => {
    freshDb(); market.reset(); seedInstrument('BTCUSDT');
    const seeded = seedInstrument('ETHUSDT', { seed: 2 }); instrumentId = seeded.inst.id; price = seeded.last;
    acceptPolicy('owner', DEFAULT_POLICY); updateControl('owner', { mode: 'PAPER' }); ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
  });

  it('detaches shared feature, candidate and auxiliary data before freezing the enriched observation', () => {
    const c = candidate(), captured = buildContext(c);
    const live = market.deep.get(instrumentId)!.engines['1h'].last!;
    const original = live.close;
    const frozen = freezeWorkerContext({ ...captured, memorySnapshotId: 'fixture-reference' });
    expect(frozen.memorySnapshotId).toBe('fixture-reference');
    expect(frozen.f['1h']).not.toBe(live);
    expect(frozen.candidate).not.toBe(c);
    expect(frozen.candidate.signal.targets).not.toBe(c.signal.targets);
    expect(Object.isFrozen(frozen.candidate.signal.targets[0])).toBe(true);
    expect(Object.isFrozen(frozen.quality.issues)).toBe(true);
    expect(Object.isFrozen(frozen.f['1h'])).toBe(true);
    expect(freezeWorkerContext(frozen)).toBe(frozen);
    live.close = original * 2;
    c.signal.targets[0].r = 999;
    captured.quality.issues.push('later mutation');
    expect(frozen.f['1h']!.close).toBe(original);
    expect(frozen.candidate.signal.targets[0].r).toBe(2);
    expect(frozen.quality.issues).not.toContain('later mutation');
    expect(() => { frozen.candidate.signal.stop = 1; }).toThrow();
    expect(Object.isFrozen(live)).toBe(false);
  });

  it('hashes complete allowed observations deterministically and preserves unavailable history', () => {
    const ctx = buildContext(candidate());
    const original = workerContextHash(ctx);
    const explicitScope = freezeWorkerContext({ ...ctx, candidate: { ...ctx.candidate, product: 'PERPETUAL', hypothesisSide: 'SHORT' } });
    expect(explicitScope.candidate).toMatchObject({ product: 'PERPETUAL', hypothesisSide: 'SHORT' });
    expect(workerContextHash(explicitScope)).not.toBe(original);
    const reordered = Object.fromEntries(Object.entries(ctx).reverse()) as typeof ctx;
    expect(workerContextHash({ ...reordered, memorySnapshotId: 'different-link' })).toBe(original);
    Object.assign(ctx.f['1h']!, { extraCredential: 'fixture-private-field' });
    expect(workerContextHash(ctx)).toBe(original);
    expect(JSON.stringify(workerContextEvidence(ctx))).not.toContain('fixture-private-field');
    const missing = detachWorkerContext(ctx);
    missing.f['1h']!.ema200 = NaN;
    const frozen = freezeWorkerContext(missing);
    expect(Number.isNaN(frozen.f['1h']!.ema200)).toBe(true);
    const evidence = workerContextEvidence(frozen);
    expect(evidence.context).toMatchObject({ f: { '1h': { ema200: null } } });
    expect(evidence.unavailableNumbers).toContainEqual({ path: ['f', '1h', 'ema200'], value: 'NaN' });
    expect(workerContextHash(frozen)).not.toBe(original);
    const different = detachWorkerContext(missing);
    different.f['1h']!.ema200 = Infinity;
    expect(workerContextHash(different)).not.toBe(workerContextHash(frozen));
    expect(workerContextHash({ ...ctx, breadth: { universe: 100, advancers: 90, decliners: 10, asOf: Date.now() } })).not.toBe(original);
  });

  it('does not authorize a new context-hashed verdict without a persisted pre-QCI snapshot', async () => {
    const ctx = freezeWorkerContext(buildContext(candidate()));
    const observed = await runConsensus(ctx);
    const favorable = { ...observed, consensus_id: observed.consensus_id + '_fixture',
      state: 'STRONG_CONSENSUS' as const, weighted_support: 0.9, weighted_opposition: 0,
      domains: observed.domains.map(d => ({ ...d, score: 1, support: 1, oppose: 0, abstain: 0 })) };
    favorable.commit_receipt = commitConsensus(favorable, []);
    expect(decide(ctx.candidate, ctx, favorable, { trades: 100, expectancyR: 0.2 }, 0).finalDecision).not.toBe('ENTER');
  });

  it('binds a persisted worker observation to the decision and rejects changed inputs or snapshot bytes', async () => {
    const captured = buildContext(candidate());
    const c = captured.candidate;
    const proposal = recordOpportunity({ kind: 'PROPOSAL', instrumentId, strategyId: c.strategyId,
      dedupeKey: 'proposal:' + c.id, reason: 'synthetic fixture', candidate: c, ctx: captured });
    const snapshotId = proposal.snapshotId!;
    const ctx = freezeWorkerContext({ ...captured, memorySnapshotId: snapshotId });
    const hash = workerContextHash(ctx);
    expect(memoryDetail(proposal.id)!.snapshot).toMatchObject({
      workerContextHash: hash, workerContextEvidence: workerContextEvidence(ctx),
    });
    expect(verifyWorkerContextSnapshot(snapshotId, instrumentId, hash)).toBe(true);
    const observed = await runConsensus(ctx);
    expect(observed.context_hash).toBe(hash);
    // Synthetic favorable consensus for testing the execution binding, not market performance.
    const favorable = { ...observed, consensus_id: observed.consensus_id + '_fixture',
      state: 'STRONG_CONSENSUS' as const, weighted_support: 0.9, weighted_opposition: 0,
      domains: observed.domains.map(d => ({ ...d, score: 1, support: 1, oppose: 0, abstain: 0 })) };
    favorable.commit_receipt = commitConsensus(favorable, []);
    const statistics = { trades: 100, expectancyR: 0.2 };
    const report = decide(ctx.candidate, ctx, favorable, statistics, 0);
    expect(report).toMatchObject({ decision: 'PAPER_TRADE', consensus: { contextHash: hash, memorySnapshotId: snapshotId } });
    expect(decisionEvidenceDenial(report, Date.now())).toBeNull();

    const changed = detachWorkerContext(ctx);
    changed.candidate.signal.stop *= 0.999;
    expect(decide(changed.candidate, changed, favorable, statistics, 0).finalDecision).not.toBe('ENTER');
    run('DROP TRIGGER ditas_snapshots_no_update');
    run("UPDATE ditas_snapshots SET payload=json_set(payload,'$.workerContextHash','altered') WHERE id=?", snapshotId);
    expect(verifyWorkerContextSnapshot(snapshotId, instrumentId, hash)).toBe(false);
    expect(decisionEvidenceDenial(report, Date.now())).toBe('QCI_COMMITTED_EVIDENCE_UNVERIFIED');
  });
});
