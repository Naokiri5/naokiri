import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { canReviewPaperAction } from './paperSessionAction';
import { readPaperSessionSnapshot, type PaperSessionSnapshot } from './paperSessionSnapshot';
import { readPaperSessionOperations, type PaperSessionOperations } from './paperSessionOperations';
import { presentProtection } from './protectionPresentation';
import { operationFreshness, operationLabels, SessionOperations } from './components/SessionOperations';

const at = 1_800_000_000_000;
const snapshot: PaperSessionSnapshot = {
  environment: 'PAPER', marketScope: 'BINANCE_SPOT', observedAt: at, expiresAt: at + 10_000,
  readinessExpiresAt: null,
  session: { id: 'paper', version: 3, openedVersion: 3, fenceEpoch: 5, startedAt: at - 10_000, state: 'RUNNING' },
  runtimeGeneration: { epoch: 7, acquiredAt: at - 20_000, expiresAt: at + 15_000 },
  entry: { status: 'BLOCKED', reason: 'Entry evidence is unavailable.' },
  protection: { status: 'CURRENT', lastCompletedAt: at - 1_000, expiresAt: at + 9_000, reason: 'Current pass observed.' },
  reconciliation: { status: 'RECONCILED', reason: 'PAPER ledger reconciles.' },
  lifecycle: [{ id: 'paper:3', version: 3, at: at - 10_000, kind: 'OWNER_OPEN_SPOT_PAPER_SESSION', fromState: 'CLOSED', toState: 'RUNNING' }],
};

const operations: PaperSessionOperations = {
  schemaVersion: 'mia.paper-session.operations.v1', observedAt: at,
  source: { scope: 'THIS_PROCESS_HTTP', providerId: 'binance', status: 'OBSERVED',
    lastResponseAt: at - 1_000, expiresAt: at + 2_000, reason: 'A transport response was observed by the runtime.' },
  scanner: { scope: 'CURRENT_ENGINE_GENERATION', status: 'COMPLETED', attempt: 2,
    startedAt: at - 2_000, completedAt: at - 1_500, expiresAt: at + 3_000, reason: 'A current-generation scan completed.' },
  latestDecision: { scope: 'RECENT_RECORDED_DECISION', status: 'RECORDED', reason: 'Most recent stored decision.',
    record: { id: 'decision-1', instrumentId: 'crypto:binance:BTCUSDT', at: at - 11_000,
      decision: 'REJECTED', reason: 'Candidate lacks required evidence.', origin: 'AUTOMATIC' } },
  execution: { scope: 'CURRENT_AUTHORIZATION', status: 'RECORDED', reason: 'A fill receipt matches this authorization.',
    window: { afterAuditId: 10, throughAuditId: 23, maxRows: 256, inspectedRows: 13, recordLimit: 12, truncated: false },
    records: [{ id: 'fill-1', at: at - 500, side: 'BUY', orderId: 'order-1', positionId: 'position-1',
      decisionId: 'decision-1', instrumentId: 'crypto:binance:BTCUSDT', qty: 0.01, price: 60_000, fee: 0.6, closed: false }] },
};
const observed = { ...snapshot, operations };

