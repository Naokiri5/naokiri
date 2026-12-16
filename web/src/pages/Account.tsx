import { SectionIndex } from '../components/SectionIndex';
import { useWorkspacePreferences } from '../workspacePreferences';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, authInfo, fmt, useApi } from '../api';
import { ConnectedWallets } from '../privy/WalletLogin';
import { Action, Badge, Card, Empty, ErrorLine, Page, Tabs } from '../ui';
import { StepUp } from '../components/StepUp';
import { Icon, type IconName } from '../brand';
import { useMiaTheme } from '../theme';

export function Wallet({ walletOwnerId, identityOnly = false }: { walletOwnerId?: string; identityOnly?: boolean }) {
  const { data, error, reload } = useApi(identityOnly ? null : '/api/wallet');
  const [form, setForm] = useState({ label: '', network: 'ethereum', address: '' }); const [check, setCheck] = useState<any>(null);
  const [wd, setWd] = useState({ network: 'ethereum', asset: 'ETH', amount: '', addressId: '' }); const [pw, setPw] = useState(''); const [preview, setPreview] = useState<any>(null);
  const net = data?.networks.find((n: any) => n.id === wd.network);
  if (identityOnly) return <Page title="Wallet" sub="Wallets linked to your verified Privy account.">
    {walletOwnerId ? <ConnectedWallets ownerId={walletOwnerId} /> : <Card title="Linked wallets"><p className="muted">Linked accounts appear on the canonical MIA domain.</p></Card>}
    <p className="hint">Wallet signing and withdrawals are locked.</p>
  </Page>;
  return <Page title="Wallet & Withdrawals" sub={data?.custody}>
    <ErrorLine e={error} />
    {authInfo.mode === 'privy' && <><ConnectedWallets ownerId={walletOwnerId} /><div style={{height:14}} /></>}
    <div className="banner stale">Withdrawals are BLOCKED BY RELEASE GATE: no isolated signing service exists in this build. The flow below validates and previews only, and records an audit entry. The trading bot and Trader Joe have no access to this workflow.</div>
    <div className="grid g2">
      <Card title="Verified address book"><div className="col">
        <div className="row"><input placeholder="Label" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} style={{ width: 120 }} />
          <select value={form.network} onChange={(e) => setForm({ ...form, network: e.target.value })} aria-label="Network">{data?.networks.map((n: any) => <option key={n.id} value={n.id}>{n.name}</option>)}</select></div>
        <input placeholder="Destination address" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} className="mono" />
        <div className="row"><Action label="Validate" run={async () => setCheck(await api('/api/wallet/validate', { body: { network: form.network, address: form.address } }))} />
          <Action className="primary" label="Add (24h cooling-off)" run={async () => { const r = await api('/api/wallet/address', { body: form }); setCheck({ valid: true, warnings: r.warnings }); setForm({ ...form, address: '', label: '' }); reload(); }} /></div>
        {check && <div className={check.valid ? 'ok' : 'err'}>{check.valid ? `Valid${check.normalized ? `: ${check.normalized}` : ''}` : check.error}{check.warnings?.map((w: string) => <div key={w} className="hint warn">{w}</div>)}</div>}
        <table><tbody>{(data?.addresses ?? []).map((a: any) => <tr key={a.id}><td><b>{a.label}</b><div className="mono hint">{a.address}</div></td><td>{a.network}</td><td>{a.verified_at ? <Badge v="VERIFIED" tone="b-good" /> : <Action className="sm" label="Verify (step-up)" run={async () => { await api(`/api/wallet/address/${a.id}/verify`, { body: { password: pw } }); reload(); }} />}{a.cooldown_until > Date.now() && <div className="hint">cooling-off until {fmt.time(a.cooldown_until)}</div>}</td><td><Action className="sm ghost" label="Remove" confirm="Remove this address?" run={async () => { await api(`/api/wallet/address/${a.id}`, { method: 'DELETE' }); reload(); }} /></td></tr>)}</tbody></table>
        {!data?.addresses.length && <Empty>No saved addresses.</Empty>}
      </div></Card>
      <Card title="Withdrawal (guided preview, Part 24.2)"><div className="col">
        <div className="row"><select value={wd.network} onChange={(e) => setWd({ ...wd, network: e.target.value })} aria-label="Network">{data?.networks.map((n: any) => <option key={n.id} value={n.id}>{n.name}</option>)}</select>
          <select value={wd.asset} onChange={(e) => setWd({ ...wd, asset: e.target.value })} aria-label="Asset">{['BTC', 'ETH', 'USDT', 'USDC', 'SOL', 'BNB', 'POL', 'TRX', 'ARB', 'OP'].map((x) => <option key={x}>{x}</option>)}</select>
          <input type="number" placeholder="Amount" value={wd.amount} onChange={(e) => setWd({ ...wd, amount: e.target.value })} style={{ width: 110 }} /></div>
        {net && !net.assets.includes(wd.asset) && <div className="err">⚠ {wd.asset} is not supported on {net.name}. Never infer a network from a ticker.</div>}
        <select value={wd.addressId} onChange={(e) => setWd({ ...wd, addressId: e.target.value })} aria-label="Destination"><option value="">Select verified destination…</option>{(data?.addresses ?? []).map((a: any) => <option key={a.id} value={a.id}>{a.label} · {a.network} · {a.address.slice(0, 10)}…</option>)}</select>
        <div className="row"><StepUp value={pw} onChange={setPw} /><Action className="primary" label="Preview" run={async () => { setPreview(await api('/api/wallet/withdraw/preview', { body: { ...wd, amount: Number(wd.amount), password: pw } })); reload(); }} /></div>
        {preview && <div className="card"><div className="bd col"><div className="row"><Badge v={preview.status} /></div><div className="kv"><span>Network</span><span>{preview.preview.network}</span><span>Asset / amount</span><span>{preview.preview.amount} {preview.preview.asset}</span><span>Destination</span><span className="mono">{preview.preview.destination}</span><span>Fee / net</span><span>unavailable (no custody provider)</span></div><ul style={{ margin: 0, paddingLeft: 18 }}>{preview.reasons.map((r: string) => <li key={r} className="hint">{r}</li>)}</ul></div></div>}
        <div className="row">Emergency withdrawal freeze: <Badge v={data?.frozen ? 'FROZEN' : 'OFF'} tone={data?.frozen ? 'b-bad' : 'b-neutral'} /><Action className="sm" label={data?.frozen ? 'Lift (step-up)' : 'Freeze'} run={async () => { await api('/api/wallet/freeze', { body: { on: !data?.frozen, password: pw } }); reload(); }} /></div>
      </div></Card>
    </div>
    <div style={{ height: 14 }} />
    <div className="grid g2">
      <Card title="Network registry" flush><table><thead><tr><th>Network</th><th>Family</th><th>Assets</th><th>Status</th></tr></thead><tbody>{data?.networks.map((n: any) => <tr key={n.id}><td><b>{n.name}</b>{n.chainId && <span className="faint"> #{n.chainId}</span>}</td><td>{n.family}</td><td>{n.assets.join(', ')}</td><td><Badge v={n.status} tone="b-neutral" /></td></tr>)}</tbody></table></Card>
      <Card title="Withdrawal history" flush><table><tbody>{(data?.withdrawals ?? []).map((w: any) => <tr key={w.id}><td className="faint">{fmt.time(w.created_at)}</td><td>{w.amount} {w.asset} · {w.network}</td><td><Badge v={w.status} /></td></tr>)}</tbody></table>{!data?.withdrawals.length && <Empty>No withdrawal requests.</Empty>}</Card>
    </div>
  </Page>;
}

type ConnectionsUsage = {
  scope: 'PROCESS';
  since: number;
  providers: {
    id: string;
    dispatchedRequests: number;
    reportedInputTokens: number | null;
    reportedOutputTokens: number | null;
    tokenReportedResponses: number;
  }[];
  anthropicDailyBudget: {
    scope: 'SHARED_SQLITE_DATABASE';
    state: 'UNCONFIGURED' | 'AVAILABLE' | 'EXHAUSTED' | 'UNAVAILABLE';
    limit: number | null;
    used: number | null;
    resetsAt: number | null;
  };
};

const budgetLabels: Record<ConnectionsUsage['anthropicDailyBudget']['state'], string> = {
  UNCONFIGURED: 'No daily cap configured',
  AVAILABLE: 'Available',
  EXHAUSTED: 'Exhausted',
  UNAVAILABLE: 'Unavailable',
};

function UsageTime({ at }: { at: number | null }) {
  if (at === null) return 'Unknown';
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return 'Unknown';
  return <time dateTime={date.toISOString()}>{fmt.time(at)}</time>;
}

function ProviderUsage({ usage, awaitingResponse }: { usage?: ConnectionsUsage; awaitingResponse: boolean }) {
  const budget = usage?.anthropicDailyBudget;
  return <Card title="API usage">
    {usage?.scope === 'PROCESS' ? <div className="col">
      <p className="hint">Dispatches cover this server process since <UsageTime at={usage.since} />.
        Token counts come from model responses that report them. Provider account quotas and billing are unknown.</p>
      <h3>Anthropic daily request cap</h3>
      <p className="hint">This MIA budget is shared by processes using the same SQLite database.</p>
      {budget?.scope === 'SHARED_SQLITE_DATABASE' ? <dl className="kv" aria-label="Anthropic daily request cap" style={{ margin: 0 }}>
        <dt>Status</dt><dd style={{ margin: 0 }}><Badge v={budgetLabels[budget.state]} tone={budget.state === 'EXHAUSTED' ? 'b-warn' : undefined} /></dd>
        <dt>Daily cap</dt><dd className="mono" style={{ margin: 0 }}>{fmt.num(budget.limit, 0)}</dd>
        <dt>Requests reserved</dt><dd className="mono" style={{ margin: 0 }}>{fmt.num(budget.used, 0)}</dd>
        <dt>Reset time (local)</dt><dd style={{ margin: 0 }}><UsageTime at={budget.resetsAt} /></dd>
      </dl> : <p className="hint">Daily cap status is unavailable.</p>}
      {usage.providers.length ? <div className="tablewrap" role="region" aria-label="Provider usage for this server process" tabIndex={0}>
        <table aria-label="Provider requests and reported tokens">
          <thead><tr>
            <th scope="col">Provider ID</th>
            <th scope="col" className="num">Requests dispatched</th>
            <th scope="col" className="num">Reported input tokens</th>
            <th scope="col" className="num">Reported output tokens</th>
            <th scope="col" className="num">Responses reporting tokens</th>
          </tr></thead>
          <tbody>{usage.providers.map(provider => <tr key={provider.id}>
            <th scope="row" className="mono" style={{ position: 'static' }}>{provider.id}</th>
            <td className="num">{fmt.num(provider.dispatchedRequests, 0)}</td>
            <td className="num">{provider.reportedInputTokens === null ? 'Unknown' : fmt.num(provider.reportedInputTokens, 0)}</td>
            <td className="num">{provider.reportedOutputTokens === null ? 'Unknown' : fmt.num(provider.reportedOutputTokens, 0)}</td>
            <td className="num">{fmt.num(provider.tokenReportedResponses, 0)}</td>
          </tr>)}</tbody>
        </table>
      </div> : <Empty>No provider usage rows available.</Empty>}
    </div> : <Empty>{awaitingResponse ? 'Loading API usage…' : 'Current API usage is unavailable.'}</Empty>}
  </Card>;
}

export function Connections() {
  const { data, error } = useApi<{ providers: any[]; latency: any[]; usage?: ConnectionsUsage }>('/api/connections', {
    topics: ['health'], every: 15_000, nonOverlapping: true,
  });
  return <Page title="Connections Hub" sub="Every integration with its real status, license terms and latency. Nothing marked PENDING returns data — it is not simulated.">
    <ErrorLine e={error} />
    <Card flush><div className="tablewrap"><table><thead><tr><th>Provider</th><th>Class</th><th>Markets</th><th>Cadence</th><th>Status</th><th className="num">Latency</th><th className="num">OK / err</th><th>License / notes</th></tr></thead>
      <tbody>{(data?.providers ?? []).map((p: any) => <tr key={p.id}><td><b>{p.name}</b><div className="faint mono" style={{ fontSize: 11 }}>{p.id}</div></td><td>{p.sourceClass}</td><td>{p.markets.join(', ')}</td><td>{p.realtime.replace('_', ' ').toLowerCase()}</td><td><Badge v={p.status} />{p.lastOkAt && <div className="hint">last response {fmt.ago(p.lastOkAt)}</div>}{p.lastError && <div className="hint warn" title={p.lastError}>{p.lastError.slice(0, 40)}</div>}</td><td className="num">{p.lastLatencyMs ?? '—'}ms</td><td className="num">{p.okCount}/{p.errorCount}</td><td className="hint" style={{ maxWidth: 380 }}>{p.license}{p.note && <div>{p.note}</div>}</td></tr>)}</tbody></table></div></Card>
    <div style={{ height: 14 }} />
    <ProviderUsage usage={error === null ? data?.usage : undefined} awaitingResponse={!data && error === null} />
    <div style={{ height: 14 }} />
    <Card title="Hot-path latency (Part 29.5 / 33.18)" flush><table><thead><tr><th>Stage</th><th className="num">Samples</th><th className="num">p50 ms</th><th className="num">p95 ms</th><th className="num">p99 ms</th><th className="num">max</th></tr></thead><tbody>{(data?.latency ?? []).map((l: any) => <tr key={l.stage}><td className="mono">{l.stage}</td><td className="num">{l.samples}</td><td className="num">{l.p50}</td><td className="num">{l.p95}</td><td className="num">{l.p99}</td><td className="num">{l.max}</td></tr>)}</tbody></table>{!data?.latency.length && <Empty>No samples yet.</Empty>}</Card>
    <div style={{ height: 14 }} />
    <div className="grid g3">
      <Card title="X (Twitter)"><Badge v="PENDING_CREDENTIALS" /><p className="muted">OAuth 2.0 PKCE linking requires an X developer app (paid read tier). Social posts would be untrusted data feeding the news/social worker only.</p></Card>
      <Card title="Telegram"><p className="muted">Notifications: set <code>TELEGRAM_BOT_TOKEN</code> and <code>TELEGRAM_CHAT_ID</code> server-side (never in the browser). Launch-source monitoring requires approved channel configuration.</p></Card>
      <Card title="Exchange / broker (read-only)"><p className="muted">Read-only API keys for balance sync and a licensed equities/commodities feed are not configured. Live trading keys are deliberately unsupported until release gates pass.</p></Card>
    </div>
  </Page>;
}

export function Notifications() {
  const { data, error, reload } = useApi('/api/notifications', { topics: ['notification'] }); const [sev, setSev] = useState('');
  const items = (data ?? []).filter((n: any) => !sev || n.severity === sev);
  return <Page title="Notifications" sub="In-app history with delivery state per channel." right={<><select value={sev} onChange={(e) => setSev(e.target.value)} aria-label="Severity"><option value="">All</option><option>CRITICAL</option><option>WARNING</option><option>INFO</option></select><Action label="Mark all read" run={async () => { await api('/api/notifications/read', { body: {} }); reload(); }} /></>}>
    <ErrorLine e={error} />
    <Card flush><div className="tablewrap" style={{ maxHeight: 700 }}><table><tbody>{items.map((n: any) => { const d = JSON.parse(n.delivery); return <tr key={n.id} style={{ opacity: n.read ? 0.65 : 1 }}><td className="faint" style={{ whiteSpace: 'nowrap' }}>{fmt.time(n.ts)}</td><td><Badge v={n.severity} /></td><td><b>{n.title}</b><div className="muted">{n.body}</div></td><td className="hint">{n.source}</td><td className="hint">app: {d.inApp}<br />telegram: {d.telegram}</td><td>{!n.read && <button className="sm ghost" onClick={async () => { await api('/api/notifications/read', { body: { id: n.id } }); reload(); }}>read</button>}</td></tr>; })}</tbody></table>{!items.length && <Empty>No notifications.</Empty>}</div></Card>
  </Page>;
}

/** Gate evidence can list thousands of test names; show a short summary and keep the full text one click away. */
function GateEvidence({ text }: { text: string }) {
  const limit = 280;
  if (text.length <= limit) return <div className="hint">{text}</div>;
  return <details className="hint mia-gate-evidence">
    <summary>{text.slice(0, limit).trimEnd()}… <span className="muted">Show all ({fmt.num(text.length, 0)} characters)</span></summary>
    <div className="mia-gate-evidence-full">{text}</div>
  </details>;
}

export function QA() {
  const { data, error } = useApi('/api/qa'); const audit = useApi('/api/audit'); const [tab, setTab] = useState('Release gates');
  return <Page title="Release Gates" sub="Part 12.7 — no real funds until every gate passes with evidence and the owner explicitly authorizes. A profitable paper result alone is never sufficient.">
    <ErrorLine e={error} />
    <div className={`banner ${data?.liveAllowed ? 'info' : 'stale'}`}>{data?.summary}</div>
    <Tabs tabs={['Release gates', 'Audit log']} value={tab} onChange={setTab} />
    {tab === 'Release gates' && <Card flush><table><tbody>{(data?.gates ?? []).map((g: any) => <tr key={g.id}><td className="mono faint">{g.id}</td><td><b>{g.name}</b><GateEvidence text={String(g.evidence ?? '')} /></td><td><Badge v={g.status} /></td></tr>)}</tbody></table></Card>}
    {tab === 'Audit log' && <Card flush title={<span>Hash-chained audit log <Badge v={data?.audit.ok ? 'PASS' : 'FAIL'} /> <span className="hint">{data?.audit.entries} entries</span></span>}><div className="tablewrap" style={{ maxHeight: 650 }}><table><tbody>{(audit.data ?? []).map((a: any) => <tr key={a.id}><td className="faint">{fmt.time(a.ts)}</td><td>{a.actor}</td><td className="mono">{a.action}</td><td className="hint" style={{ maxWidth: 520, wordBreak: 'break-all' }}>{a.detail?.slice(0, 240)}</td></tr>)}</tbody></table></div></Card>}
  </Page>;
}

type SettingsSection = { title: string; detail: string; to: string; icon: IconName };
const appearanceSection: SettingsSection = { title: 'General', detail: 'Theme and display', to: '#appearance', icon: 'sun' };
const settingsSections: SettingsSection[] = [
  { ...appearanceSection, detail: 'Theme, timezone, and display' },
  { title: 'Trading', detail: 'Paper capital and execution permissions', to: '/autopilot', icon: 'compass' },
  { title: 'Risk', detail: 'Limits, incidents, and protection', to: '/risk', icon: 'shield' },
  { title: 'Intelligence', detail: 'Assistant model and tools', to: '#assistant-settings', icon: 'spark' },
  { title: 'Strategies', detail: 'Backtests and approved strategies', to: '/lab', icon: 'layers' },
  { title: 'Connections', detail: 'Market feeds and provider health', to: '/connections', icon: 'network' },
  { title: 'Memory and evidence', detail: 'Recorded decisions and outcomes', to: '/ditas', icon: 'chart' },
  { title: 'System', detail: 'Diagnostics and release gates', to: '/qa', icon: 'settings' },
];
const identitySettingsSections: SettingsSection[] = [
  appearanceSection,
  { title: 'Wallet', detail: 'Linked Privy wallets', to: '/wallet', icon: 'pie' },
  { title: 'Security Center', detail: 'Owner session and permissions', to: '/security', icon: 'shield' },
  { title: 'Guardian', detail: 'Identity gateway and release evidence', to: '#settings-guardian', icon: 'network' },
];

const settingsIndex = [
  { id: 'settings-workspace', label: 'Workspace' }, { id: 'appearance', label: 'Appearance' },
  { id: 'settings-security', label: 'Security' }, { id: 'settings-notifications', label: 'Notifications' },
  { id: 'settings-timezone', label: 'Timezone' }, { id: 'assistant-settings', label: 'Trader Joe' },
  { id: 'settings-guardian', label: 'Guardian' },
] as const;
const identitySettingsIndex = settingsIndex.filter(section =>
  ['settings-workspace', 'appearance', 'settings-security', 'settings-guardian'].includes(section.id));

type IdentityHealth = {
  status: 'ok';
  checkedAt: string;
  checks: { database: 'ok'; ownerDid: true };
  walletSigning: 'LOCKED';
  liveExecution: 'LOCKED';
};

function isIdentityHealth(value: unknown): value is IdentityHealth {
  if (!value || typeof value !== 'object') return false;
  const report = value as Partial<IdentityHealth>;
  return report.status === 'ok' && report.checks?.database === 'ok' && report.checks.ownerDid === true &&
    report.walletSigning === 'LOCKED' && report.liveExecution === 'LOCKED' &&
    typeof report.checkedAt === 'string' && Number.isFinite(Date.parse(report.checkedAt));
}

type SecuritySummary = { pass: number; warn: number; fail: number };

function GuardianEvidence({ identityOnly }: { identityOnly: boolean }) {
  const identityHealth = useApi<unknown>(identityOnly ? '/api/auth/health' : null, { nonOverlapping: true });
  const security = useApi<{ summary: SecuritySummary }>(identityOnly ? null : '/api/security', { nonOverlapping: true });
  const release = useApi<{ gates: { id: string; status: string }[] }>(identityOnly ? null : '/api/qa', { nonOverlapping: true });
  const health = !identityHealth.error && isIdentityHealth(identityHealth.data) ? identityHealth.data : null;
  const summary = !security.error ? security.data?.summary : null;
  const securityCounts = summary && [summary.pass, summary.warn, summary.fail].every(count => Number.isSafeInteger(count) && count >= 0) ? summary : null;
  const gates = !release.error && Array.isArray(release.data?.gates) && release.data.gates.every(gate => typeof gate?.status === 'string')
    ? release.data.gates : [];
  const passing = gates.filter(gate => gate.status === 'PASS').length;
  const loading = identityOnly ? identityHealth.loading : security.loading || release.loading;
  const refresh = () => identityOnly ? identityHealth.reload() : Promise.all([security.reload(), release.reload()]);

  return <Card id="settings-guardian" title="Guardian · Release evidence">
    {identityOnly ? <>
      <h3>Identity gateway</h3>
      {health ? <>
        <div className="kv">
          <span>Session store</span><strong>Reachable</strong>
          <span>Owner binding configuration</span><strong>Configured</strong>
          <span>Wallet signing</span><strong>Locked</strong>
          <span>LIVE execution</span><strong>Locked</strong>
        </div>
        <p className="hint">Checked <time dateTime={health.checkedAt}>{fmt.time(health.checkedAt)}</time></p>
      </> : <p className="muted" role="status">{identityHealth.loading ? 'Checking identity gateway…' : 'Identity gateway telemetry unavailable.'}</p>}
    </> : <>
      <h3>Runtime security checks</h3>
      {securityCounts ? <div className="row" aria-label="Security check counts">
        <Badge v={`${securityCounts.pass} passing`} tone="b-good" />
        <Badge v={`${securityCounts.warn} warnings`} tone={securityCounts.warn ? 'b-warn' : 'b-neutral'} />
        <Badge v={`${securityCounts.fail} failing`} tone={securityCounts.fail ? 'b-bad' : 'b-neutral'} />
      </div> : <p className="muted" role="status">{security.loading ? 'Checking runtime security…' : 'Runtime security telemetry unavailable.'}</p>}
    </>}
    {gates.length ? <div className="mia-guardian-progress">
      <div className="row between"><strong>{passing} of {gates.length} gates passed</strong><Badge v={passing === gates.length ? 'Evidence recorded' : 'Unresolved gates'} tone="b-neutral" /></div>
      <progress value={passing} max={gates.length} aria-label="Release gates passed" />
    </div> : <p className="muted">{release.loading ? 'Waiting for release evidence.' : 'Release evidence unavailable.'}</p>}
    <p className="hint">Evidence only. This progress does not authorize live execution or change security settings.</p>
    <div className="row">
      <Link to="/security">Security Center</Link>
      {!identityOnly && <Link to="/qa">Review release gates and audit log</Link>}
      <button type="button" className="sm" disabled={loading} onClick={() => void refresh()}>Refresh evidence</button>
    </div>
  </Card>;
}

export function Settings({ identityOnly = false }: { identityOnly?: boolean }) {
  const { data, error, reload } = useApi(identityOnly ? null : '/api/settings');
  const [pw, setPw] = useState({ current: '', next: '' }); const [tz, setTz] = useState<number | null>(null); const [prefs, setPrefs] = useState<any>(null);
  const [search, setSearch] = useState('');
  const [theme, toggleTheme] = useMiaTheme();
  const { preferences, update, deviceReducedMotion, persisted } = useWorkspacePreferences();
  const p = prefs ?? data?.notifyPrefs;
  const filtered = (identityOnly ? identitySettingsSections : settingsSections)
    .filter(({ title, detail }) => (title + ' ' + detail).toLowerCase().includes(search.trim().toLowerCase()));
  const settingsLink = ({ title, detail, icon }: SettingsSection) => <>
    <span className="mia-settings-icon"><Icon name={icon} size={20} /></span><span><strong>{title}</strong><small>{detail}</small></span><Icon name="chevron" size={16} />
  </>;
  return <Page title="Settings" sub="Manage workspace preferences, connections, and operating permissions.">
    <ErrorLine e={error} />
    <SectionIndex sections={identityOnly ? identitySettingsIndex : settingsIndex} label="Settings sections" />
    <Card id="settings-workspace" className="mia-dashboard-section" title="Workspace settings">
      <label className="mia-settings-search">Find settings<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search by name or capability" /></label>
      <div className="mia-settings-grid">
        {filtered.map((section) => section.to.startsWith('#')
          ? <a key={section.to} href={section.to}>{settingsLink(section)}</a>
          : <Link key={section.to} to={section.to}>{settingsLink(section)}</Link>)}
      </div>
      {!filtered.length && <p className="muted" role="status">No matching settings.</p>}
    </Card>
    <div className="grid g2">
      <div id="appearance" tabIndex={-1}><Card title="Appearance">
        <div className="row between">
          <span className="muted">Color theme</span>
          <div className="mia-segment" role="group" aria-label="Color theme">
            <button type="button" aria-pressed={theme === 'dark'} onClick={() => { if (theme !== 'dark') toggleTheme(); }}><Icon name="moon" size={15} /> Dark</button>
            <button type="button" aria-pressed={theme === 'light'} onClick={() => { if (theme !== 'light') toggleTheme(); }}><Icon name="sun" size={15} /> Light</button>
          </div>
        </div>
        <div className="mia-preference-row">
          <div><strong id="motion-label">Reduce dashboard motion</strong><p className="hint" id="motion-detail">{deviceReducedMotion ? 'Your device requests reduced motion; that preference is always honored.' : 'Reduce decorative animations and render still frames in the 3D studio.'}</p></div>
          <button type="button" role="switch" className="mia-display-switch" aria-labelledby="motion-label" aria-describedby="motion-detail" aria-checked={preferences.reduceMotion} onClick={() => update('reduceMotion', !preferences.reduceMotion)}><span aria-hidden="true" /></button>
        </div>
        <p className="hint">{persisted ? 'Display preferences are saved on this browser only.' : 'Display preferences are active but browser storage is unavailable.'}</p>
      </Card></div>
      <Card id="settings-security" title="Security"><div className="col">
        {identityOnly ? <Link to="/security">Owner session and sign-in methods</Link> : authInfo.mode === 'passphrase' ? <>
          <input type="password" placeholder="Current passphrase" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} autoComplete="current-password" />
          <input type="password" placeholder="New passphrase (≥10 chars)" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} autoComplete="new-password" />
          <Action className="primary" label="Change passphrase (signs out all sessions)" run={async () => { await api('/api/settings/password', { body: pw }); window.location.reload(); }} />
        </> : <TwoFactorSetup />}
        <div className="hint">MIA never requests seed phrases or private keys. Secrets and recovery credentials stay on the server. Wallet login does not authorize LIVE trading.</div></div></Card>
      {!identityOnly && <>
      <Card id="settings-notifications" title="Notifications"><div className="col">{p && <>
        <label className="row">Telegram minimum severity <select value={p.telegramMinSeverity} onChange={(e) => setPrefs({ ...p, telegramMinSeverity: e.target.value })}><option>INFO</option><option>WARNING</option><option>CRITICAL</option></select></label>
        <label className="row">Quiet hours (UTC, critical always delivered) <input type="number" min={0} max={23} style={{ width: 60 }} value={p.quietHoursUtc?.[0] ?? ''} onChange={(e) => setPrefs({ ...p, quietHoursUtc: e.target.value === '' ? null : [Number(e.target.value), p.quietHoursUtc?.[1] ?? 7] })} />–<input type="number" min={0} max={23} style={{ width: 60 }} value={p.quietHoursUtc?.[1] ?? ''} onChange={(e) => setPrefs({ ...p, quietHoursUtc: [p.quietHoursUtc?.[0] ?? 22, Number(e.target.value)] })} /></label>
        <div className="row"><Action className="primary" label="Save" run={async () => { await api('/api/settings/notify', { body: p }); reload(); }} /><Action label="Send test notification" run={() => api('/api/notifications/test', { body: {} })} /></div>
        <div className="hint">Telegram: {data?.telegram.configured ? 'configured' : 'not configured (set TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID on the server)'}</div></>}</div></Card>
      <Card id="settings-timezone" title="Profit calendar timezone"><div className="row"><select value={tz ?? data?.calendarTzOffsetMin ?? 0} onChange={(e) => setTz(Number(e.target.value))} aria-label="Timezone offset">{Array.from({ length: 27 }, (_, i) => (i - 12) * 60).map((m) => <option key={m} value={m}>UTC{m >= 0 ? '+' : ''}{m / 60}</option>)}</select><Action label="Save" run={async () => { await api('/api/calendar/tz', { body: { offsetMin: tz ?? 0 } }); reload(); }} /></div><div className="hint">Defines the day boundary for daily PnL attribution.</div></Card>
      <div id="assistant-settings" tabIndex={-1}><Card title="Trader Joe"><div className="kv"><span>Mode</span><span>{data ? data.joe.llm ? `Claude API (${data.joe.model})` : 'Command mode' : 'Awaiting settings'}</span><span>Tools</span><span className="hint">{data?.joe.tools.join(', ')}</span><span>Authority</span><span className="hint">Read stored evidence and explain BrainOS decisions</span></div></Card></div>
      </>}
      <GuardianEvidence identityOnly={identityOnly} />
    </div>
  </Page>;
}

