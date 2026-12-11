import { describe, expect, it } from 'vitest';
import { smcStructurePresentation, type SmcStructureSample } from './smcStructureEvidence';

const instrument = 'futures:binance-usdm:BTCUSDT';
const asOf = 1_800_000;
const sample: SmcStructureSample = {
  version: 'smc-structure-v1', instrument, asOf, expiresAt: 2_700_000,
  tradingAuthority: false, stance: 'ABSTAIN', status: 'OBSERVED', bias: 'BULLISH',
  reasons: ['CONTINUOUS_CONFIRMATION_MISSING'],
  range: { low: 100, high: 110, equilibrium: 105, zone: 'DISCOUNT', anchoredAt: asOf,
    evaluatedAt: asOf, evaluatedPrice: 103 },
  sweep: null, displacement: null,
};
const show = (value: SmcStructureSample | null = sample, symbol: string | null = instrument,
  serverAsOf: number | undefined = asOf + 100, requestedAt: number | null = 20, now = asOf + 200,
  monotonicNow = 80, snapshotAsOf = asOf) =>
  smcStructurePresentation(value, symbol, snapshotAsOf, serverAsOf, requestedAt, now, monotonicNow);

describe('SMC structure display', () => {
  it('shows only the matched current observation and never extends its validity with skew or slow responses', () => {
    expect(show()).toEqual({ status: 'OBSERVED', remainingMs: 899_800, evidence: sample });
    expect(show(sample, instrument, asOf + 100, 20, asOf + 200, 900_020).evidence).toBeNull();
    expect(show(sample, instrument, asOf + 100, 20, 2_700_000).status).toBe('EXPIRED');
    expect(show(sample, instrument, asOf + 100, 20, asOf - 1).evidence).toBeNull();
    expect(show(sample, instrument, asOf + 100, null).evidence).toBeNull();
    expect(show({ ...sample, expiresAt: 2_700_001 }).evidence).toBeNull();
  });
  it('rejects wrong instrument, snapshot, scope and missing evidence', () => {
    expect(show(sample, 'futures:binance-usdm:ETHUSDT').status).toBe('UNAVAILABLE');
    expect(show(sample, null).evidence).toBeNull();
    expect(show(sample, instrument, asOf + 100, 20, asOf + 200, 80, asOf + 1).evidence).toBeNull();
    expect(show({ ...sample, tradingAuthority: true } as unknown as SmcStructureSample).evidence).toBeNull();
    expect(show({ ...sample, stance: 'BUY' } as unknown as SmcStructureSample).evidence).toBeNull();
    expect(show(null).status).toBe('UNAVAILABLE');
    expect(show({ ...sample, expiresAt: null }).evidence).toBeNull();
  });
  it('withdraws malformed display payloads rather than showing invented levels', () => {
    expect(show({ ...sample, expiresAt: undefined } as unknown as SmcStructureSample).evidence).toBeNull();
    expect(show({ ...sample, range: { ...sample.range!, low: NaN } }).evidence).toBeNull();
    expect(show({ ...sample, bias: {} } as unknown as SmcStructureSample).evidence).toBeNull();
    expect(show({ ...sample, range: { ...sample.range!, evaluatedAt: Infinity } }).evidence).toBeNull();
  });
  it('retains useful incomplete reasons and strips all invalid price observations', () => {
    const incomplete = { ...sample, status: 'INCOMPLETE' as const };
    expect(show(incomplete).evidence).toBe(incomplete);
    const invalid = { ...sample, status: 'INVALID' as const, expiresAt: null, reasons: ['STALE_CLOSED_CANDLES:15m'] };
    expect(show(invalid).evidence).toMatchObject({ status: 'INVALID', reasons: invalid.reasons,
      bias: 'UNALIGNED', range: null, sweep: null, displacement: null });
  });
});
