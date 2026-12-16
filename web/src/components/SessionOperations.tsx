import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { fmt } from '../api';
import { Badge, Card, Empty } from '../ui';
import { paperObservationRemainingMs, type PaperSessionSnapshot } from '../paperSessionSnapshot';
import type { PaperSessionOperations } from '../paperSessionOperations';
import type { ProtectionPresentation } from '../protectionPresentation';
import './SessionOperations.css';

type Props = {
  snapshot: PaperSessionSnapshot | null;
  requestedAt: number | null;
  protection: ProtectionPresentation;
};

function RecordedTime({ at }: { at: number | null }) {
  return at === null ? <>Unavailable</> : <time dateTime={new Date(at).toISOString()}>{fmt.time(at)}</time>;
}

export function operationFreshness(snapshot: PaperSessionSnapshot | null, requestedAt: number | null, now: number) {
  const operations = snapshot?.operations;
  const remaining = (expiresAt: number | null | undefined) => snapshot && expiresAt != null
    ? paperObservationRemainingMs(snapshot.observedAt, Math.min(snapshot.expiresAt, expiresAt), requestedAt, now) : 0;
  const sourceRemaining = remaining(operations?.source.expiresAt);
  const scannerRemaining = snapshot?.runtimeGeneration ? remaining(operations?.scanner.expiresAt) : 0;
  return { sourceCurrent: sourceRemaining > 0, scannerCurrent: scannerRemaining > 0,
    nextDeadline: Math.min(...[sourceRemaining, scannerRemaining].filter(value => value > 0)) };
}

/** Use the same request-start clock as the session view; this component never fetches or submits. */
function useOperationDeadlines(snapshot: PaperSessionSnapshot | null, requestedAt: number | null) {
  const [revision, expire] = useState(0);
  const observation = operationFreshness(snapshot, requestedAt, performance.now());
  const { nextDeadline } = observation;
  useEffect(() => {
    if (!Number.isFinite(nextDeadline)) return;
    const timer = window.setTimeout(() => expire(value => value + 1), Math.ceil(Math.min(nextDeadline, 2_147_483_647)));
    return () => window.clearTimeout(timer);
  }, [nextDeadline, revision]);
  return observation;
}

export function operationLabels(operations: PaperSessionOperations | null | undefined, sourceCurrent: boolean, scannerCurrent: boolean) {
  const source = operations?.source.status;
  const scanner = operations?.scanner.status;
  return {
    source: source === 'OBSERVED' ? sourceCurrent ? 'Response observed' : 'Observation expired'
      : source === 'STALE' ? 'Observation expired' : source === 'FAILED' ? 'Request failed'
        : source === 'DISABLED' ? 'Disabled' : 'Unavailable',
    scanner: scanner === 'COMPLETED' ? scannerCurrent ? 'Scan completed' : 'Observation expired'
      : scanner === 'RUNNING' ? scannerCurrent ? 'Scan in progress' : 'Observation expired'
        : scanner === 'STALE' ? 'Observation expired' : scanner === 'FAILED' ? 'Scan failed'
          : scanner === 'UNVERIFIED' ? 'Unverified' : 'Unavailable',
  };
}

const decisionLabels: Record<string, string> = {
  PAPER_TRADE: 'Paper candidate approved', APPROVED_FOR_USER_CONFIRMATION: 'Owner review requested',
  REJECTED: 'Candidate rejected', WAIT_FOR_CONFIRMATION: 'Waiting for evidence',
  INSUFFICIENT_DATA: 'Insufficient evidence', APPROVED_FOR_MONITORING: 'Monitoring candidate',
  HIGH_RISK: 'Risk too high', CAUTION: 'Further review needed',
};
const symbol = (instrument: string) => instrument.split(':').at(-1) ?? instrument;

