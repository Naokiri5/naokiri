import { useEffect, useState } from 'react';
import { fmt } from '../api';
import { smcStructurePresentation, type SmcStructureSample } from '../smcStructureEvidence';
import { Badge } from '../ui';

export function SmcStructureTelemetry({ sample, instrument, resultAsOf, serverAsOf, requestedAt }: {
  sample: SmcStructureSample | null | undefined;
  instrument: string | null;
  resultAsOf: number;
  serverAsOf: number | undefined;
  requestedAt: number | null;
}) {
  const [, expire] = useState(0);
  const { remainingMs, status, evidence } = smcStructurePresentation(sample, instrument,
    resultAsOf, serverAsOf, requestedAt, Date.now(), performance.now());
  useEffect(() => {
    if (remainingMs <= 0) return;
    const timer = window.setTimeout(() => expire(value => value + 1), Math.max(1, Math.ceil(remainingMs)));
    return () => window.clearTimeout(timer);
  }, [remainingMs, sample, instrument, resultAsOf, serverAsOf, requestedAt]);

  const range = evidence?.range;
  const sweep = evidence?.sweep;
  const displacement = evidence?.displacement;
  return <div className="col mia-research-detail" role="region" aria-label="DEEP SMC structure evidence">
    <div className="row between"><strong>Smart money concepts · Structure</strong><Badge v={status} /></div>
    {!evidence ? <div className="hint">Awaiting current closed-candle structure evidence for the selected instrument.</div> : <>
      {evidence.status !== 'INVALID' && <dl className="mia-facts">
        <dt>1h / 4h structure alignment</dt><dd>{evidence.bias}</dd>
        <dt>Dealing range</dt><dd>{range ? `${fmt.px(range.low)}–${fmt.px(range.high)} USDT` : 'Unavailable'}</dd>
        {range && <>
          <dt>Equilibrium</dt><dd>{fmt.px(range.equilibrium)} USDT</dd>
          <dt>Range location</dt><dd>{range.zone} · {fmt.px(range.evaluatedPrice)} USDT at {fmt.time(range.evaluatedAt)}</dd>
        </>}
        <dt>15m liquidity sweep / reclaim</dt><dd>{sweep ? `${sweep.side} · Level ${fmt.px(sweep.level)} · Wick ${fmt.px(sweep.wick)}` : 'Not observed'}</dd>
        {sweep && <><dt>Reclaimed at</dt><dd>{fmt.time(sweep.reclaimedAt)} · Relative volume {fmt.num(sweep.relativeVolume, 2)}×</dd></>}
        <dt>Displacement / fair value gap</dt><dd>{displacement ? `${displacement.direction} · ${fmt.px(displacement.gapLow)}–${fmt.px(displacement.gapHigh)} USDT` : 'Not observed'}</dd>
        {displacement && <><dt>Prior ATR multiple / body share</dt><dd>{fmt.num(displacement.rangeToPriorAtr, 2)}× / {fmt.num(displacement.bodyFraction * 100, 1)}%</dd></>}
      </dl>}
      {evidence.reasons.length > 0 && <details><summary>Evidence limitations</summary>
        <ul>{[...new Set(evidence.reasons)].map(reason => <li key={reason}>{reason.replaceAll('_', ' ').toLowerCase()}</li>)}</ul>
      </details>}
      <div className="hint">Closed-candle report {fmt.time(evidence.asOf)}{evidence.expiresAt !== null && ` · expires ${fmt.time(evidence.expiresAt)}`}.</div>
    </>}
    <div className="hint">Research only · Abstains. Continuous order-flow confirmation and independent strategy qualification are required. This report cannot authorize orders.</div>
  </div>;
}
