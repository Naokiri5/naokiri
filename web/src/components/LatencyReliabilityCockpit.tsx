import { useState } from 'react';
import { api, useApi } from '../api';
import { qhefBudgetSummary, qhefObservedSlaPass, qhefStageView, type QhefStageStatus } from '../qhefObservation';
import { Badge, Card, ErrorLine, Meter, Stat } from '../ui';

type Stage = {
  stage: string;
  lane: string;
  description: string;
  metric: 'p95' | 'p99';
  budgetMs: number | null;
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  status: QhefStageStatus;
};
type Book = {
  symbol: string;
  syncState: 'REST_SNAPSHOT_UNVERIFIED';
  lastUpdateId: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  spreadBps: number | null;
  ageMs: number | null;
};
type LatencySnapshot = {
  schemaVersion: 1;
  timestampEpochMs: number | null;
  slaOverallPass: boolean | null;
  stages: Stage[];
  eventLoop: {
    eldP50Ms: number;
    eldP95Ms: number;
    eldP99Ms: number;
    eldMaxMs: number;
    eluActiveRatio: number | null;
    overloaded: boolean | null;
    samples: number;
    samplingMs: number;
  };
  books: Book[];
  transport: {
    mode: 'REST_POLLING';
    websocketConnected: null;
    usedWeight1m: number | null;
    rateLimitCooldownUntilEpochMs: number | null;
    weightHardLimit1m: number;
    weightSoftWatermark1m: number;
  };
  limitations: string[];
};
const fmtMs = (ms: number | null | undefined) => ms == null || !Number.isFinite(ms) ? '—' : `${ms.toFixed(1)} ms`;
const fmtVal = (n: number | null) => n == null || !Number.isFinite(n) ? '—' : n.toLocaleString(undefined, { maximumFractionDigits: 5 });
const tone = (status: Stage['status']) =>
  status === 'WITHIN_BUDGET' ? 'b-good' : status === 'OVER_BUDGET' ? 'b-bad' : 'b-neutral';

/**
 * QHEF-owned MIA latency cockpit. One measured data source; no parallel latency monitor,
 * order book, authentication system, or new trading authority.
 */
