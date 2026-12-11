import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isPrivyLoginMethod, PrivyAccessBoundary, PrivyShell, WalletLogin, type PrivyPublicConfig } from './privy/WalletLogin';
import { WalletAccess } from './privy/WalletAccess';
import { OwnerWorkspace, type IdentityReadiness } from './privy/OwnerWorkspace';
import { cancelPrivySignIn, publishSessionChange, recordPrivyLogout, subscribeSessionChanges, withSessionMutation } from './privy/browserSession';
import { Link, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError, authInfo, connectStream, disconnectStream, useApi, fmt } from './api';
import { ErrorLine, LazyView } from './ui';
import * as P from './pages/lazy';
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
  stepUp?: string; scope?: 'wallet-only'; walletOwnerId?: string; sessionTtlMs?: number;
  readiness?: IdentityReadiness; activeSessions?: number;
  mfaEnabled?: boolean; mfaEnrolled?: boolean; mfaVerified?: boolean;
};
type AuthState = AuthReply & { sessionDeadline?: number; sessionEnded?: boolean };
const AUTH_STATE_TIMEOUT_MS = 14_000;

function withoutOwnerSession(auth: AuthState | null, sessionEnded: boolean): AuthState | null {
  return auth && { ...auth, authenticated: false, walletOwnerId: undefined, stepUp: undefined,
    sessionDeadline: undefined, sessionTtlMs: undefined, activeSessions: undefined,
    mfaEnabled: undefined, mfaEnrolled: undefined, mfaVerified: undefined, sessionEnded };
}

function waitForAuthRetry(delayMs: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, delayMs);
    if (signal.aborted) finish();
    else signal.addEventListener('abort', finish, { once: true });
  });
}