export function SessionOperations({ snapshot, requestedAt, protection }: Props) {
  const operations = snapshot?.operations;
  const { sourceCurrent, scannerCurrent } = useOperationDeadlines(snapshot, requestedAt);
  const labels = operationLabels(operations, sourceCurrent, scannerCurrent);
  const decision = operations?.latestDecision.record;
  const decisionLabel = decision ? Object.hasOwn(decisionLabels, decision.decision)
    ? decisionLabels[decision.decision] : decision.decision.replaceAll('_', ' ').toLowerCase() : null;
  const execution = operations?.execution;
  const receipts = execution?.records ?? [];
  const executionTitle = execution?.status === 'RECORDED' ? `${receipts.length} recorded ${receipts.length === 1 ? 'fill' : 'fills'}`
    : execution?.status === 'NO_MATCHING_RECORD' ? 'No matching receipt'
      : execution?.status === 'UNVERIFIED' ? 'Unverified' : 'Unavailable';
  const executionDetail = execution?.status === 'RECORDED' ? 'These fills have a recorded link to this authorization.'
    : execution?.status === 'NO_MATCHING_RECORD' ? 'No linked fill appears in the recent evidence window.'
      : execution?.status === 'UNVERIFIED' ? 'Recorded fill evidence could not be verified.'
        : 'Session-bound fill evidence is unavailable.';

  return <section className="mia-session-operations" aria-label="What MIA is doing">
    <Card id="autopilot-operations" title="What MIA is doing" right={<Badge v="Paper evidence" tone="b-neutral" />}>
      {!operations && <Empty>Operating evidence is unavailable. The session controls use their existing authorization checks.</Empty>}
      <div className="mia-operation-stages">
        <section className="mia-operation-stage" aria-label="Sense: market source">
          <span className="mia-operation-stage-name">Sense</span>
          <h3>Market source</h3>
          <Badge v={labels.source} tone={operations?.source.status === 'FAILED' ? 'b-warn' : 'b-neutral'} />
          <p>Binance HTTP · this process</p>
          <dl><dt>Last observed response</dt><dd><RecordedTime at={operations?.source.lastResponseAt ?? null} /></dd></dl>
          <p className="hint">A provider response does not verify an executable order book.</p>
          {operations && <details><summary>Source evidence</summary><p>{operations.source.reason}</p></details>}
        </section>

        <section className="mia-operation-stage" aria-label="Think: recorded evaluation">
          <span className="mia-operation-stage-name">Think</span>
          <h3>Recorded evaluation</h3>
          <Badge v={labels.scanner} tone={operations?.scanner.status === 'FAILED' ? 'b-warn' : 'b-neutral'} />
          <p>Current engine generation</p>
          <dl><dt>Last recorded completion</dt><dd><RecordedTime at={operations?.scanner.completedAt ?? null} /></dd></dl>
          <details>
            <summary>Latest recorded decision</summary>
            <p className="hint">Account activity; session attribution is not established.</p>
            {decision ? <>
              <p><strong>{symbol(decision.instrumentId)}</strong> · {decisionLabel}</p>
              <p>{decision.reason}</p>
              <p className="hint"><RecordedTime at={decision.at} /> · {decision.origin === 'AUTOMATIC' ? 'Automatic evaluation'
                : decision.origin === 'MANUAL' ? 'Manual evaluation' : 'Evaluation origin unverified'}</p>
              <Link to={`/decision/${encodeURIComponent(decision.id)}`}>Read decision evidence</Link>
            </> : <p>{operations?.latestDecision.reason ?? 'No verified decision observation is available.'}</p>}
          </details>
          {operations && <details><summary>Scan evidence</summary><p>{operations.scanner.reason}</p></details>}
        </section>

        <section className="mia-operation-stage" aria-label="Defend: position protection">
          <span className="mia-operation-stage-name">Defend</span>
          <h3>Position protection</h3>
          <Badge v={protection.title} tone={protection.kind === 'blocked' ? 'b-bad' : protection.kind === 'current' ? 'b-good' : 'b-warn'} />
          <p>PAPER account · current observation</p>
          <p>{protection.detail}</p>
          <Link to="/risk">Review protection</Link>
        </section>

        <section className="mia-operation-stage" aria-label="Execute: session receipts">
          <span className="mia-operation-stage-name">Execute</span>
          <h3>Session receipts</h3>
          <Badge v={executionTitle} tone="b-neutral" />
          <p>Current PAPER authorization</p>
          <p>{executionDetail}</p>
          <p className="hint">Recent evidence window; this is not a complete session total.</p>
          <Link to="/history">Account trade history</Link>
          {execution && <details><summary>Receipt evidence</summary><p>{execution.reason}</p>
            <p className="hint">{execution.window.inspectedRows} recent audit records inspected.
              {execution.window.truncated ? ' Additional records lie outside this response.' : ''}</p>
          </details>}
        </section>
      </div>

      {receipts.length > 0 && <details className="mia-operation-receipts" open>
        <summary>Recorded session fills</summary>
        <ol aria-label="Recorded session fills">
          {receipts.map(fill => <li key={fill.id}>
            <div className="row between"><strong>{fill.side === 'BUY' ? 'Entry' : 'Exit'} · {symbol(fill.instrumentId)}</strong>
              <RecordedTime at={fill.at} /></div>
            <p>{fmt.num(fill.qty, 8)} at {fmt.px(fill.price)} · fee {fmt.usd(fill.fee)}
              {fill.side === 'SELL' && (fill.closed ? ' · Position closed at this fill' : ' · Partial exit')}</p>
            {fill.decisionId && <Link to={`/decision/${encodeURIComponent(fill.decisionId)}`}>Opening decision evidence</Link>}
          </li>)}
        </ol>
        <p className="hint">Fill receipts record execution. Account reconciliation is reported separately above.</p>
      </details>}
    </Card>
  </section>;
}