export function LatencyReliabilityCockpit({ monotonicNow, onResetChange }: {
  monotonicNow: number;
  onResetChange: (pending: boolean, at: number) => void;
}) {
  const [intervalMs, setIntervalMs] = useState(1000);
  const { data, error, requestedAt, reload, setData } = useApi<LatencySnapshot>('/api/telemetry/latency', {
    every: intervalMs, nonOverlapping: true,
  });
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [invalidatedAfter, setInvalidatedAfter] = useState<number | null>(null);
  const snapshot = !error && !resetting && (invalidatedAfter === null || (requestedAt !== null && requestedAt > invalidatedAfter)) ? data : null;
  const stages = (Array.isArray(snapshot?.stages) ? snapshot.stages : []).map(stage => ({ stage,
    view: qhefStageView(stage, { serverAt: snapshot?.timestampEpochMs, requestedAt,
      monotonicNow: Math.max(monotonicNow, performance.now()), invalidatedAfter }),
  }));
  const summary = qhefBudgetSummary(stages.map(({ view }) => view));
  const observedPass = qhefObservedSlaPass(summary.pass, snapshot?.slaOverallPass);

  const reset = async () => {
    setResetting(true); setResetError(null); setData(null);
    onResetChange(true, performance.now());
    try {
      // Existing same-origin owner session and x-mia-csrf; never store tokens in browser storage.
      await api<{ reset: true }>('/api/telemetry/latency/reset', { method: 'POST', body: {} });
    } catch (cause) {
      setResetError(cause instanceof Error ? cause.message : 'Reset failed');
    } finally {
      // A request sent before reset settled cannot restore its old healthy view.
      const resetAt = performance.now();
      setInvalidatedAfter(resetAt);
      setResetting(false);
      onResetChange(false, resetAt);
      void reload();
    }
  };

  const loop = snapshot?.eventLoop;
  const label = error ? 'TELEMETRY UNAVAILABLE' : !snapshot ? 'NO DATA' : observedPass === null ? 'INCOMPLETE SLA DATA'
    : observedPass ? 'OBSERVED SLA PASS' : 'OBSERVED SLA DEGRADED';
  return <section aria-label="Latency and Reliability Cockpit">
    <Card title="Latency & Reliability Cockpit" right={<>
      <label className="row" style={{ gap: 6 }}>Polling
        <select aria-label="Latency polling interval" value={intervalMs} onChange={(e) => setIntervalMs(Number(e.target.value))}>
          <option value={500}>500 ms</option><option value={1000}>1 s</option><option value={2500}>2.5 s</option><option value={0}>Paused</option>
        </select>
      </label>
      <button className="sm" disabled={resetting} onClick={() => void reset()} aria-label="Reset latency telemetry">{resetting ? 'Resetting…' : 'Reset histograms'}</button>
    </>}>
      <div className="col">
        <div className="row between">
          <Badge v={label} tone={error ? 'b-bad' : observedPass === null ? 'b-neutral' : observedPass ? 'b-good' : 'b-bad'} />
          <span className="hint">{intervalMs === 0 ? 'Updates paused' : `Polling every ${intervalMs} ms`} · {snapshot?.timestampEpochMs ? `report ${new Date(snapshot.timestampEpochMs).toLocaleTimeString()}` : 'awaiting sample'}</span>
        </div>
        <ErrorLine e={error} /><ErrorLine e={resetError} />
        <div className="grid g3">
          <Stat k="Recorded event-loop delay p99" v={loop?.samples ? fmtMs(loop.eldP99Ms) : '—'} s={loop?.samples ? `p50 ${fmtMs(loop.eldP50Ms)} · p95 ${fmtMs(loop.eldP95Ms)}` : 'Awaiting a sample'} tone={loop?.overloaded ? 'warn' : undefined} />
          <Stat k="Recorded event-loop utilization" v={loop?.eluActiveRatio == null ? '—' : `${(loop.eluActiveRatio * 100).toFixed(1)}%`} s="Diagnostic at last refresh; not an entry-health verdict or CPU usage" tone={loop?.overloaded ? 'warn' : undefined} />
          <Stat k="Market depth transport" v={snapshot?.transport.mode ?? '—'} s="Independent REST snapshots; not a synchronized WebSocket order book" />
        </div>
        {!!loop?.samples && <div className="grid g2">
          <Meter label="ELD p99 engineering threshold" value={loop.eldP99Ms} limit={25} unit=" ms" dp={1} />
          {loop.eluActiveRatio != null && <Meter label="ELU threshold" value={loop.eluActiveRatio * 100} limit={85} unit="%" dp={1} />}
        </div>}
        <div className="tablewrap">
          <table><thead><tr><th>Measured stage</th><th>Lane</th><th className="num">Current samples</th><th className="num">Last sample age</th><th className="num">p50</th><th className="num">p95</th><th className="num">p99</th><th>Budget</th><th>Status</th></tr></thead>
          <tbody>{stages.map(({ stage: s, view }) => <tr key={s.stage} title={s.description}>
            <td className="mono">{s.stage}</td><td>{s.lane}</td><td className="num" title={view.retainedSamples === null ? 'Retained history unavailable' : `${view.retainedSamples} observations retained in the server ring`}>{view.currentSamples}</td><td className="num">{fmtMs(view.ageMs)}</td><td className="num">{fmtMs(view.p50Ms)}</td>
            <td className="num">{fmtMs(view.p95Ms)}</td><td className="num">{fmtMs(view.p99Ms)}</td>
            <td>{s.metric} ≤ {s.budgetMs == null ? '—' : fmtMs(s.budgetMs)}</td>
            <td><Badge v={view.status} tone={tone(view.status)} /></td>
          </tr>)}</tbody></table>
          {!snapshot && <div className="hint" role="status">{error ? 'Current telemetry is unavailable.' : 'Loading measured QHEF stages…'}</div>}
        </div>
        <div className="hint">Percentiles and counts use the same current observation window. A paused or delayed report expires when its first contributing sample expires. Event-loop values are recorded diagnostics.</div>
      </div>
    </Card>
    <div className="grid g2" style={{ marginTop: 14 }}>
      <Card title="Order-book observation (REST only)" flush>
        <div className="tablewrap" style={{ maxHeight: 300 }}><table><thead><tr><th>Symbol</th><th>Sync verification</th><th className="num">Age</th><th className="num">Bid</th><th className="num">Ask</th><th className="num">Spread (bps)</th></tr></thead><tbody>
          {(snapshot?.books ?? []).map((b) => <tr key={b.symbol}><td className="mono">{b.symbol}</td><td><Badge v="UNVERIFIED REST" tone="b-warn" /></td><td className="num">{fmtMs(b.ageMs)}</td><td className="num">{fmtVal(b.bestBid)}</td><td className="num">{fmtVal(b.bestAsk)}</td><td className="num">{fmtVal(b.spreadBps)}</td></tr>)}
        </tbody></table>{snapshot && snapshot.books.length === 0 && <div className="hint">No tracked depth snapshots yet.</div>}</div>
      </Card>
      <Card title="Venue rate-limit evidence">
        <div className="col">
          <div className="hint">X-MBX-USED-WEIGHT-1M / 429 / 418: not collected by the current REST adapter. Displaying zero usage or a cooldown timer would be misleading.</div>
          <div className="kv"><span>Hard documented cap</span><span>{snapshot?.transport.weightHardLimit1m ?? 6000}/min (configuration reference)</span>
          <span>Soft engineering watermark</span><span>{snapshot?.transport.weightSoftWatermark1m ?? 4800}/min (configuration reference)</span>
          <span>Actual used weight</span><span>Not instrumented</span>
          <span>Retry-after cooldown</span><span>Not instrumented</span></div>
        </div>
      </Card>
    </div>
    {snapshot && <div className="hint" style={{ marginTop: 8 }}>Observability only · Not a release gate · Does not authorize real-money trading.</div>}
  </section>;
}
