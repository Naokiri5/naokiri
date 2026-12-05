import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { PrivyShell, WalletLogin, type PrivyPublicConfig } from './privy/WalletLogin';
import { WalletAccess } from './privy/WalletAccess';
import { SecurityCenter } from './privy/SecurityCenter';
import { requirePrivyLogout } from './privy/browserSession';
import { Link, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError, authInfo, connectStream, disconnectStream, useApi, fmt } from './api';
import { ErrorLine } from './ui';
import { JoeDrawer } from './pages/Joe';
import * as P from './pages';
import { CommandPalette } from './palette';
import { StaleBanner, StatusRibbon } from './StatusRibbon';
import type { ShellDto } from './status';
import { ALL_PAGES } from './nav';
import { GroupTabs, PrimaryNav } from './Navigation';
import { Icon, MiaWordmark } from './brand';
import { AccessScreen } from './AccessScreen';
import { useMiaTheme } from './theme';
import { useWorkspacePreferences } from './workspacePreferences';
import './cockpit.css';

type AuthReply = {
  mode: 'privy' | 'passphrase'; setup: boolean; authenticated: boolean; privy: PrivyPublicConfig;
  stepUp?: string; scope?: 'wallet-only'; walletOwnerId?: string; sessionTtlMs?: number; activeSessions?: number;
  mfaEnrolled?: boolean; mfaVerified?: boolean;
};
type AuthState = AuthReply & { sessionDeadline?: number };
export default function ProtectedApp() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const lastUnauthorizedRequest = useRef(0);
  const load = useCallback(async () => {
    const id = ++requestId.current;
    const started = performance.now();
    try {
      const raw = await api<Partial<AuthReply>>('/api/auth/state');
      if (id !== requestId.current || id <= lastUnauthorizedRequest.current) return;
      if ((raw.mode !== 'privy' && raw.mode !== 'passphrase') ||
          typeof raw.authenticated !== 'boolean' || typeof raw.setup !== 'boolean')
        throw new Error('MIA server authentication configuration is incomplete');
      if (raw.mode === 'privy' && (!raw.privy || typeof raw.privy.enabled !== 'boolean'))
        throw new Error('Privy configuration is unavailable on this MIA server');
      const methods = raw.privy?.loginMethods;
      if (methods !== undefined && (!Array.isArray(methods) || methods.some(method => !['wallet', 'email', 'google'].includes(method))))
        throw new Error('MIA received an invalid Privy sign-in configuration');
      const sessionDeadline = raw.authenticated && typeof raw.sessionTtlMs === 'number' &&
        Number.isSafeInteger(raw.sessionTtlMs) ? started + raw.sessionTtlMs : undefined;
      authInfo.mode = raw.mode;
      setAuth({ ...raw as AuthReply, sessionDeadline,
        authenticated: raw.authenticated && (sessionDeadline === undefined || performance.now() < sessionDeadline),
      });
      setError(null);
    } catch (e) {
      if (id !== requestId.current) return;
      // A 503 carries a human-readable reason (the Vercel runtime gate explains that the backend is not certified on
      // this deployment). Show it; fall back to a generic outage text only when the server gave no reason.
      setError(e instanceof ApiError && e.status === 503
        ? (e.message && e.message !== 'HTTP 503' ? e.message : 'The MIA sign-in service is temporarily unavailable.')
        : e instanceof Error ? e.message : 'Authentication service unavailable');
      setAuth(null);
    }
  }, []);
  useEffect(() => {
    void load();
    const unauthorized = () => {
      lastUnauthorizedRequest.current = requestId.current;
      setAuth(a => a ? { ...a, authenticated: false } : a);
    };
    window.addEventListener('mia:unauthorized', unauthorized);
    return () => { requestId.current += 1; window.removeEventListener('mia:unauthorized', unauthorized); };
  }, [load]);
  useEffect(() => {
    if (!auth?.authenticated || auth.sessionDeadline === undefined) return;
    const deadline = auth.sessionDeadline;
    const expire = () => setAuth(current => current === auth ? { ...auth, authenticated: false } : current);
    const timer = window.setTimeout(expire, Math.max(0, Math.min(deadline - performance.now(), 2_147_483_647)));
    const check = () => { if (performance.now() >= deadline) expire(); else void load(); };
    window.addEventListener('focus', check);
    return () => { window.clearTimeout(timer); window.removeEventListener('focus', check); };
  }, [auth, load]);
  useEffect(() => { if (auth?.authenticated && auth.scope !== 'wallet-only') connectStream(); else disconnectStream(); }, [auth?.authenticated, auth?.scope]);
  if (error) return <WalletAccess title="Unable to connect to MIA" role="alert">
    <p>{error}</p>
    <button className="primary mia-wallet-button" onClick={() => { setError(null); void load(); }}>Try again</button>
    <a href="/">Back to the MIA home page</a>
  </WalletAccess>;
  if (!auth) return <WalletAccess title="Connecting to MIA…" role="status" />;
  if (auth.mode === 'privy') {
    if (!auth.privy?.enabled || !auth.privy.appId) return <WalletAccess title="Privy setup required" role="alert">
      <p>MIA wallet sign-in is not configured. The server administrator must set MIA_PRIVY_APP_ID and MIA_PRIVY_OWNER_ID.</p>
    </WalletAccess>;
    return <PrivyShell appId={auth.privy.appId} loginMethods={auth.privy.loginMethods}><PrivyOwnerApp auth={auth} load={load} /></PrivyShell>;
  }
  // Historical passphrase forms exist only in explicit OFFLINE recovery and test mode.
  if (!auth.authenticated) return <Login setup={auth.setup} onDone={() => void load()} />;
  return <Shell onLogout={() => void load()} />;
}
function PrivyOwnerApp({ auth, load }: { auth: AuthState; load: () => Promise<void> }) {
  const walletOnly = auth.scope === 'wallet-only';
  if (!auth.authenticated) return <WalletLogin appId={auth.privy.appId!} walletOnly={walletOnly}
    multipleMethods={(auth.privy.loginMethods?.length ?? 0) > 1} sessionEnded={auth.sessionDeadline !== undefined}
    onDone={() => void load()} />;
  const endPrivySession = async () => {
    requirePrivyLogout(auth.privy.appId!);
    // The server session is already revoked. WalletLogin finishes SDK logout when Privy is ready.
    await load();
  };
  return walletOnly ? <WalletOwnerSession onLogout={endPrivySession} ownerId={auth.walletOwnerId}
    activeSessions={Number.isSafeInteger(auth.activeSessions) ? auth.activeSessions : undefined} onSessionsChanged={() => void load()}
    mfaEnrolled={auth.mfaEnrolled === true} mfaVerified={auth.mfaVerified === true}
    sessionRemainingMs={auth.sessionDeadline === undefined ? undefined : Math.max(0, auth.sessionDeadline - performance.now())} /> : <Shell onLogout={endPrivySession} walletOwnerId={auth.walletOwnerId} />;
}

