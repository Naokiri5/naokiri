import { describe, expect, it } from 'vitest';
import { formatFlowFixed, orderFlowRemainingMs, type OrderFlowSample } from './orderFlowEvidence';

const sample: OrderFlowSample = {
  symbol: 'BTCUSDT', source: 'binance-usdm-public-stream-sample', tradingAuthority: false,
  status: 'OBSERVED', observedAt: 1000, expiresAt: 3500, evidence: {
    depth: { levelLimit: 10, bidLevels: 1, askLevels: 1, trackedBidLevels: 1, trackedAskLevels: 1,
      bidBaseFp: '1000000000', askBaseFp: '2000000000', imbalanceBps: -3333, spreadMilliBps: 1000, micropriceFp: '100000000000' },
    flow: null,
  },
};
describe('DEEP order-flow presentation', () => {
  it('never extends server validity with delayed responses or clock skew', () => {
    expect(orderFlowRemainingMs(sample, 'BTCUSDT', 1500, 100, 1600, 200)).toBe(1900);
    expect(orderFlowRemainingMs(sample, 'BTCUSDT', 1500, 100, 1600, 2100)).toBe(0);
    expect(orderFlowRemainingMs(sample, 'BTCUSDT', 1500, 100, 3500, 200)).toBe(0);
    expect(orderFlowRemainingMs(sample, 'ETHUSDT', 1500, 100, 1600, 200)).toBe(0);
    expect(orderFlowRemainingMs({ ...sample, status: 'STALE', evidence: null }, 'BTCUSDT', 1500, 100, 1600, 200)).toBe(0);
    expect(orderFlowRemainingMs(sample, 'BTCUSDT', undefined, 100, 1600, 200)).toBe(0);
    expect(orderFlowRemainingMs(sample, 'BTCUSDT', 1500, null, 1600, 200)).toBe(0);
  });
  it('preserves signed quantities and prices without float coercion', () => {
    expect(formatFlowFixed('9007199254740993000000001')).toBe('9007199254740993.000000001');
    expect(formatFlowFixed('-1000000001')).toBe('-1.000000001');
    expect(formatFlowFixed('0')).toBe('0');
    expect(formatFlowFixed('1.5')).toBe('—');
  });
});
