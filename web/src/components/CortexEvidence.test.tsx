import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { CortexEvidence, type CortexPerception } from './CortexEvidence';

const cutoff = '2025-01-02T03:04:05.000Z';
const frame: NonNullable<CortexPerception['frame']> = {
  version: 'mia.qci.perception.v1', instrumentId: 'crypto:binance:ETHUSDT',
  strategyId: 'trend_pullback', strategyVersion: '1.0.0', regime: 'TREND_UP',
  snapshotCapturedAt: cutoff, asOf: cutoff, expiresAt: '2025-01-02T03:05:05.000Z',
  snapshotId: 'snap_example', contextHash: 'context-digest', frameHash: 'frame-digest',
  domains: [{ domain: 'trend' }],
  groups: [{ domain: 'trend', groupId: 'trend-1h', sourceIds: ['klines-1h'], opposition: 1, veto: false }],
  sharedSources: [], missingDomains: [], missingMandatoryWorkers: [], conflictDomains: ['trend'],
  opposingMandatoryWorkers: [], staleInputs: [], recallUnavailableReason: null,
  recall: {
    schemaVersion: 'mia.ditas.recall.v1', tradingAuthority: false, similarityIsProbability: false,
    evidence: 'PRIOR_PAPER_OUTCOMES_NOT_CALIBRATION', status: 'READY', asOf: Date.parse(cutoff),
    scope: { timeframe: '1h', regime: 'TREND_UP' }, reasons: [], scan: { scanned: 1, truncated: false },
    episodes: [{ positionId: 'pos_prior', decisionId: 'dec_prior', snapshotId: 'snap_prior', outcomeHash: 'prior-outcome-digest',
      closedAt: Date.parse('2025-01-01T00:00:00.000Z'), availableAt: Date.parse('2025-01-01T01:00:00.000Z'),
      netPnl: -3.25, netR: null, similarity: 0.84, coverage: 0.75 }],
  },
};

const perception: CortexPerception = { status: 'READY', tradingAuthority: false, reasons: [], frame };
const render = (value?: CortexPerception | null) => renderToStaticMarkup(
  <MemoryRouter><CortexEvidence perception={value} /></MemoryRouter>,
);

describe('CORTEX decision evidence presentation', () => {
  it('retains recorded cutoff, dissent, provenance, and verified paper outcomes after expiry', () => {
    const markup = render(perception);
    expect(markup).toContain(`dateTime="${cutoff}"`);
    expect(markup).toContain('Expired');
    expect(markup).toContain('conflicts in trend');
    expect(markup).toContain('frame-digest');
    expect(markup).toContain('href="/decision/dec_prior"');
    expect(markup).toContain('-$3.25');
    expect(markup).toContain('prior-outcome-digest');
    expect(markup).toContain('Outcome recall is historical evidence only');
  });

  it('distinguishes missing, unverified, and stale recorded perception', () => {
    expect(render()).toContain('Perception evidence was not captured');
    const unverified = render({ ...perception, status: 'ABSTAIN', frame: null, reasons: ['SNAPSHOT_UNVERIFIED'] });
    expect(unverified).toContain('Perception evidence could not be verified');
    expect(unverified).toContain('SNAPSHOT UNVERIFIED');
    expect(unverified).not.toContain('Verified prior PAPER outcomes');
    const stale = render({ ...perception, status: 'ABSTAIN', frame: { ...frame, staleInputs: ['snapshot quote or book expired before consensus'] } });
    expect(stale).toContain('Abstained at cutoff');
    expect(stale).toContain('Inputs stale or unavailable at cutoff');
    expect(stale).toContain('snapshot quote or book expired before consensus');
  });

  it('keeps uncaptured, unverified, and insufficient prior recall separate', () => {
    expect(render({ ...perception, frame: { ...frame, recall: null, recallUnavailableReason: 'NOT_CAPTURED' } }))
      .toContain('Recall was not captured in the original snapshot');
    expect(render({ ...perception, frame: { ...frame, recall: null, recallUnavailableReason: 'CAPTURED_RECALL_UNVERIFIED' } }))
      .toContain('Captured recall could not be verified');
    const markup = render({ ...perception, frame: { ...frame, recall: { ...frame.recall!, status: 'INSUFFICIENT_EVIDENCE', episodes: [] } } });
    expect(markup).toContain('Insufficient prior PAPER evidence');
    expect(markup).not.toContain('Verified prior PAPER outcomes');
  });
});