function WalletOwnerSession({ onLogout, ownerId, sessionRemainingMs, activeSessions, onSessionsChanged, mfaEnrolled, mfaVerified }: {
  onLogout: () => Promise<void>; ownerId?: string; sessionRemainingMs?: number;
  activeSessions?: number; onSessionsChanged?: () => void; mfaEnrolled: boolean; mfaVerified: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signOut = async () => {
    setBusy(true); setError(null);
    try { await api('/api/auth/logout', { body: {} }); await onLogout(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Sign-out failed'); }
    finally { setBusy(false); }
  };
  return <WalletAccess title="Signed in to MIA">
    <p>Your MIA owner session is active. The dashboard and trading services are locked.</p>
    {ownerId ? <SecurityCenter auth={{ kind: 'authenticated', ownerId, mfaVerified }} mfaEnrolled={mfaEnrolled} sessionRemainingMs={sessionRemainingMs}
      activeSessions={activeSessions} onSessionsChanged={onSessionsChanged} />
      : <p className="hint">Linked accounts appear on the canonical MIA domain.</p>}
    <button className="primary mia-wallet-button" onClick={signOut} disabled={busy}>{busy ? 'Signing out…' : 'Sign out'}</button>
    {error && <div className="banner stale" role="alert">{error}</div>}
  </WalletAccess>;
}

function Login({ setup, onDone }: { setup: boolean; onDone: () => void }) {
  const [p, setP] = useState(''); const [p2, setP2] = useState(''); const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setErr(null);
    if (!setup && p !== p2) { setErr('Passphrases do not match.'); return; }
    setBusy(true);
    try {
      await api(setup ? '/api/auth/login' : '/api/auth/setup', { body: { password: p } });
      onDone();
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'Sign-in failed');
    } finally {
      setBusy(false);
    }
  };
  return <AccessScreen><form onSubmit={submit} className="mia-wallet-card">
    <div className="mia-wallet-eyebrow">Paper workspace</div>
    <h1>{setup ? 'Sign in' : 'Owner setup'}</h1>
    <p>{setup ? 'Enter your owner passphrase to open the workspace.' : 'Create an owner passphrase of at least 10 characters.'}</p>
    <div className="col mia-access-fields">
      <label className="col">Passphrase<input type="password" autoFocus value={p} onChange={(e) => setP(e.target.value)} autoComplete={setup ? 'current-password' : 'new-password'} /></label>
      {!setup && <label className="col">Confirm passphrase<input type="password" value={p2} onChange={(e) => setP2(e.target.value)} autoComplete="new-password" /></label>}
      <ErrorLine e={err} />
      <button className="primary mia-wallet-button" type="submit" disabled={busy}>{busy ? 'Connecting…' : setup ? 'Sign in' : 'Create owner'}</button>
    </div>
  </form></AccessScreen>;
}

function Shell({ onLogout, walletOwnerId }: { onLogout: () => void | Promise<void>; walletOwnerId?: string }) {
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const shell = useApi<ShellDto>('/api/shell', { topics: ['mode', 'bot', 'notification', 'position', 'health'], every: 15_000 });
  const [palette, setPalette] = useState(false);
  useLayoutEffect(() => { const h = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); } }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, []);
  const [joe, setJoe] = useState(false);
  const [theme, toggleTheme] = useMiaTheme();
  const { preferences, update } = useWorkspacePreferences();
  const collapsed = preferences.sidebarCollapsed;
  const loc = useLocation();
  const s = shell.data; const nav = useNavigate();
  // /app is the protected entry, while original deep links stay valid for backwards compatibility.
  const routeLocation = loc.pathname === '/app' || loc.pathname.startsWith('/app/')
    ? { ...loc, pathname: loc.pathname.slice(4) || '/' }
    : loc;
  const cockpit = routeLocation.pathname === '/' || routeLocation.pathname === '/autopilot';
  const joePage = ['/joe', '/trader-joe'].includes(routeLocation.pathname);
  return <div className={'shell mia-operator-shell' + (collapsed ? ' collapsed' : '')}>
    <a className="mia-skip-link" href="#mia-main-content">Skip to main content</a>
    <header className="top">
      <Link className="brand" to="/app" aria-label="MIA Autopilot"><MiaWordmark /></Link>
      <div className="mia-top-status"><StatusRibbon shell={shell} /></div>
      <div className="mia-top-actions">
        <Search />
        <button className="ghost mia-top-icon" onClick={() => setPalette(true)} aria-label="Open command palette" title="Open command palette (Ctrl/⌘K)"><Icon name="compass" size={18} /></button>
        {!joePage && <button className="ghost mia-top-icon" onClick={() => setJoe(true)} aria-label="Ask Trader Joe" title="Ask Trader Joe"><Icon name="message" size={18} /></button>}
        <button className="ghost mia-top-icon" onClick={() => nav('/notifications')} aria-label="Notifications" title="Notifications"><Icon name="bell" size={17} />{s?.unread ? <span>{s.unread}</span> : null}</button>
        <button className="ghost mia-top-icon" onClick={toggleTheme} aria-label="Toggle theme" title="Toggle theme"><Icon name={theme === 'dark' ? 'sun' : 'moon'} size={18} /></button>
        <button className="ghost mia-sign-out" onClick={async () => { setSignOutError(null); try { await api('/api/auth/logout', { body: {} }); await onLogout(); } catch (e) { setSignOutError(e instanceof Error ? e.message : 'Sign out failed'); } }}>Sign out</button>
      </div>
    </header>
    <PrimaryNav collapsed={collapsed} onToggleCollapse={() => update('sidebarCollapsed', !collapsed)} />
    <main id="mia-main-content" tabIndex={-1}>
      <div className="mia-notices" aria-label="Workspace notices">
        <StaleBanner shell={shell} />
        {signOutError && <div className="banner stale" role="alert">Unable to sign out completely. {signOutError}</div>}
        {s?.control.emergency && <div className="banner stale" role="alert"><strong>Emergency stop active.</strong> New orders are blocked. <Link to="/risk">Review position protection</Link></div>}
        {s && s.dataHealth.stale && <div className="banner stale"><strong>Market data is stale or disconnected.</strong> New entries are blocked. {s.dataHealth.tickersAt ? <>Last update {fmt.ago(s.dataHealth.tickersAt)}.</> : null}</div>}
        {s && !s.policyAccepted && routeLocation.pathname !== '/risk' && <div className="banner info"><strong>Risk policy required.</strong> <Link to="/risk">Review the policy</Link> before paper execution.</div>}
        {s && s.mode !== 'OBSERVE' && <div className="banner paper">PAPER TRADING — all balances, orders and P&L are simulated against live order books.</div>}
      </div>
      <ErrorLine e={shell.error} />
      {!cockpit && <GroupTabs />}
      <Routes location={routeLocation}>
        <Route path="/" element={<P.Bot shell={shell} />} />
        <Route path="/overview" element={<P.Overview />} />
        <Route path="/ditas" element={<P.Ditas />} />
        <Route path="/academy" element={<P.Academy />} />
        <Route path="/terminal" element={<P.Terminal />} /><Route path="/terminal/:symbol" element={<P.Terminal />} />
        <Route path="/scanner" element={<P.Scanner />} /><Route path="/intelligence" element={<P.Intelligence />} />
        <Route path="/autopilot" element={<P.Bot shell={shell} />} />
        <Route path="/trader-joe" element={<P.JoePage shell={shell} />} />
        <Route path="/smart-portfolio" element={<P.Portfolio walletOwnerId={walletOwnerId} />} />
        <Route path="/joe" element={<P.JoePage shell={shell} />} /><Route path="/bubbles" element={<P.Bubbles />} /><Route path="/whales" element={<P.Whales />} />
        <Route path="/holders" element={<P.Holders />} /><Route path="/news" element={<P.News />} /><Route path="/bot" element={<P.Bot shell={shell} legacy />} />
        <Route path="/risk" element={<P.Risk />} /><Route path="/portfolio" element={<P.Portfolio walletOwnerId={walletOwnerId} />} /><Route path="/journal" element={<P.Journal />} />
        <Route path="/calendar" element={<P.Calendar />} /><Route path="/lab" element={<P.Lab />} /><Route path="/wallet" element={<P.Wallet walletOwnerId={walletOwnerId} />} />
        <Route path="/connections" element={<P.Connections />} /><Route path="/notifications" element={<P.Notifications />} /><Route path="/qa" element={<P.QA />} />
        <Route path="/settings" element={<P.Settings />} />
        <Route path="/discover" element={<P.Discover />} /><Route path="/qhef" element={<P.Qhef />} /><Route path="/security" element={<P.SecurityCenter />} />
        <Route path="/copy" element={<P.CopyTrading />} /><Route path="/history" element={<P.History />} /><Route path="/decision/:id" element={<P.DecisionPage />} />
        <Route path="*" element={<div className="empty">Not found</div>} />
      </Routes>
    </main>
    {palette && <CommandPalette pages={ALL_PAGES} onClose={() => setPalette(false)} extra={[
      { id: 'act:pause', label: 'Pause new orders', hint: 'risk-reducing', group: 'Action', run: async () => { await api('/api/emergency/pause', { body: {} }); shell.reload(); } },
      { id: 'act:protect', label: 'Verify position protection', hint: 'Risk Center', group: 'Action', run: async () => { await api('/api/emergency/protect', { body: {} }); nav('/risk'); } },
      { id: 'act:news', label: 'Refresh news now', group: 'Action', run: async () => { await api('/api/news/refresh', { body: {} }); nav('/news'); } },
      { id: 'act:joe', label: 'Ask Trader Joe', group: 'Action', run: () => setJoe(true) },
      { id: 'act:theme', label: `Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`, group: 'Action', run: toggleTheme },
    ]} />}
    {joe && <JoeDrawer context={loc.pathname} onClose={() => setJoe(false)} />}
  </div>;
}