describe('optional PAPER operating evidence', () => {
  it('accepts historical decision evidence without claiming the decision belongs to this authorization', () => {
    expect(readPaperSessionOperations(operations, snapshot)).toBe(operations);
    expect(operations.latestDecision.record!.at).toBeLessThan(snapshot.session!.startedAt!);
    expect(readPaperSessionSnapshot(observed, 'RUNNING')?.entry.status).toBe('BLOCKED');
  });

  it('preserves a valid session and deliberate Close review when optional evidence is absent or malformed', () => {
    expect(readPaperSessionSnapshot(snapshot, 'RUNNING')).toBe(snapshot);
    for (const raw of [null, {}, { ...operations, observedAt: at - 1 }, { ...operations, execution: null }]) {
      const parsed = readPaperSessionSnapshot({ ...snapshot, operations: raw }, 'RUNNING');
      expect(parsed?.operations).toBeNull();
      expect(parsed?.session).toEqual(snapshot.session);
      expect(canReviewPaperAction(snapshot, parsed)).toBe(true);
    }
    expect(readPaperSessionSnapshot({ ...observed, environment: 'LIVE' }, 'RUNNING')).toBeNull();
  });

  it('rejects future source times and current claims without a current source deadline', () => {
    for (const source of [
      { ...operations.source, lastResponseAt: at + 1 },
      { ...operations.source, lastResponseAt: null },
      { ...operations.source, expiresAt: at },
      { ...operations.source, expiresAt: Infinity },
      { ...operations.source, scope: 'EXECUTABLE_BOOK' },
    ]) expect(readPaperSessionOperations({ ...operations, source }, snapshot)).toBeNull();
  });

  it('rejects unbound, future or out-of-order completed scan observations', () => {
    for (const scanner of [
      { ...operations.scanner, startedAt: at - 21_000 },
      { ...operations.scanner, completedAt: at + 1 },
      { ...operations.scanner, completedAt: at - 2_001 },
      { ...operations.scanner, attempt: 0 },
      { ...operations.scanner, expiresAt: at + 15_001 },
    ]) expect(readPaperSessionOperations({ ...operations, scanner }, snapshot)).toBeNull();
    expect(readPaperSessionOperations(operations, { ...snapshot, runtimeGeneration: null })).toBeNull();
    const running = { ...operations.scanner, status: 'RUNNING', completedAt: null };
    expect(readPaperSessionOperations({ ...operations, scanner: running }, snapshot)).not.toBeNull();
  });

  it('does not accept session receipts or an empty-session claim without a verified opening', () => {
    const noRecords = { ...operations, execution: { ...operations.execution,
      status: 'NO_MATCHING_RECORD', records: [] } };
    expect(readPaperSessionOperations(noRecords, snapshot)).not.toBeNull();
    for (const scope of [
      { ...snapshot, session: null },
      { ...snapshot, session: { ...snapshot.session!, openedVersion: null } },
      { ...snapshot, lifecycle: [] },
    ]) {
      expect(readPaperSessionOperations(operations, scope)).toBeNull();
      expect(readPaperSessionOperations(noRecords, scope)).toBeNull();
    }
    expect(readPaperSessionOperations({ ...operations, execution: { ...operations.execution,
      status: 'NO_MATCHING_RECORD' } }, snapshot)).toBeNull();
  });

  it('rejects foreign-time, duplicate, malformed or oversized receipt windows', () => {
    const fill = operations.execution.records[0];
    for (const bad of [
      { ...fill, at: at - 10_001 }, { ...fill, at: at + 1 },
      { ...fill, qty: 0 }, { ...fill, price: Infinity }, { ...fill, fee: -1 },
      { ...fill, closed: true }, { ...fill, decisionId: {} },
    ]) expect(readPaperSessionOperations({ ...operations, execution: { ...operations.execution, records: [bad] } }, snapshot)).toBeNull();
    expect(readPaperSessionOperations({ ...operations, execution: { ...operations.execution, records: [fill, fill] } }, snapshot)).toBeNull();
    for (const window of [
      { ...operations.execution.window, maxRows: 257 },
      { ...operations.execution.window, inspectedRows: 257 },
      { ...operations.execution.window, recordLimit: 13 },
      { ...operations.execution.window, afterAuditId: 24 },
    ]) expect(readPaperSessionOperations({ ...operations, execution: { ...operations.execution, window } }, snapshot)).toBeNull();
  });

  it('withholds invalid decision text and future decision timestamps', () => {
    for (const record of [
      { ...operations.latestDecision.record!, at: at + 1 },
      { ...operations.latestDecision.record!, reason: 'x'.repeat(1_025) },
      { ...operations.latestDecision.record!, origin: 'SESSION' },
    ]) expect(readPaperSessionOperations({ ...operations, latestDecision: { ...operations.latestDecision, record } }, snapshot)).toBeNull();
  });
});

