import { describe, it, expect, beforeAll, vi } from 'vitest';
import { freshDb, seedInstrument } from './helpers.js';
import { buildContext } from '../src/market/scanner.js';
import { runConsensus, validatePacket, aggregate, QCI_POLICY } from '../src/qci/coordinator.js';
import { dispatch, POOL, quarantined, releaseQuarantine } from '../src/workers/runtime.js';
import { WORKERS } from '../src/workers/registry.js';
import { WorkerLaneScheduler } from '../src/workers/laneScheduler.js';
import { EvidencePacket } from '../src/qci/schemas.js';
import { sign } from '../src/core/signing.js';
import { market } from '../src/market/store.js';
import { INTERVAL_MS } from '../src/market/types.js';
import { get, getDb } from '../src/db/db.js';
import { commitConsensus, committedConsensus } from '../src/qci/committedEvidence.js';
import { decide } from '../src/decision/engine.js';
import type { Candidate } from '../src/workers/types.js';

function candidate(id: string, last: number): Candidate {
  return { id: `cand_${Math.random().toString(36).slice(2, 10)}`, eventId: 'ev1', traceId: 'tr1', instrumentId: id, symbol: id.split(':')[2], base: id.split(':')[2].replace('USDT', ''), market: 'crypto', venue: 'binance', strategyId: 'trend_pullback', strategyVersion: '1.0.0', interval: '1h',
    signal: { direction: 'long', entryRef: last, stop: last * 0.97, targets: [{ r: 1.5, fraction: 0.5 }, { r: 3, fraction: 0.5 }], maxHoldBars: 48, trailAfterR: 1, trigger: 't', invalidation: 'i', reasons: [] }, regime: 'TREND_UP', createdAt: Date.now() };
}
describe('QCI (Part 29)', () => {
  beforeAll(() => { freshDb(); market.reset(); seedInstrument('BTCUSDT'); });
  it('every applicable worker returns a schema-valid, signed packet', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const ctx = buildContext(candidate(inst.id, last));
    const { eligible, results } = await dispatch(ctx);
    expect(WORKERS).toHaveLength(100);
    expect(eligible).toBe(94); // 6 on-chain workers not applicable to CEX spot
    for (const r of results) { expect('failed' in r).toBe(false); expect(EvidencePacket.safeParse((r as any).packet).success).toBe(true); }
  });
  it('runs mandatory workers even if a stale quarantine entry exists, but not quarantined optional workers', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const mandatory = WORKERS.find(w => w.mandatory)!;
    const optional = WORKERS.find(w => !w.mandatory && w.domain !== 'onchain')!;
    quarantined.add(mandatory.id); quarantined.add(optional.id);
    try {
      const result = await dispatch(buildContext(candidate(inst.id, last)));
      const evaluated = result.results.map(r => 'failed' in r ? r.worker_id : r.packet.worker_id);
      expect(evaluated).toContain(mandatory.id);
      expect(evaluated).not.toContain(optional.id);
      expect(result.quarantined).toBe(1);
      expect(quarantined.has(mandatory.id)).toBe(false);
    } finally {
      releaseQuarantine('owner', mandatory.id); releaseQuarantine('owner', optional.id);
    }
  });

  it('blocks every cycle if an applicable mandatory evaluator fails, and never quarantines it', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const mandatory = WORKERS.find(w => w.mandatory && w.canVeto)!;
    const spy = vi.spyOn(mandatory, 'evaluate').mockImplementation(() => { throw new Error('synthetic failure'); });
    try {
      for (let i = 0; i <= POOL.quarantineAfterFailures; i++) {
        const c = candidate(inst.id, last), ctx = buildContext(c);
        const rec = await runConsensus(ctx);
        expect(['NO_QUORUM', 'VETOED']).toContain(rec.state);
        expect(rec.missing_inputs).toContain(`mandatory worker without decisive evidence: ${mandatory.id}`);
        expect(decide(c, ctx, rec, null, 0).finalDecision).not.toBe('ENTER');
        expect(quarantined.has(mandatory.id)).toBe(false);
      }
      expect(spy).toHaveBeenCalledTimes(POOL.quarantineAfterFailures + 1);
    } finally { spy.mockRestore(); releaseQuarantine('owner', mandatory.id); }
  });

  it('never quarantines an optional worker for queue saturation, but still quarantines a faulty one', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const optional = WORKERS.find(w => !w.mandatory && w.domain !== 'onchain' && w.policy.computeLane !== 'COLD')!;
    const saturated = vi.spyOn(WorkerLaneScheduler.prototype, 'schedule').mockImplementation(() => Promise.reject(new Error('QUEUE_FULL')));
    try {
      for (let i = 0; i <= POOL.quarantineAfterFailures; i++) {
        const c = candidate(inst.id, last), ctx = buildContext(c);
        const rec = await runConsensus(ctx);
        expect(rec.state).toBe('NO_QUORUM');
        expect(decide(c, ctx, rec, null, 0).finalDecision).not.toBe('ENTER');
      }
      expect(quarantined.has(optional.id)).toBe(false);
    } finally { saturated.mockRestore(); }

    const faulty = vi.spyOn(optional, 'evaluate').mockImplementation(() => { throw new Error('synthetic fault'); });
    try {
      for (let i = 0; i < POOL.quarantineAfterFailures; i++) await dispatch(buildContext(candidate(inst.id, last)));
      expect(quarantined.has(optional.id)).toBe(true);
    } finally { faulty.mockRestore(); releaseQuarantine('owner', optional.id); }
  });

  it('denies actionable consensus on an abstaining or schema-invalid mandatory worker', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const mandatory = WORKERS.find(w => w.mandatory && w.canVeto)!;
    const spy = vi.spyOn(mandatory, 'evaluate');
    try {
      for (const result of [
        { stance: 'ABSTAIN', features: {}, reasons: ['required feed missing'] },
        { stance: 'INVALID', features: {}, reasons: ['invalid result'] },
        { stance: 'SUPPORT', reasons: ['malformed result without features'] },
      ]) {
        spy.mockReturnValue(result as ReturnType<typeof mandatory.evaluate>);
        const c = candidate(inst.id, last), ctx = buildContext(c);
        const rec = await runConsensus(ctx);
        expect(['NO_QUORUM', 'VETOED']).toContain(rec.state);
        expect(rec.missing_inputs).toContain(`mandatory worker without decisive evidence: ${mandatory.id}`);
        expect(decide(c, ctx, rec, null, 0).finalDecision).not.toBe('ENTER');
      }
    } finally { spy.mockRestore(); }
  });

  it('rejects forged, replayed, and out-of-scope packets', async () => {
    const { inst, last } = seedInstrument('SOLUSDT', { seed: 5 });
    const c = candidate(inst.id, last); const { results } = await dispatch(buildContext(c));
    const good = results[0] as any;
    expect(typeof validatePacket(good, c.id)).toBe('object');
    expect(validatePacket(good, c.id)).toBe('REPLAY');
    const forged = { packet: { ...good.packet, packet_id: 'ev_forged0001', stance: 'SUPPORT' }, sig: good.sig };
    expect(validatePacket(forged, c.id)).toBe('SIGNATURE_INVALID');
    const other = { packet: { ...good.packet, packet_id: 'ev_other00001' } }; (other as any).sig = sign(other.packet);
    expect(validatePacket(other, 'cand_different')).toBe('SCOPE_MISMATCH');
    expect(validatePacket({ packet: { foo: 1 }, sig: 'x' }, c.id)).toBe('SCHEMA_INVALID');
  });
  it('rejects signed stale and future-dated evidence before marking it replayed', async () => {
    const { inst, last } = seedInstrument('SOLUSDT', { seed: 5 });
    const c = candidate(inst.id, last);
    const { results } = await dispatch(buildContext(c));
    const good = results.find(r => !('failed' in r));
    if (!good || 'failed' in good) throw new Error('missing signed fixture');
    const now = Date.parse(good.packet.analysis_timestamp);
    const signedAt = (at: number, packetId: string) => {
      const packet = { ...good.packet, packet_id: packetId, analysis_timestamp: new Date(at).toISOString(), expires_at: new Date(at + QCI_POLICY.validityMs).toISOString() };
      return { packet, sig: sign(packet) };
    };
    const future = signedAt(now + 1, 'ev_future_test');
    const expired = signedAt(now - QCI_POLICY.validityMs, 'ev_expired_test');
    const fresh = signedAt(now - QCI_POLICY.validityMs + 1, 'ev_fresh_test');
    expect(validatePacket(future, c.id, now)).toBe('EVIDENCE_FUTURE');
    expect(validatePacket(expired, c.id, now)).toBe('EVIDENCE_EXPIRED');
    expect(validatePacket(fresh, c.id, Number.NaN)).toBe('EVIDENCE_CLOCK_INVALID');
    expect(typeof validatePacket(fresh, c.id, now)).toBe('object');
    expect(typeof validatePacket(future, c.id, now + 1)).toBe('object');
  });

  it('dependency groups are not independent votes', () => {
    const base: any = { evidence_domain: 'trend', stance: 'SUPPORT' };
    const ten = Array.from({ length: 10 }, () => ({ ...base, dependency_group: 'same' }));
    const one = [{ ...base, dependency_group: 'same' }];
    const a = aggregate(ten, new Set(['trend'])), b = aggregate(one, new Set(['trend']));
    expect(a.weightedSupport).toBe(b.weightedSupport);
  });
  it('retains dissent within a domain even when its net stance supports entry', () => {
    const packet = (dependency_group: string, stance: 'SUPPORT' | 'OPPOSE') =>
      ({ evidence_domain: 'trend', dependency_group, stance }) as EvidencePacket;
    const domains = new Set(['trend']);
    const mixed = aggregate([packet('a', 'SUPPORT'), packet('b', 'SUPPORT'), packet('c', 'SUPPORT'), packet('d', 'OPPOSE')], domains);
    expect(mixed.weightedSupport).toBeCloseTo(0.5 * 0.16 / 0.96);
    expect(mixed.weightedOpposition).toBeCloseTo(0.25 * 0.16 / 0.96);
    const same = aggregate([packet('a', 'SUPPORT'), packet('a', 'OPPOSE')], domains);
    expect(same.weightedSupport).toBe(0);
    expect(same.weightedOpposition).toBeCloseTo(0.5 * 0.16 / 0.96);
    expect(aggregate(Array.from({ length: 30 }, () => packet('a', 'SUPPORT')), domains).weightedSupport).toBeCloseTo(0.16 / 0.96);
  });
  it('excludes policy support and requires independent predictive groups and domains', () => {
    const pkt = (evidence_domain: string, dependency_group: string, stance: string, evidence_class = 'PREDICTIVE') =>
      ({ evidence_domain, dependency_group, stance, evidence_class }) as EvidencePacket;
    const domains = new Set(['trend', 'momentum', 'risk', 'execution']);
    const base = [pkt('trend', 'shared', 'SUPPORT'), pkt('momentum', 'shared', 'SUPPORT')];
    const a = aggregate(base, domains);
    expect(a.predictiveGroups).toBe(1);
    expect(a.predictiveDomains).toBe(2);
    const policy = aggregate([...base, pkt('risk', 'policy', 'SUPPORT', 'POLICY'),
      pkt('execution', 'policy2', 'SUPPORT', 'POLICY')], domains);
    expect(policy.weightedSupport).toBe(a.weightedSupport);
    expect(policy.predictiveGroups).toBe(1);
    const adverse = aggregate([...base, pkt('risk', 'policy', 'OPPOSE', 'SAFETY_VETO')], domains);
    expect(adverse.weightedOpposition).toBeGreaterThan(policy.weightedOpposition);
    expect(aggregate([...base, pkt('momentum', 'independent', 'SUPPORT')], domains).predictiveGroups).toBe(2);
  });

  it('rejects opposing mandatory evidence even when a signed worker does not veto', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const mandatory = WORKERS.find(w => w.mandatory && !w.canVeto)!;
    const spy = vi.spyOn(mandatory, 'evaluate').mockReturnValue({ stance: 'OPPOSE', features: {}, reasons: ['adverse fixture'] });
    try {
      const rec = await runConsensus(buildContext(candidate(inst.id, last)));
      expect(rec.state).not.toBe('STRONG_CONSENSUS');
      expect(rec.missing_inputs).toContain(`mandatory worker opposing entry: ${mandatory.id}`);
    } finally { spy.mockRestore(); }
  });

  it('does not schedule blocked providers and does not treat quarantine as a smaller quorum', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const provider = WORKERS.find(w => w.capability === 'PROVIDER_BLOCKED' && w.domain === 'news')!;
    const spy = vi.spyOn(provider, 'evaluate');
    const optional = WORKERS.filter(w => !w.mandatory && w.capability !== 'PROVIDER_BLOCKED');
    try {
      const result = await dispatch(buildContext(candidate(inst.id, last)));
      const diagnostic = result.results.find(r => !('failed' in r) && r.packet.worker_id === provider.id);
      expect(diagnostic).toMatchObject({ packet: { stance: 'ABSTAIN', reason_codes: ['PROVIDER_BLOCKED'] } });
      expect(spy).not.toHaveBeenCalled();
      for (const w of optional) quarantined.add(w.id);
      const rec = await runConsensus(buildContext(candidate(inst.id, last)));
      expect(rec.state).not.toBe('STRONG_CONSENSUS');
      expect(rec.reason_codes.some(r => r.startsWith('response ratio')) || rec.state === 'VETOED').toBe(true);
    } finally {
      spy.mockRestore();
      for (const w of optional) releaseQuarantine('owner', w.id);
    }
  });

  it('deduplicates concurrent identical work and signs the bounded context identity', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const ctx = buildContext(candidate(inst.id, last));
    const worker = WORKERS.find(w => w.mandatory)!;
    const spy = vi.spyOn(worker, 'evaluate');
    try {
      const [a, b] = await Promise.all([dispatch(ctx), dispatch(ctx)]);
      expect(spy).toHaveBeenCalledTimes(1);
      const packet = (result: typeof a) => result.results.find(r => !('failed' in r) && r.packet.worker_id === worker.id);
      expect(packet(a)).toEqual(packet(b));
      const first = packet(a);
      if (!first || 'failed' in first) throw new Error('missing packet');
      expect(first.packet.context_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(first.packet.task_key).toMatch(/^[a-f0-9]{64}$/);
      expect(Date.parse(first.packet.expires_at!)).toBe(ctx.candidate.createdAt + worker.policy.maxEvidenceAgeMs);
      const next = packet(await dispatch(ctx));
      expect(next).toMatchObject({ packet: { task_key: first.packet.task_key } });
      if (!next || 'failed' in next) throw new Error('missing new packet');
      expect(next.packet.packet_id).not.toBe(first.packet.packet_id);
    } finally { spy.mockRestore(); }
  });

  it('does not refresh source age by finishing queued analysis later than its captured evidence', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const ctx = buildContext(candidate(inst.id, last));
    ctx.candidate.createdAt -= 61_000;
    const rec = await runConsensus(ctx);
    expect(rec.state).not.toBe('STRONG_CONSENSUS');
    expect(rec.missing_inputs).toContain('snapshot quote or book expired before consensus');
    const stored = get<{ record: string }>('SELECT record FROM consensus_records WHERE id=?', rec.consensus_id)!;
    const packets: EvidencePacket[] = JSON.parse(stored.record).packets;
    expect(packets.length).toBeGreaterThan(0);
    expect(packets.every(p => p.source_freshness_ms !== null && p.source_freshness_ms >= 61_000)).toBe(true);
  });

  it('expires primary closed-candle evidence at its timeframe limit including elapsed analysis time', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const limit = 2 * INTERVAL_MS['1h'];
    const issue = 'snapshot 1h candles unavailable or expired before consensus';
    for (const [age, expired] of [[limit - 50, false], [limit - 49, true]] as const) {
      const ctx = buildContext(candidate(inst.id, last));
      ctx.quality.candleAgeMs = age;
      // Freeze the completion clock to exercise the exact inclusive boundary.
      const clock = vi.spyOn(Date, 'now').mockReturnValue(ctx.candidate.createdAt + 50);
      try {
        const rec = await runConsensus(ctx);
        expect(rec.missing_inputs.includes(issue)).toBe(expired);
        expect(rec.missing_inputs).not.toContain('snapshot quote or book expired before consensus');
        if (expired) expect(['NO_QUORUM', 'VETOED']).toContain(rec.state);
      } finally { clock.mockRestore(); }
    }
  });

  it.each([null, -1, NaN, Infinity, -Infinity])('fails closed for missing or invalid primary candle age %s', async (age) => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const ctx = buildContext(candidate(inst.id, last));
    ctx.quality.candleAgeMs = age;
    const rec = await runConsensus(ctx);
    expect(rec.missing_inputs).toContain('snapshot 1h candles unavailable or expired before consensus');
    expect(['NO_QUORUM', 'VETOED']).toContain(rec.state);
  });

  it('never accepts captured candle ages against a future candidate clock', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const ctx = buildContext(candidate(inst.id, last));
    ctx.candidate.createdAt += 10_000;
    const rec = await runConsensus(ctx);
    expect(rec.missing_inputs).toContain('snapshot 1h candles unavailable or expired before consensus');
    expect(rec.missing_inputs).toContain('snapshot quote or book expired before consensus');
    expect(['NO_QUORUM', 'VETOED']).toContain(rec.state);
  });

  it('checks visible secondary-frame candles against their own limits without requiring absent optional frames', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const ctx = buildContext(candidate(inst.id, last));
    expect(ctx.f['15m']).not.toBeNull();
    ctx.frameQuality!['15m'].candleAgeMs = 2 * INTERVAL_MS['15m'];
    ctx.frameQuality!['4h'].candleAgeMs = null;
    ctx.f['4h'] = null;
    ctx.btc1h = ctx.btc4h = null;
    ctx.candidate.createdAt -= 100;
    const rec = await runConsensus(ctx);
    expect(rec.missing_inputs).toContain('snapshot 15m candles unavailable or expired before consensus');
    expect(rec.missing_inputs).not.toContain('snapshot 4h candles unavailable or expired before consensus');
    expect(rec.missing_inputs).not.toContain('snapshot 1h candles unavailable or expired before consensus');
    expect(['NO_QUORUM', 'VETOED']).toContain(rec.state);
  });

  it.each(['omitted', 'partial'])('fails closed for visible secondary frames with %s frame-quality metadata', async (metadata) => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const ctx = buildContext(candidate(inst.id, last));
    expect([ctx.f['15m'], ctx.f['4h'], ctx.btc1h, ctx.btc4h].every(Boolean)).toBe(true);
    if (metadata === 'omitted') delete ctx.frameQuality;
    else for (const frame of ['15m', '4h', 'btc1h', 'btc4h']) delete ctx.frameQuality![frame];
    const rec = await runConsensus(ctx);
    for (const frame of ['15m', '4h', 'btc1h', 'btc4h'])
      expect(rec.missing_inputs).toContain(`snapshot ${frame} candles unavailable or expired before consensus`);
    expect(rec.missing_inputs).not.toContain('snapshot 1h candles unavailable or expired before consensus');
    expect(['NO_QUORUM', 'VETOED']).toContain(rec.state);
  });

  it('allows only the primary candle-age fallback in legacy primary-only contexts', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const ctx = buildContext(candidate(inst.id, last));
    delete ctx.frameQuality;
    ctx.f['15m'] = ctx.f['4h'] = ctx.btc1h = ctx.btc4h = null;
    const rec = await runConsensus(ctx);
    expect(rec.missing_inputs.some(issue => issue.includes('candles unavailable or expired before consensus'))).toBe(false);
  });

  it('discards a synchronous mandatory evaluator result that completes after its compute budget', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 11 });
    const ctx = buildContext(candidate(inst.id, last));
    const worker = WORKERS.find(w => w.mandatory)!;
    const original = worker.evaluate;
    const clock = performance.now.bind(performance);
    let late = false;
    const time = vi.spyOn(performance, 'now').mockImplementation(() => {
      if (late) { late = false; return clock() + worker.policy.computeBudgetMs + 1; }
      return clock();
    });
    const spy = vi.spyOn(worker, 'evaluate').mockImplementation(c => {
      const result = original(c);
      late = true;
      return result;
    });
    try {
      const rec = await runConsensus(ctx);
      expect(rec.state).not.toBe('STRONG_CONSENSUS');
      expect(rec.missing_inputs).toContain(`mandatory worker without decisive evidence: ${worker.id}`);
      expect(rec.workers.failed).toBeGreaterThan(0);
    } finally { spy.mockRestore(); time.mockRestore(); }
  });

  it('does not emit a consensus if its durable write is rejected', async () => {
    const { inst, last } = seedInstrument('ETHUSDT', { seed: 2 });
    const db = getDb();
    db.exec("CREATE TEMP TRIGGER deny_qci_write BEFORE INSERT ON consensus_records BEGIN SELECT RAISE(ABORT, 'fixture denied commit'); END");
    const c = candidate(inst.id, last);
    try {
      await expect(runConsensus(buildContext(c))).rejects.toThrow('QCI_EVIDENCE_NOT_DURABLY_COMMITTED');
      expect(get('SELECT id FROM consensus_records WHERE candidate_id=?', c.id)).toBeUndefined();
      expect(get('SELECT id FROM decisions WHERE candidate_id=?', c.id)).toBeUndefined();
    } finally { db.exec('DROP TRIGGER deny_qci_write'); }
  });
  it('refuses to emit a verdict when a successful synchronous write exceeds the commit budget', async () => {
    const { inst, last } = seedInstrument('XRPUSDT', { seed: 9 });
    const initial = await runConsensus(buildContext(candidate(inst.id, last)));
    const rec = { ...initial, state: 'STRONG_CONSENSUS' as const, consensus_id: initial.consensus_id + '_slow', candidate_id: initial.candidate_id + '_slow' };
    const db = getDb();
    const timeout = db.prepare('PRAGMA busy_timeout').get();
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValue(351);
    try {
      expect(() => commitConsensus(rec, [])).toThrow('QCI_EVIDENCE_NOT_DURABLY_COMMITTED');
    } finally { clock.mockRestore(); }
    // The completed synchronous write can remain as forensic evidence; no decision was emitted.
    const row = get<{ record: string }>('SELECT record FROM consensus_records WHERE id=?', rec.consensus_id)!;
    expect(row).toBeDefined();
    const stored = JSON.parse(row.record);
    expect(stored.commit_receipt).toBeUndefined();
    expect(stored.receipt_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(committedConsensus(rec.consensus_id, Date.now())).toBeNull();
    expect(committedConsensus(rec.consensus_id, Date.now(), stored.receipt_hash)).toBeNull();
    expect(committedConsensus(rec.consensus_id, Date.now(), initial.commit_receipt)).toBeNull();
    expect(get('SELECT id FROM decisions WHERE candidate_id=?', rec.candidate_id)).toBeUndefined();
    expect(db.prepare('PRAGMA busy_timeout').get()).toEqual(timeout);
  });
  it('requires the exact timely receipt for strong consensus and rejects cross-record or expired receipts', async () => {
    const { inst, last } = seedInstrument('XRPUSDT', { seed: 9 });
    const initial = await runConsensus(buildContext(candidate(inst.id, last)));
    const rec = { ...initial, state: 'STRONG_CONSENSUS' as const, consensus_id: initial.consensus_id + '_timely' };
    const receipt = commitConsensus(rec, []);
    const stored = JSON.parse(get<{ record: string }>('SELECT record FROM consensus_records WHERE id=?', rec.consensus_id)!.record);
    expect(stored.commit_receipt).toBeUndefined();
    expect(committedConsensus(rec.consensus_id, Date.now(), receipt)).toMatchObject({ hash: stored.evidence_hash });
    expect(committedConsensus(rec.consensus_id, Date.now(), initial.commit_receipt)).toBeNull();
    expect(committedConsensus(rec.consensus_id, Date.parse(rec.expires_at), receipt)).toBeNull();
    expect(committedConsensus(rec.consensus_id, Date.now(), stored.receipt_hash)).toBeNull();
  });
  it('produces a consensus record with explicit state, expiry, and calibration label', async () => {
    const { inst, last } = seedInstrument('XRPUSDT', { seed: 9 });
    const rec = await runConsensus(buildContext(candidate(inst.id, last)));
    expect(['STRONG_CONSENSUS', 'MIXED_CONSENSUS', 'NO_QUORUM', 'VETOED']).toContain(rec.state);
    expect(rec.method.calibration).toBe('NOT_CALIBRATED');
    expect(Date.parse(rec.expires_at)).toBeGreaterThan(Date.parse(rec.created_at));
    const stored = get<{ record: string; expires_at: number }>('SELECT record,expires_at FROM consensus_records WHERE id=?', rec.consensus_id)!;
    const packets = JSON.parse(stored.record).packets as { analysis_timestamp: string; expires_at: string }[];
    expect(packets.length).toBeGreaterThan(0);
    expect(Date.parse(rec.expires_at)).toBe(Math.min(...packets.map(p => Date.parse(p.expires_at))));
    expect(stored.expires_at).toBe(Date.parse(rec.expires_at));
    expect(rec.challenge.map((c) => c.reviewer).sort()).toEqual(['BEAR', 'BULL', 'CONTRARIAN', 'DATA_AUDITOR', 'EXECUTION']);
  });
  it('asset-safety failure vetoes regardless of bullish evidence', async () => {
    const { inst, last } = seedInstrument('JUNKUSDT', { seed: 3, quoteVolume: 100_000 });
    const c = candidate(inst.id, last); const ctx = buildContext(c);
    const rec = await runConsensus(ctx);
    expect(rec.state).toBe('VETOED');
    const rep = decide(c, ctx, rec, null, 0);
    expect(rep.decision).toBe('REJECTED');
    expect(rep.finalDecision).toBe('REJECT');
  });
  it('stale data fails closed', async () => {
    const { inst, last } = seedInstrument('ADAUSDT', { seed: 4 });
    market.tickers.get(inst.id)!.receivedAt = Date.now() - 10 * 60_000;
    const c = candidate(inst.id, last); const ctx = buildContext(c);
    const rec = await runConsensus(ctx);
    expect(rec.state).toBe('VETOED');
    expect(decide(c, ctx, rec, null, 0).decision).toBe('INSUFFICIENT_DATA');
  });
});