export default function ProtectedApp() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const lastUnauthorizedRequest = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const currentAppId = useRef<string | null>(null);
  const load = useCallback(async () => {
    const id = ++requestId.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), AUTH_STATE_TIMEOUT_MS);
    let started = performance.now();
    const read = () => api<Partial<AuthReply>>('/api/auth/state', { signal: controller.signal, cache: 'no-store' });
    try {
      let raw: Partial<AuthReply>;
      try { raw = await read(); }
      catch (error) {
        if (!(error instanceof ApiError) || error.status !== 429) throw error;
        const seconds = error.retryAfterSeconds ?? 2;
        if (seconds > 5) throw error;
        if (id !== requestId.current || id <= lastUnauthorizedRequest.current) return;
        setAuth(previous => withoutOwnerSession(previous, previous?.sessionEnded ?? false));
        setError(null);
        await waitForAuthRetry(Math.max(1, seconds) * 1_000, controller.signal);
        controller.signal.throwIfAborted();
        if (id !== requestId.current || id <= lastUnauthorizedRequest.current) return;
        started = performance.now();
        raw = await read();
      }
      if (id !== requestId.current || id <= lastUnauthorizedRequest.current) return;
      if ((raw.mode !== 'privy' && raw.mode !== 'passphrase') ||
          typeof raw.authenticated !== 'boolean' || typeof raw.setup !== 'boolean')
        throw new Error('MIA server authentication configuration is incomplete');
      if (raw.mode === 'privy' && (!raw.privy || typeof raw.privy.enabled !== 'boolean'))
        throw new Error('Privy configuration is unavailable on this MIA server');
      const methods = raw.privy?.loginMethods;
      if (methods !== undefined && (!Array.isArray(methods) || methods.some(method => !isPrivyLoginMethod(method))))
        throw new Error('MIA received an invalid Privy sign-in configuration');
      if (raw.scope !== undefined && (raw.scope !== 'wallet-only' || raw.mode !== 'privy'))
        throw new Error('MIA could not verify this deployment’s access scope.');
      const sessionDeadline = raw.authenticated && typeof raw.sessionTtlMs === 'number' &&
        Number.isSafeInteger(raw.sessionTtlMs) ? started + raw.sessionTtlMs : undefined;
      const authenticated = raw.authenticated && (sessionDeadline === undefined || performance.now() < sessionDeadline);
      authInfo.mode = raw.mode;
      currentAppId.current = raw.mode === 'privy' ? raw.privy?.appId ?? null : null;
      setAuth(previous => authenticated ? { ...raw as AuthReply, authenticated, sessionDeadline }
        : withoutOwnerSession(raw as AuthReply, raw.authenticated || previous?.authenticated || previous?.sessionEnded || false));
      setError(null);
    } catch (e) {
      if (id !== requestId.current) return;
      // A 503 carries a human-readable reason (the Vercel runtime gate explains that the backend is not certified on
      // this deployment). Show it; fall back to a generic outage text only when the server gave no reason.
      setError(controller.signal.aborted ? 'MIA did not respond in time. Try again.' : e instanceof ApiError && e.status === 503
        ? (e.message && e.message !== 'HTTP 503' ? e.message : 'The MIA sign-in service is temporarily unavailable.')
        : e instanceof Error ? e.message : 'Authentication service unavailable');
      setAuth(null);
    } finally {
      window.clearTimeout(timeout);
      if (activeRequest.current === controller) activeRequest.current = null;
    }
  }, []);
  const invalidate = useCallback((sessionEnded: boolean) => {
    lastUnauthorizedRequest.current = requestId.current;
    if (currentAppId.current) cancelPrivySignIn(currentAppId.current);
    setAuth(auth => withoutOwnerSession(auth, sessionEnded && (auth?.authenticated || auth?.sessionEnded || false)));
  }, []);
  const signedIn = useCallback(() => {
    publishSessionChange('sign-in');
    void load();
  }, [load]);
  const signedOut = useCallback(() => {
    return withSessionMutation(async () => {
      await api('/api/auth/logout', { body: {} });
      if (currentAppId.current) recordPrivyLogout(currentAppId.current);
      invalidate(false);
      publishSessionChange('sign-out');
      void load();
    });
  }, [invalidate, load]);
  useEffect(() => {
    void load();
    const unauthorized = () => invalidate(true);
    const unsubscribe = subscribeSessionChanges(change => {
      if (change === 'sign-out') invalidate(false);
      void load();
    }, () => currentAppId.current);
    const check = () => { if (!activeRequest.current) void load(); };
    const visible = () => { if (document.visibilityState === 'visible') check(); };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) check(); };
    window.addEventListener('mia:unauthorized', unauthorized);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', restored);
    document.addEventListener('visibilitychange', visible);
    return () => {
      requestId.current += 1;
      activeRequest.current?.abort();
      activeRequest.current = null;
      window.removeEventListener('mia:unauthorized', unauthorized);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', restored);
      document.removeEventListener('visibilitychange', visible);
      unsubscribe();
    };
  }, [invalidate, load]);
  useEffect(() => {
    if (!auth?.authenticated || auth.sessionDeadline === undefined) return;
    const deadline = auth.sessionDeadline;
    const expire = () => setAuth(current => current === auth ? withoutOwnerSession(auth, true) : current);
    const timer = window.setTimeout(expire, Math.max(0, Math.min(deadline - performance.now(), 2_147_483_647)));
    return () => window.clearTimeout(timer);
  }, [auth]);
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
    return <PrivyAccessBoundary key={auth.privy.appId}>
      <PrivyShell appId={auth.privy.appId} loginMethods={auth.privy.loginMethods}>
        <PrivyOwnerApp auth={auth} onSignIn={signedIn} onSignOut={signedOut} onRefresh={load} />
      </PrivyShell>
    </PrivyAccessBoundary>;
  }
  // Historical passphrase forms exist only in explicit OFFLINE recovery and test mode.
  if (!auth.authenticated) return <Login setup={auth.setup} onDone={signedIn} />;
  return <Shell onLogout={signedOut} />;
}
function PrivyOwnerApp({ auth, onSignIn, onSignOut, onRefresh }: {
  auth: AuthState; onSignIn: () => void; onSignOut: () => Promise<void>; onRefresh: () => Promise<void>;
}) {
  if (!auth.authenticated) return <WalletLogin appId={auth.privy.appId!} loginMethods={auth.privy.loginMethods}
    sessionEnded={auth.sessionEnded} onDone={onSignIn} />;
  if (auth.scope !== 'wallet-only') return <Shell onLogout={onSignOut} walletOwnerId={auth.walletOwnerId} />;
  const sessionRemainingMs = auth.sessionDeadline === undefined ? undefined : Math.max(0, auth.sessionDeadline - performance.now());
  return <OwnerWorkspace onLogout={onSignOut} ownerId={auth.walletOwnerId} readiness={auth.readiness}
    sessionRemainingMs={sessionRemainingMs} activeSessions={Number.isSafeInteger(auth.activeSessions) ? auth.activeSessions : undefined}
    mfaEnabled={auth.mfaEnabled === true} mfaEnrolled={auth.mfaEnrolled === true} mfaVerified={auth.mfaVerified === true}
    onSessionsChanged={onRefresh} />;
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
      await withSessionMutation(async () => {
        await api(setup ? '/api/auth/login' : '/api/auth/setup', { body: { password: p } });
        onDone();
      });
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
        <button className="ghost mia-sign-out" onClick={async () => { setSignOutError(null); try { await onLogout(); } catch (e) { setSignOutError(e instanceof Error ? e.message : 'Sign out failed'); } }}>Sign out</button>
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
      <LazyView resetKey={routeLocation.pathname}><Routes location={routeLocation}>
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
        <Route path="/discover" element={<P.Discover />} /><Route path="/qhef" element={<P.Qhef />} /><Route path="/security" element={<P.SecurityCenter walletOwnerId={walletOwnerId} />} />
        <Route path="/copy" element={<P.CopyTrading />} /><Route path="/history" element={<P.History />} /><Route path="/decision/:id" element={<P.DecisionPage />} />
        <Route path="*" element={<div className="empty">Not found</div>} />
      </Routes></LazyView>
    </main>
    {palette && <CommandPalette pages={ALL_PAGES} onClose={() => setPalette(false)} extra={[
      { id: 'act:pause', label: 'Pause new orders', hint: 'risk-reducing', group: 'Action', run: async () => { await api('/api/emergency/pause', { body: {} }); shell.reload(); } },
      { id: 'act:protect', label: 'Verify position protection', hint: 'Risk Center', group: 'Action', run: async () => { await api('/api/emergency/protect', { body: {} }); nav('/risk'); } },
      { id: 'act:news', label: 'Refresh news now', group: 'Action', run: async () => { await api('/api/news/refresh', { body: {} }); nav('/news'); } },
      { id: 'act:joe', label: 'Ask Trader Joe', group: 'Action', run: () => setJoe(true) },
      { id: 'act:theme', label: `Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`, group: 'Action', run: toggleTheme },
    ]} />}
    {joe && <LazyView label="Trader Joe"><P.JoeDrawer context={loc.pathname} onClose={() => setJoe(false)} /></LazyView>}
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
