import { afterEach, describe, expect, it, vi } from 'vitest';
import { commitFixtureConsensus } from './entryFixtures.js';
import { freshDb } from './helpers.js';
import { commitConsensus, committedConsensus } from '../src/qci/committedEvidence.js';
import { get } from '../src/db/db.js';
import type { ConsensusRecord } from '../src/qci/schemas.js';

const NOW = Date.now();
const summary = (id: string): ConsensusRecord => ({
  schema_version: '1.0', consensus_id: id, candidate_id: 'cand', event_id: 'synthetic-fixture',
  instrument_id: 'crypto:binance:BTCUSDT', strategy_id: 's', strategy_version: '1', trace_id: 't',
  state: 'STRONG_CONSENSUS', reason_codes: ['SYNTHETIC TEST FIXTURE'],
  created_at: new Date(NOW).toISOString(), expires_at: new Date(NOW + 60_000).toISOString(),
  analysis_ms: 0, method: { id: 'domain-capped-weighted-v3', support_threshold: 0.5, max_opposition: 0.25,
    min_response_ratio: 0.6, calibration: 'NOT_CALIBRATED' },
  workers: { eligible: 0, responding: 0, abstaining: 0, failed: 0, quarantined: 0, rejected_packets: 0 },
  domains: [], dependency_groups: 0, weighted_support: 0.8, weighted_opposition: 0,
  vetoes: [], challenge: [], missing_inputs: [], coordinator_version: 'synthetic-fixture',
});

/** Every clock read advances one second, so every commit attempt exceeds its budget. */
function slowEveryCommit() {
  const real = performance.now.bind(performance);
  let skew = 0;
  return vi.spyOn(performance, 'now').mockImplementation(() => real() + (skew += 1_000));
}

/** Makes the next commit look slower than the 250 ms budget by advancing the clock between its start and end reads. */
function slowNextCommit() {
  const real = performance.now.bind(performance);
  let calls = 0, skew = 0;
  return vi.spyOn(performance, 'now').mockImplementation(() => {
    // The first commit reads the clock at start (call 1) and after the write (call 2); skew the second read.
    calls++;
    if (calls === 2) skew += 1_000;
    return real() + skew;
  });
}

describe('fixture consensus commit under a slow disk', () => {
  afterEach(() => vi.restoreAllMocks());

  it('the real commit still refuses evidence that exceeds its budget (budget untouched)', () => {
    freshDb();
    slowNextCommit();
    expect(() => commitConsensus(summary('qci_slow_real'), [])).toThrow('QCI_EVIDENCE_NOT_DURABLY_COMMITTED');
  });

  it('the fixture retries a budget-only failure and ends with one usable committed record', () => {
    freshDb();
    slowNextCommit();
    const receipt = commitFixtureConsensus(summary('qci_slow_fixture'), []);
    vi.restoreAllMocks();
    expect(committedConsensus('qci_slow_fixture', Date.now(), receipt)).toBeTruthy();
    expect(get<{ n: number }>('SELECT COUNT(*) n FROM consensus_records WHERE id=?', 'qci_slow_fixture')?.n).toBe(1);
  });

  it('gives up after three over-budget attempts instead of looping', () => {
    freshDb();
    slowEveryCommit();
    expect(() => commitFixtureConsensus(summary('qci_slow_always'), [])).toThrow('QCI_EVIDENCE_NOT_DURABLY_COMMITTED');
  });

  it('does not retry a failure other than the budget', () => {
    freshDb();
    commitFixtureConsensus(summary('qci_dup'), []);
    // A duplicate id is a constraint failure, not a timing one: it must surface on the first attempt.
    expect(() => commitFixtureConsensus(summary('qci_dup'), [])).toThrow('QCI_EVIDENCE_NOT_DURABLY_COMMITTED');
    expect(get<{ n: number }>('SELECT COUNT(*) n FROM consensus_records WHERE id=?', 'qci_dup')?.n).toBe(1);
  });
});