/** Verified owner 2FA enrollment; initial enrollment needs the server-console setup code. */
function TwoFactorSetup() {
  const status = useApi<{ enrolled: boolean; pending: boolean }>('/api/security/2fa');
  const [consoleCode, setConsoleCode] = useState('');
  const [otp, setOtp] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const [uri, setUri] = useState<string | null>(null);
  const [note, setNote] = useState('');
  return <div className="col">
    <b>Authenticator step-up</b>
    <div className="hint">{status.data?.enrolled ? 'Enabled: high-risk actions require a fresh six-digit authenticator code.' : 'Not enrolled: high-risk actions remain blocked until setup.'}</div>
    <input placeholder={status.data?.enrolled ? 'Existing authenticator code' : 'One-time server-console code'}
      value={status.data?.enrolled ? otp : consoleCode}
      onChange={e => status.data?.enrolled ? setOtp(e.target.value) : setConsoleCode(e.target.value)} />
    <Action label={status.data?.enrolled ? 'Replace authenticator (requires current code)' : 'Begin authenticator setup'}
      run={async () => {
        const response = await api<{ secret?: string; otpauth?: string; needsProof?: string }>('/api/security/2fa/begin',
          { body: status.data?.enrolled ? { otp } : { consoleCode: consoleCode || undefined } });
        if (response.needsProof) { setNote('Obtain the setup code from the MIA server console, then retry.'); return; }
        setSecret(response.secret ?? null); setUri(response.otpauth ?? null);
        setNote('Add the secret to an authenticator app; then confirm using a fresh six-digit code.');
      }} />
    {secret && <div className="hint">Authenticator setup secret (do not share): <code>{secret}</code></div>}
    {uri && <div className="hint">Setup URI: <code style={{overflowWrap:'anywhere'}}>{uri}</code></div>}
    {secret && <>
      <input inputMode="numeric" autoComplete="one-time-code" placeholder="Six-digit authenticator code" value={otp} onChange={e=>setOtp(e.target.value)} />
      <Action className="primary" label="Confirm authenticator" run={async () => {
        await api('/api/security/2fa/confirm', { body: { otp } });
        setSecret(null); setUri(null); setOtp(''); setConsoleCode('');
        setNote('Authenticator enrolled.'); status.reload();
      }} />
    </>}
    {note && <div className="hint" role="status">{note}</div>}
  </div>;
}