describe('operating evidence presentation', () => {
  it('expires the source and scanner independently from request start without retaining current labels', () => {
    expect(operationFreshness(observed, 100, 2_099)).toEqual({ sourceCurrent: true, scannerCurrent: true, nextDeadline: 1 });
    const expiredSource = operationFreshness(observed, 100, 2_100);
    expect(expiredSource).toEqual({ sourceCurrent: false, scannerCurrent: true, nextDeadline: 1_000 });
    expect(operationLabels(operations, expiredSource.sourceCurrent, expiredSource.scannerCurrent))
      .toEqual({ source: 'Observation expired', scanner: 'Scan completed' });
    expect(operationFreshness(observed, 100, 3_100)).toEqual({ sourceCurrent: false, scannerCurrent: false, nextDeadline: Infinity });
    expect(operationFreshness(observed, null, 100).sourceCurrent).toBe(false);
    expect(operationFreshness({ ...observed, runtimeGeneration: null }, 100, 101).scannerCurrent).toBe(false);
  });

  it('bounds optional currentness by the whole session observation', () => {
    const short = { ...observed, expiresAt: at + 100 };
    expect(operationFreshness(short, 100, 200)).toEqual({ sourceCurrent: false, scannerCurrent: false, nextDeadline: Infinity });
    expect(operationFreshness(observed, 101, 100).sourceCurrent).toBe(false);
  });

  it('renders scoped evidence and existing links without adding execution controls', () => {
    const protection = presentProtection({ snapshot: observed, status: 'current', protectionCurrent: true }, true);
    const markup = renderToStaticMarkup(<MemoryRouter><SessionOperations snapshot={observed}
      requestedAt={performance.now()} protection={protection} /></MemoryRouter>);
    expect(markup).toContain('aria-label="What MIA is doing"');
    expect(markup).toContain('A provider response does not verify an executable order book.');
    expect(markup).toContain('Account activity; session attribution is not established.');
    expect(markup).toContain('Entry · BTCUSDT');
    expect(markup).toContain('href="/decision/decision-1"');
    expect(markup).toContain('Recent evidence window; this is not a complete session total.');
    expect(markup).not.toContain('<button');
    expect(markup).not.toContain('order-1');
    expect(markup).not.toContain('position-1');
  });

  it('keeps protection available when optional operating evidence is unavailable', () => {
    const protection = presentProtection({ snapshot, status: 'current', protectionCurrent: true }, true);
    const markup = renderToStaticMarkup(<MemoryRouter><SessionOperations snapshot={{ ...snapshot, operations: null }}
      requestedAt={performance.now()} protection={protection} /></MemoryRouter>);
    expect(markup).toContain('Operating evidence is unavailable.');
    expect(markup).toContain('Current pass observed.');
    expect(markup).not.toContain('No matching receipt');
    expect(markup).not.toContain('Entry · BTCUSDT');
  });

  it.each(['__proto__', 'constructor', 'toString', 'FUTURE_DECISION_LABEL'])(
    'renders an unfamiliar decision label as text even when it is %s', (label) => {
      const parsed = readPaperSessionSnapshot({ ...observed, operations: { ...operations,
        latestDecision: { ...operations.latestDecision, record: { ...operations.latestDecision.record!, decision: label } },
      } }, 'RUNNING');
      expect(parsed?.operations?.latestDecision.record?.decision).toBe(label);
      const protection = presentProtection({ snapshot: parsed, status: 'current', protectionCurrent: true }, true);
      const markup = renderToStaticMarkup(<MemoryRouter><SessionOperations snapshot={parsed}
        requestedAt={performance.now()} protection={protection} /></MemoryRouter>);
      expect(markup).toContain(label.replaceAll('_', ' ').toLowerCase());
      expect(markup).toContain('Opening decision evidence');
    });
});
