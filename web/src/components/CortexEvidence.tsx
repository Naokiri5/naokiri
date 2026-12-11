import { Link } from 'react-router-dom';
import { fmt } from '../api';
import { decisionRecordPath } from '../nav';
import { Badge, Card, Empty } from '../ui';

/** Display projection of the existing server-verified, historical CORTEX detail. */
export interface CortexPerception {
  status: 'READY' | 'ABSTAIN';
  tradingAuthority: false;
  reasons: readonly string[];
  frame: PerceptionFrame | null;
  formulaEvidenceStatus?: 'CAPTURED' | 'NOT_CAPTURED' | 'UNVERIFIED';
}

interface PerceptionFrame {
  version: 'mia.qci.perception.v1';
  instrumentId: string;
  strategyId: string;
  strategyVersion: string;
  regime: string;
  snapshotCapturedAt: string;
  asOf: string;
  expiresAt: string;
  snapshotId: string;
  contextHash: string;
  frameHash: string;
  domains: readonly { domain: string }[];
  groups: readonly {
    domain: string; groupId: string; sourceIds: readonly string[]; opposition: number; veto: boolean;
  }[];
  sharedSources: readonly { sourceId: string }[];
  missingDomains: readonly string[];
  missingMandatoryWorkers: readonly string[];
  conflictDomains: readonly string[];
  opposingMandatoryWorkers: readonly string[];
  staleInputs: readonly string[];
  recall: OutcomeRecall | null;
  recallUnavailableReason: 'NOT_CAPTURED' | 'CAPTURED_RECALL_UNVERIFIED' | null;
  formulaEvidence?: {
    schemaVersion: 'mia.ditas.f02.v1'; formulaId: 'F02'; formulaVersion: '1'; financialAuthority: false;
    instrumentId: string; timeframe: '15m' | '1h' | '4h'; contextHash: string;
    barOpenAtMs: number; barReceivedAtMs: number; inputAvailableThroughMs: number; capturedAtMs: number;
    definitionHash: string; manifestHash: string; evidenceHash: string;
    outputs: readonly { period: 20 | 50; parameterHash: string; value: number }[];
  };
}

interface OutcomeRecall {
  schemaVersion: 'mia.ditas.recall.v1';
  tradingAuthority: false;
  similarityIsProbability: false;
  evidence: 'PRIOR_PAPER_OUTCOMES_NOT_CALIBRATION';
  status: 'READY' | 'INSUFFICIENT_EVIDENCE' | 'ABSTAIN';
  asOf: number;
  scope: { timeframe: string; regime: string };
  reasons: readonly string[];
  scan: { scanned: number; truncated: boolean };
  episodes: readonly {
    positionId: string; decisionId: string; snapshotId: string; outcomeHash: string;
    closedAt: number; availableAt: number; netPnl: number; netR: number | null; similarity: number; coverage: number;
  }[];
}

function RecordedTime({ value }: { value: number | string }) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return <>Unavailable</>;
  return <time dateTime={date.toISOString()}>{fmt.time(value)}</time>;
}

function ReasonList({ values }: { values: readonly string[] }) {
  return Array.isArray(values) && values.length > 0
    ? <ul>{values.filter(reason => typeof reason === 'string').map((reason, index) => <li key={index}>{reason.replaceAll('_', ' ')}</li>)}</ul>
    : null;
}

const isDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function RecordedEma({ frame, status }: { frame: PerceptionFrame; status: CortexPerception['formulaEvidenceStatus'] }) {
  const evidence = frame.formulaEvidence;
  if ((status === undefined || status === 'NOT_CAPTURED') && evidence === undefined)
    return <Empty>Moving-average evidence was not captured in the original snapshot.</Empty>;
  if (status !== 'CAPTURED' || !evidence || evidence.schemaVersion !== 'mia.ditas.f02.v1' ||
      evidence.formulaId !== 'F02' || evidence.formulaVersion !== '1' || evidence.financialAuthority !== false ||
      evidence.instrumentId !== frame.instrumentId || evidence.contextHash !== frame.contextHash ||
      !['15m', '1h', '4h'].includes(evidence.timeframe) ||
      ![evidence.contextHash, evidence.manifestHash, evidence.definitionHash, evidence.evidenceHash].every(isDigest) ||
      ![evidence.barOpenAtMs, evidence.barReceivedAtMs, evidence.inputAvailableThroughMs, evidence.capturedAtMs].every(Number.isSafeInteger) ||
      evidence.barOpenAtMs <= 0 || evidence.barOpenAtMs >= evidence.barReceivedAtMs ||
      evidence.barReceivedAtMs > evidence.inputAvailableThroughMs || evidence.inputAvailableThroughMs > evidence.capturedAtMs ||
      evidence.capturedAtMs !== Date.parse(frame.snapshotCapturedAt) || !Array.isArray(evidence.outputs) || evidence.outputs.length !== 2 ||
      evidence.outputs.some((output, i) => output?.period !== (i === 0 ? 20 : 50) ||
        !isDigest(output.parameterHash) || !Number.isFinite(output.value) || output.value <= 0))
    return <Empty>Captured moving-average evidence could not be verified.</Empty>;
  return <details>
    <summary>Recorded moving averages · {evidence.timeframe} · F02 v{evidence.formulaVersion}</summary>
    <dl className="mia-facts">
      <dt>EMA 20</dt><dd>{fmt.px(evidence.outputs[0].value)}</dd>
      <dt>EMA 50</dt><dd>{fmt.px(evidence.outputs[1].value)}</dd>
      <dt>Latest input receipt</dt><dd><RecordedTime value={evidence.inputAvailableThroughMs} /></dd>
      <dt>Formula manifest</dt><dd><code>{evidence.manifestHash}</code></dd>
    </dl>
  </details>;
}

function PriorOutcomes({ frame }: { frame: PerceptionFrame }) {
  const { recall } = frame;
  if (recall == null) return <Empty>{frame.recallUnavailableReason === 'NOT_CAPTURED'
    ? 'Recall was not captured in the original snapshot.' : 'Captured recall could not be verified.'}</Empty>;
  if (recall.schemaVersion !== 'mia.ditas.recall.v1' || recall.tradingAuthority !== false ||
      recall.similarityIsProbability !== false || recall.evidence !== 'PRIOR_PAPER_OUTCOMES_NOT_CALIBRATION' ||
      !Array.isArray(recall.episodes) || !recall.scope || !recall.scan ||
      !['READY', 'INSUFFICIENT_EVIDENCE', 'ABSTAIN'].includes(recall.status) ||
      (recall.status === 'READY') !== (recall.episodes.length > 0))
    return <Empty>Captured recall could not be verified.</Empty>;
  return <div className="col">
    <p className="hint">Frozen as of <RecordedTime value={recall.asOf} /> · {recall.scope.timeframe} · {recall.scope.regime}.
      {' '}The bounded search examined {recall.scan.scanned} candidate records{recall.scan.truncated ? ' and reached a search limit' : ''}.</p>
    {recall.status === 'INSUFFICIENT_EVIDENCE' && <Empty>Insufficient prior PAPER evidence.</Empty>}
    {recall.status === 'ABSTAIN' && <Empty>Recall abstained at the original cutoff.</Empty>}
    <ReasonList values={recall.reasons} />
    {recall.status === 'READY' && <div className="tablewrap"><table aria-label="Verified prior PAPER outcomes">
      <thead><tr><th scope="col">Prior decision</th><th scope="col">Closed</th><th scope="col">Available from</th>
        <th scope="col">Net P&amp;L</th><th scope="col">Net R</th><th scope="col">Similarity</th><th scope="col">Coverage</th></tr></thead>
      <tbody>{recall.episodes.map(episode => {
        const link = decisionRecordPath(episode.decisionId);
        return <tr key={episode.positionId}>
          <td>{link ? <Link to={link}>{episode.decisionId}</Link> : 'Unavailable'}
            <details><summary>Outcome provenance</summary><dl className="mia-facts">
              <dt>Position</dt><dd><code>{episode.positionId}</code></dd>
              <dt>Snapshot</dt><dd><code>{episode.snapshotId}</code></dd>
              <dt>Outcome hash</dt><dd><code>{episode.outcomeHash}</code></dd>
            </dl></details>
          </td>
          <td><RecordedTime value={episode.closedAt} /></td><td><RecordedTime value={episode.availableAt} /></td>
          <td className="num">{fmt.usd(episode.netPnl)}</td><td className="num">{fmt.num(episode.netR, 2)}</td>
          <td className="num">{fmt.num(episode.similarity, 3)}</td><td className="num">{fmt.num(episode.coverage, 3)}</td>
        </tr>;
      })}</tbody>
    </table></div>}
    <p className="hint">Similarity describes matched observations. Outcome recall is historical evidence only.</p>
  </div>;
}