function Search() {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<{ id: string; base: string; symbol: string }[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const nav = useNavigate();
  useEffect(() => {
    if (q.trim().length < 2) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void api<typeof res>(`/api/markets/search?q=${encodeURIComponent(q.trim())}`).then((matches) => {
        if (current) setRes(matches);
      }).catch(() => {});
    }, 200);
    return () => { current = false; window.clearTimeout(timer); };
  }, [q]);
  const updateQuery = (query: string) => { setQ(query); setRes([]); };
  const go = (symbol: string) => { updateQuery(''); input.current?.focus(); nav(`/terminal/${encodeURIComponent(symbol)}`); };
  return <form className="search" role="search" aria-label="Binance spot assets" onSubmit={(e) => {
    e.preventDefault();
    if (res[0]) go(res[0].symbol);
  }} onKeyDown={(e) => {
    if (e.key === 'Escape') { updateQuery(''); input.current?.focus(); }
  }}>
    <input ref={input} id="gsearch" type="search" placeholder="Search assets" value={q}
      onChange={(e) => updateQuery(e.target.value)} aria-label="Search assets" autoComplete="off" maxLength={30} />
    {res.length > 0 && <ul className="results" aria-label="Matching assets">{res.map((r) =>
      <li key={r.id}><button type="button" onClick={() => go(r.symbol)}><b>{r.base}</b> <span className="muted">{r.symbol} · Binance spot</span></button></li>,
    )}</ul>}
  </form>;
}
