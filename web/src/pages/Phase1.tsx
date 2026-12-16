import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, fmt, useApi } from '../api';
import { Action, Badge, Card, Chg, Empty, ErrorLine, Freshness, Page, Stat, Tabs } from '../ui';
import { StepUp } from '../components/StepUp';
import { LatencyReliabilityCockpit } from '../components/LatencyReliabilityCockpit';
import { qhefBudgetSummary, qhefStageView } from '../qhefObservation';
import { ConnectedAccounts } from '../privy/WalletLogin';
import { SecurityCenter as PrivySecurityCenter } from '../privy/SecurityCenter';

/** Asset Discovery — ranked lists from live feeds only. */
export function Discover() {
  const [minVol, setMinVol] = useState(1e6); const { data, error } = useApi(`/api/discover?minVolume=${minVol}`, { topics: ['ticker', 'scan'] });
  const [tab, setTab] = useState('Volume leaders'); const nav = useNavigate();
  const lists: Record<string, any[]> = { 'Volume leaders': data?.volumeLeaders ?? [], Gainers: data?.gainers ?? [], Losers: data?.losers ?? [], 'Unusual volume': data?.unusualVolume ?? [], 'Large caps': data?.largeCaps ?? [] };
  const rows = lists[tab] ?? [];
  return <Page title="Asset Discovery" sub={<>Find assets worth a closer look. Every list is computed from live exchange data. {data?.note}</>}
    right={<><Freshness at={data?.asOf} /><select value={minVol} onChange={(e) => setMinVol(Number(e.target.value))} aria-label="Minimum 24h volume"><option value={1e6}>≥ $1M vol</option><option value={1e7}>≥ $10M</option><option value={1e8}>≥ $100M</option></select></>}>
    <ErrorLine e={error} />
    <Tabs tabs={[...Object.keys(lists), 'New DEX tokens']} value={tab} onChange={setTab} />
    {tab !== 'New DEX tokens' ? <Card flush title={`${rows.length} of ${data?.universe ?? 0} liquid pairs`}><div className="tablewrap"><table><thead><tr><th>Asset</th><th className="num">Price</th><th className="num">24h</th><th className="num">Volume</th><th className="num">Mkt cap</th><th className="num">Rel. vol 1h</th><th>Regime</th><th>Safety</th><th /></tr></thead>
      <tbody>{rows.map((r) => <tr key={r.instrumentId} className="click" onClick={() => nav(`/terminal/${r.symbol}`)}><td><b>{r.base}</b> <span className="faint">{r.name ?? ''}</span>{r.rank && <span className="faint"> #{r.rank}</span>}</td><td className="num">{fmt.px(r.price)}</td><td className="num"><Chg v={r.changePct} /></td><td className="num">{fmt.big(r.quoteVolume)}</td><td className="num">{fmt.big(r.marketCap)}</td><td className="num">{r.relVol1h == null ? '—' : `${fmt.num(r.relVol1h, 2)}×`}</td><td>{r.regime ? <Badge v={r.regime} /> : <span className="faint">not deep-scanned</span>}</td><td>{r.safety ? <Badge v={r.safety} /> : ''}</td><td><Action className="sm" label="Analyze" run={async () => { nav(`/terminal/${r.symbol}`); }} /></td></tr>)}</tbody></table>
      {!rows.length && <Empty>{tab === 'Unusual volume' ? 'Relative volume is available for deep-tier instruments once their candles load.' : 'Waiting for market data…'}</Empty>}</div></Card>
      : <Card flush title="Newest DEX token profiles" right={<Freshness at={data?.dexAsOf} />}><div className="banner info" style={{ margin: 12 }}>DEX tokens are never eligible for automated trading: contract-level honeypot checks need an on-chain provider. Names are untrusted external content.</div>
        <div className="tablewrap"><table><thead><tr><th>Token</th><th>Chain</th><th className="num">Liquidity</th><th className="num">Vol 24h</th><th className="num">24h</th><th>Age</th><th>Safety</th></tr></thead><tbody>{(data?.dexLaunches ?? []).map((p: any) => <tr key={p.pairAddress}><td><a href={p.url} target="_blank" rel="noreferrer noopener"><b>{p.baseSymbol}</b></a> <span className="faint">{p.baseName}</span></td><td>{p.chainId}</td><td className="num">{fmt.usd(p.liquidityUsd, 0)}</td><td className="num">{fmt.big(p.volume24h)}</td><td className="num"><Chg v={p.change24h} /></td><td className="faint">{p.pairCreatedAt ? fmt.ago(p.pairCreatedAt) : '—'}</td><td><Badge v={p.safety.status} title={p.safety.reasons.join('\n')} /></td></tr>)}</tbody></table>{!data?.dexLaunches?.length && <Empty>Loading DEX listings…</Empty>}</div></Card>}
  </Page>;
}

/** QHEF performance dashboard — measured latency vs budgets (Part 33.18/33.21). */
export function Qhef() {
  const { data, error, requestedAt, reload, setData } = useApi('/api/qhef', { every: 10_000, nonOverlapping: true });
  const [resetPending, setResetPending] = useState(false);
  const [invalidatedAfter, setInvalidatedAfter] = useState<number | null>(null);
  const [, setClockTick] = useState(0);
  // Evidence ages even when a request stalls or cockpit polling is paused.
  useEffect(() => { const timer = window.setInterval(() => setClockTick(value => value + 1), 1000);
    return () => window.clearInterval(timer); }, []);
  const monotonicNow = performance.now();
  const summary = qhefBudgetSummary((Array.isArray(data?.budgets) ? data.budgets : []).map((budget: unknown) =>
    qhefStageView(budget, { serverAt: data?.timestampEpochMs, requestedAt, monotonicNow,
      unavailable: !!error || resetPending, invalidatedAfter })));
  const report = error || resetPending || (invalidatedAfter !== null && (requestedAt === null || requestedAt <= invalidatedAfter)) ? null : data;
  const resetChanged = (pending: boolean, at: number) => {
    setResetPending(pending); setInvalidatedAfter(at);
    if (pending) setData(null);
    else void reload();
  };
  return <Page title="QHEF Performance" sub={<>Quantum HyperSpeed Execution Fabric: measured speed of MIA's own processing against engineering budgets. "Quantum" is a name for parallel analysis; no quantum hardware is used. {data?.note}</>}>
    <ErrorLine e={error} />
    <div className="grid g4" style={{ marginBottom: 14 }}>
      <Stat k="Current budgets met" v={report && summary.observed ? `${summary.met}/${summary.observed}` : '—'} s={error ? 'Telemetry unavailable' : !report ? 'Awaiting current telemetry' : `${summary.unavailable} stage(s) without current verified samples`} />
      <Stat k="Recorded event-loop delay p99" v={report?.eventLoop.samples ? `${report.eventLoop.p99} ms` : '—'} s={report ? `diagnostic beyond the ${report.eventLoop.samplingMs} ms sampler · mean ${report.eventLoop.mean} · max ${report.eventLoop.max} ms` : ''} tone={report && report.eventLoop.p99 > 100 ? 'warn' : undefined} />
      <Stat k="Process" v={report ? `${report.process.rssMb} MB` : '—'} s={report ? `heap ${report.process.heapUsedMb} MB · up ${Math.round(report.process.uptimeSec / 60)} min · Node ${report.process.node}` : ''} />
      <Stat k="Scan tiers" v={report ? `${report.tiers.t2Deep} deep` : '—'} s={report ? `${report.tiers.t1Broad} pairs in broad tier · ${report.scheduler.cycles} scan cycles` : ''} />
    </div>
    <LatencyReliabilityCockpit monotonicNow={monotonicNow} onResetChange={resetChanged} />
    <div className="grid g2" style={{ marginTop: 14 }}>
      <Card title="Recorded provider round trips (outside MIA's control)" flush><table><thead><tr><th>Stage</th><th className="num">n</th><th className="num">p50</th><th className="num">p95</th><th className="num">p99</th></tr></thead><tbody>{(report?.providers ?? []).map((p: any) => <tr key={p.stage}><td className="mono">{p.stage}</td><td className="num">{p.samples}</td><td className="num">{p.p50}</td><td className="num">{p.p95}</td><td className="num">{p.p99}</td></tr>)}</tbody></table>{!report?.providers?.length && <Empty>No current provider report available.</Empty>}</Card>
      <Card title="Fabric configuration"><div className="kv">
        <span>Market data</span><span>{report?.transport.marketData ?? 'Unavailable'}</span><span>Event bus</span><span>{report?.transport.eventBus ?? 'Unavailable'}</span>
        <span>Hot lane</span><span>tickers + position monitoring every {fmt.num(report?.scheduler.tickerIntervalMs == null ? null : report.scheduler.tickerIntervalMs / 1000, 0)} s · last {fmt.ago(report?.scheduler.lastTickerAt)}</span>
        <span>Scan lane</span><span>every {fmt.num(report?.scheduler.scanIntervalMs == null ? null : report.scheduler.scanIntervalMs / 1000, 0)} s · last {fmt.ago(report?.scheduler.lastScanAt)}</span>
        <span>Background lane</span><span>news, DEX, FX, large prints every {fmt.num(report?.scheduler.backgroundIntervalMs == null ? null : report.scheduler.backgroundIntervalMs / 1000, 0)} s</span>
        <span>Worker pool</span><span>{report?.workers.concurrency ?? '—'} concurrent · {report?.workers.deadlineMs ?? '—'} ms deadline (timeout = abstain) · {report?.workers.quarantined ?? '—'} quarantined</span>
        <span>Quorum</span><span>support ≥ {report?.workers.quorum.supportThreshold ?? '—'}, opposition ≤ {report?.workers.quorum.maxOpposition ?? '—'}, response ≥ {fmt.num(report?.workers.quorum.minResponseRatio == null ? null : report.workers.quorum.minResponseRatio * 100, 0)}% · not calibrated</span>
      </div></Card>
    </div>
  </Page>;
}

/** Security Center — live checks, sessions, auth events. Never shows secret values. */
/** Server-derived MFA status for the identity workspace (#158); never computed in the browser. */
export type IdentityMfa = { mfaEnabled: boolean; mfaEnrolled: boolean; mfaVerified: boolean };

export function SecurityCenter({ identity, walletOwnerId }: { identity?: IdentityMfa & {
  ownerId?: string; sessionDeadline?: number; activeSessions?: number; onSessionsChanged: () => void;
}; walletOwnerId?: string } = {}) {
  if (!identity) return <RuntimeSecurityCenter walletOwnerId={walletOwnerId} />;
  const { ownerId, sessionDeadline, activeSessions, onSessionsChanged, mfaEnabled, mfaEnrolled, mfaVerified } = identity;
  return <Page title="Security Center" sub="Owner identity, sign-in methods, and session permissions.">
    {/* Preview deployments omit the owner id; MFA setup and session revocation must still be available there. */}
    <PrivySecurityCenter auth={{ kind: 'authenticated', ownerId, mfaVerified: mfaEnabled && mfaVerified }}
      mfaEnabled={mfaEnabled} mfaEnrolled={mfaEnrolled}
      sessionRemainingMs={sessionDeadline === undefined ? undefined : Math.max(0, sessionDeadline - performance.now())}
      activeSessions={Number.isSafeInteger(activeSessions) ? activeSessions : undefined} onSessionsChanged={onSessionsChanged} />
  </Page>;
}

function RuntimeSecurityCenter({ walletOwnerId }: { walletOwnerId?: string }) {
  const { data, error, reload } = useApi('/api/security'); const [pw, setPw] = useState(''); const [area, setArea] = useState('All');
  const areas = ['All', ...new Set<string>((data?.checks ?? []).map((c: any) => c.area))];
  const checks = (data?.checks ?? []).filter((c: any) => area === 'All' || c.area === area);
  return <Page title="Security Center" sub="Live security checks, sessions and sign-in activity. Secrets are reported as configured or not, never shown.">
    <ErrorLine e={error} />
    {walletOwnerId && <ConnectedAccounts ownerId={walletOwnerId} />}
    <div className="grid g3" style={{ marginBottom: 14 }}><Stat k="Passing" v={data?.summary.pass ?? '—'} tone="up" /><Stat k="Warnings" v={data?.summary.warn ?? '—'} tone={data?.summary.warn ? 'warn' : undefined} /><Stat k="Failing" v={data?.summary.fail ?? '—'} tone={data?.summary.fail ? 'down' : undefined} /></div>
    <Card title="Security checks" flush right={<select value={area} onChange={(e) => setArea(e.target.value)} aria-label="Area">{areas.map((a) => <option key={a}>{a}</option>)}</select>}>
      <table><tbody>{checks.map((c: any) => <tr key={c.id}><td className="mono faint">{c.id}</td><td>{c.area}</td><td><b>{c.name}</b><div className="hint">{c.detail}</div></td><td><Badge v={c.status} tone={c.status === 'PASS' ? 'b-good' : c.status === 'FAIL' ? 'b-bad' : c.status === 'WARN' ? 'b-warn' : 'b-neutral'} /></td></tr>)}</tbody></table></Card>
    <div className="grid g2" style={{ marginTop: 14 }}>
      <Card title={`Active sessions (${data?.sessions.length ?? 0})`}><div className="col">
        <table><tbody>{(data?.sessions ?? []).map((s: any) => <tr key={s.id}><td className="mono faint">{s.id}…</td><td>signed in {fmt.ago(s.createdAt)}</td><td className="faint">expires {fmt.time(s.expiresAt)}</td><td>{s.current && <Badge v="THIS DEVICE" tone="b-info" />}</td></tr>)}</tbody></table>
        <div className="row"><StepUp value={pw} onChange={setPw} /><Action className="danger" label="Sign out all other sessions" run={async () => { await api('/api/security/sessions/revoke-others', { body: { password: pw } }); setPw(''); reload(); }} /></div>
        <div className="hint">Change your passphrase in <Link to="/settings">Settings</Link>; that signs out every session.</div></div></Card>
      <Card title="Sign-in & security events" flush><div className="tablewrap" style={{ maxHeight: 320 }}><table><tbody>{(data?.authEvents ?? []).map((e: any, i: number) => <tr key={i}><td className="faint" style={{ whiteSpace: 'nowrap' }}>{fmt.time(e.ts)}</td><td><Badge v={e.action} tone={e.action.includes('failed') ? 'b-bad' : 'b-neutral'} /></td><td className="hint">{e.detail?.slice(0, 120)}</td></tr>)}</tbody></table>{!data?.authEvents?.length && <Empty>No events.</Empty>}</div></Card>
    </div>
    <Card title="More" className="" ><div className="row"><Link to="/qa">Release gates & audit log →</Link><Link to="/wallet">Withdrawal freeze →</Link><Link to="/risk">Emergency controls →</Link></div></Card>
  </Page>;
}

/** Copy Trading — honest dependency state; no simulated wallets. */
export function CopyTrading() {
  const { data, error } = useApi('/api/copy');
  return <Page title="Copy Trading" sub="Follow verified whale wallets — every copied trade still goes through safety, QCI, the decision engine and your risk limits.">
    <ErrorLine e={error} />
    <div className="banner stale">Not available yet: copy trading needs an on-chain data provider to see wallet activity. Nothing on this page is simulated.</div>
    <div className="grid g2">
      <Card title="What it needs"><table><tbody>{(data?.requirements ?? []).map((r: any) => <tr key={r.providerId}><td>{r.name}</td><td><Badge v={r.status} /></td></tr>)}</tbody></table><div className="hint" style={{ marginTop: 8 }}>When you are ready, Claude will ask for the provider key through a secure form — never paste keys into chat. <Link to="/connections">Connections Hub →</Link></div></Card>
      <Card title="How it will work (safety pipeline)"><ol style={{ margin: 0, paddingLeft: 18 }}>{(data?.pipeline ?? []).map((p: string) => <li key={p} className="muted">{p}</li>)}</ol></Card>
    </div>
    <div className="grid g2" style={{ marginTop: 14 }}>
      <Card title="Followed wallets"><Empty>No wallets — wallet tracking is not connected.</Empty></Card>
      <Card title="Copy rules"><Empty>Rules (max size per copy, allowed assets, delay limits) become available once wallet data is connected.</Empty></Card>
    </div>
    <div className="hint" style={{ marginTop: 12 }}>Meanwhile, large exchange trades are tracked on the <Link to="/whales">Whale & Launch Monitor</Link>.</div>
  </Page>;
}

/** Trading history — orders and closed trades with filters + CSV export. */
export function History() {
  const [f, setF] = useState({ instrument: '', status: '', purpose: '', days: '30' });
  // Anchor the period to when it was chosen. Reading Date.now() on every render made a new URL each time, so
  // useApi started a new request on every re-render (hundreds a second on an open page).
  const [periodAnchor, setPeriodAnchor] = useState(() => Date.now());
  const qs = new URLSearchParams(Object.entries({ instrument: f.instrument, status: f.status, purpose: f.purpose, from: f.days ? String(periodAnchor - Number(f.days) * 86400_000) : '' }).filter(([, v]) => v)).toString();
  const { data, error } = useApi(`/api/history?${qs}`, { topics: ['order', 'position'] }); const [tab, setTab] = useState('Closed trades');
  const s = data?.summary;
  return <Page title="Trading History" sub="Every paper order and closed trade, filterable and exportable. All entries are simulated (paper)."
    right={<><a href={`/api/history.csv?${qs}&kind=trades`}><button>Export trades CSV</button></a><a href={`/api/history.csv?${qs}`}><button>Export orders CSV</button></a></>}>
    <ErrorLine e={error} />
    <Card><div className="row">
      <input placeholder="Symbol (e.g. BTC)" value={f.instrument} onChange={(e) => setF({ ...f, instrument: e.target.value.replace(/[^A-Za-z0-9]/g, '') })} style={{ width: 150 }} aria-label="Symbol" />
      <select value={f.days} onChange={(e) => { setPeriodAnchor(Date.now()); setF({ ...f, days: e.target.value }); }} aria-label="Period"><option value="1">24 hours</option><option value="7">7 days</option><option value="30">30 days</option><option value="365">1 year</option><option value="">All time</option></select>
      <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })} aria-label="Order status"><option value="">Any status</option>{['FILLED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'ACTIVE', 'PENDING_APPROVAL'].map((x) => <option key={x}>{x}</option>)}</select>
      <select value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} aria-label="Order purpose"><option value="">Any purpose</option><option>ENTRY</option><option>EXIT</option><option>PROTECTIVE_STOP</option></select>
    </div></Card>
    <div className="grid g4" style={{ margin: '14px 0' }}><Stat k="Closed trades" v={s?.closedTrades ?? '—'} /><Stat k="Net PnL (paper)" v={fmt.usd(s?.netPnl)} tone={s && s.netPnl < 0 ? 'down' : 'up'} /><Stat k="Orders" v={s?.orders ?? '—'} s={s ? `${s.filled} filled · ${s.rejected} rejected` : ''} /><Stat k="Fees paid" v={fmt.usd(s?.fees)} /></div>
    <Tabs tabs={['Closed trades', 'Orders']} value={tab} onChange={setTab} />
    {tab === 'Closed trades' ? <Card flush><div className="tablewrap"><table><thead><tr><th>Closed</th><th>Instrument</th><th>Strategy</th><th className="num">Entry</th><th className="num">Exit</th><th>Reason</th><th className="num">Fees</th><th className="num">Net</th><th className="num">R</th></tr></thead><tbody>{(data?.trades ?? []).map((t: any) => <tr key={t.id}><td className="faint">{fmt.time(t.closed_at)}</td><td>{t.instrument.split(':')[2]}</td><td>{t.strategy}</td><td className="num">{fmt.px(t.entry_price)}</td><td className="num">{fmt.px(t.exit_price)}</td><td><Badge v={t.exit_reason} /></td><td className="num">{fmt.usd(t.fees)}</td><td className={`num ${t.realized_pnl < 0 ? 'down' : 'up'}`}>{fmt.usd(t.realized_pnl)}</td><td className="num">{t.planned_risk ? (t.realized_pnl / t.planned_risk).toFixed(2) : '—'}</td></tr>)}</tbody></table>{!data?.trades?.length && <Empty>No closed trades in this period.</Empty>}</div></Card>
      : <Card flush><div className="tablewrap"><table><thead><tr><th>Created</th><th>Instrument</th><th>Side</th><th>Purpose</th><th className="num">Qty</th><th className="num">Avg price</th><th className="num">Fees</th><th>Status</th></tr></thead><tbody>{(data?.orders ?? []).map((o: any) => <tr key={o.id}><td className="faint">{fmt.time(o.created_at)}</td><td>{o.instrument.split(':')[2]}</td><td><Badge v={o.side} /></td><td>{o.purpose}</td><td className="num">{o.qty}</td><td className="num">{fmt.px(o.avg_price)}</td><td className="num">{fmt.usd(o.fees, 4)}</td><td><Badge v={o.status} title={o.reject_reason ?? ''} /></td></tr>)}</tbody></table>{!data?.orders?.length && <Empty>No orders match.</Empty>}</div></Card>}
  </Page>;
}