export function CortexEvidence({ perception }: { perception?: CortexPerception | null }) {
  const accepted = perception?.tradingAuthority === false && (perception.status === 'READY' || perception.status === 'ABSTAIN');
  const status = accepted ? perception.status : null;
  const reasons = accepted ? perception.reasons : [];
  const record = accepted ? perception.frame : null;
  const frame = record?.version === 'mia.qci.perception.v1' &&
    [record.domains, record.groups, record.sharedSources, record.missingDomains, record.missingMandatoryWorkers,
      record.conflictDomains, record.opposingMandatoryWorkers, record.staleInputs].every(Array.isArray) ? record : null;
  return <Card title="BrainOS evidence" right={<Badge v="Historical evidence" />}>
    <div className="col">
      <h3>Recorded perception</h3>
      {!frame ? <>
        <Empty>{perception == null ? 'Perception evidence was not captured for this record.' : 'Perception evidence could not be verified.'}</Empty>
        <ReasonList values={reasons} />
      </> : <>
        <p><Badge v={status === 'READY' ? 'Ready at cutoff' : 'Abstained at cutoff'} />{' '}
          The original QCI window applies to this recorded evidence.</p>
        <dl className="mia-facts">
          <dt>Instrument</dt><dd>{frame.instrumentId}</dd>
          <dt>Strategy</dt><dd>{frame.strategyId} · v{frame.strategyVersion}</dd>
          <dt>Regime</dt><dd>{frame.regime}</dd>
          <dt>Snapshot captured</dt><dd><RecordedTime value={frame.snapshotCapturedAt} /></dd>
          <dt>Consensus cutoff</dt><dd><RecordedTime value={frame.asOf} /></dd>
          <dt>Original QCI expiry</dt><dd><RecordedTime value={frame.expiresAt} />{' '}
            {Date.parse(frame.expiresAt) <= Date.now() && <Badge v="Expired" />}</dd>
          <dt>Evidence coverage</dt><dd>{frame.domains.length} domains reported · {frame.groups.length} dependency groups · {frame.sharedSources.length} shared sources</dd>
          <dt>Missing required evidence</dt><dd>{[...frame.missingDomains, ...frame.missingMandatoryWorkers].join(', ') || 'None reported at cutoff'}</dd>
          <dt>Dissent</dt><dd>{frame.groups.filter(group => group.opposition > 0).length} groups with opposition{' '}
            · conflicts in {frame.conflictDomains.join(', ') || 'no reported domains'}{' '}
            · opposing mandatory workers: {frame.opposingMandatoryWorkers.join(', ') || 'none reported'}</dd>
        </dl>
        {!!frame.staleInputs.length && <><p className="warn">Inputs stale or unavailable at cutoff</p><ReasonList values={frame.staleInputs} /></>}
        <ReasonList values={reasons} />
        <details><summary>Snapshot and source groups</summary>
          <dl className="mia-facts">
            <dt>Snapshot ID</dt><dd><code>{frame.snapshotId}</code></dd>
            <dt>Context hash</dt><dd><code>{frame.contextHash}</code></dd>
            <dt>Frame hash</dt><dd><code>{frame.frameHash}</code></dd>
            <dt>Shared sources</dt><dd>{frame.sharedSources.map(source => source.sourceId).join(', ') || 'None reported'}</dd>
          </dl>
          {frame.groups.length > 0 && <div className="tablewrap"><table aria-label="Recorded dependency groups">
            <thead><tr><th scope="col">Domain</th><th scope="col">Group</th><th scope="col">Source IDs</th><th scope="col">Opposition</th></tr></thead>
            <tbody>{frame.groups.map(group => <tr key={`${group.domain}/${group.groupId}`}>
              <td>{group.domain}</td><td>{group.groupId}</td><td>{group.sourceIds.join(', ')}</td>
              <td>{group.opposition}{group.veto && <> <Badge v="VETO" tone="b-warn" /></>}</td>
            </tr>)}</tbody>
          </table></div>}
        </details>
        <RecordedEma frame={frame} status={perception?.formulaEvidenceStatus} />
        <h3>Prior PAPER outcomes</h3>
        <PriorOutcomes frame={frame} />
      </>}
    </div>
  </Card>;
}
