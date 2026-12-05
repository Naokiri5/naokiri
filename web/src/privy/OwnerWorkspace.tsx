import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AtelierFrame } from '../AtelierFrame';
import { Icon, type IconName } from '../brand';
import { groupForPath, pageForPath } from '../nav';
import { useMiaTheme } from '../theme';
import { Badge, Card, Page } from '../ui';
import { useWorkspacePreferences } from '../workspacePreferences';
import { ConnectedWallets } from './WalletLogin';
import { SecurityCenter } from './SecurityCenter';

export type IdentityReadiness = {
  authentication: 'ready';
  dashboardData: 'unavailable';
  paperExecution: 'locked';
  liveExecution: 'locked';
};

// Explanations for the existing navigation groups, never substitutes for runtime data.
const availability: Record<string, { icon: IconName; title: string; detail: string }> = {
  autopilot: { icon: 'compass', title: 'Autopilot is locked',
    detail: 'Market data, engine status, and position protection status are unavailable. PAPER is the default environment; execution stays locked until the required checks pass.' },
  'smart-portfolio': { icon: 'pie', title: 'Portfolio data is unavailable',
    detail: 'Balances, positions, and performance require verified account data. You can inspect linked wallet addresses separately from your PAPER funds.' },
  'trader-joe': { icon: 'message', title: 'Trader Joe is unavailable',
    detail: 'Chat and research are currently unavailable on this deployment. Trader Joe remains an assistant and has no trading authority.' },
  settings: { icon: 'settings', title: 'Trading settings are unavailable',
    detail: 'You can review your owner session and linked accounts in Security Center. Trading settings and account linking remain locked.' },
};

/** Identity sessions can navigate these views without starting the dashboard or stream. */
export function OwnerWorkspace({ onLogout, ownerId, readiness, sessionRemainingMs, activeSessions, onSessionsChanged }: {
  onLogout: () => Promise<void>; ownerId?: string; readiness?: IdentityReadiness;
  sessionRemainingMs?: number; activeSessions?: number; onSessionsChanged: () => Promise<void>;
}) {
  const { pathname } = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [theme, toggleTheme] = useMiaTheme();
  const { preferences, update } = useWorkspacePreferences();
  const location = pathname.replace(/^\/app(?=\/|$)/, '').replace(/\/+$/, '');
  const path = !location || location === '/dashboard' ? '/autopilot' : location;
  const wallet = path === '/wallet';
  const security = path === '/security';
  const title = wallet ? 'Wallet' : security ? 'Security Center' : pageForPath(path)?.label ?? 'MIA workspace';
  const view = availability[groupForPath(path)?.id ?? ''];

  const signOut = async () => {
    setBusy(true);
    setError(null);
    try {
      await onLogout();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sign-out failed');
    } finally { setBusy(false); }
  };

  return <AtelierFrame collapsed={preferences.sidebarCollapsed}
    onToggleCollapse={() => update('sidebarCollapsed', !preferences.sidebarCollapsed)}
    status={<div className="ribbon" role="group" aria-label="Owner access status">
      <span className="seg"><Icon name="shield" size={15} /><span className="k">Owner</span><span className="v">Verified</span></span>
      <span className="seg"><Icon name="lock" size={15} /><span className="k">PAPER</span><span className="v">Locked</span></span>
      <span className="seg"><Icon name="lock" size={15} /><span className="k">LIVE</span><span className="v">Locked</span></span>
    </div>}
    actions={<>
      <button className="ghost mia-top-icon" onClick={toggleTheme} aria-label="Toggle theme" title="Toggle theme"><Icon name={theme === 'dark' ? 'sun' : 'moon'} size={18} /></button>
      <button className="ghost mia-sign-out" onClick={signOut} disabled={busy}>{busy ? 'Signing out…' : 'Sign out'}</button>
    </>}>
    {error && <div className="mia-notices"><div className="banner stale" role="alert">{error}</div></div>}
    <Page title={title} sub="Your MIA owner session is active.">
      <nav className="mia-owner-nav" aria-label="Owner workspace">
        <Link to="/autopilot" aria-current={path === '/autopilot' ? 'page' : undefined}>Autopilot dashboard</Link>
        <Link to="/app/wallet" aria-current={wallet ? 'page' : undefined}>Wallet</Link>
        <Link to="/security" aria-current={security ? 'page' : undefined}>Security Center</Link>
      </nav>
      <div className="mia-owner-grid">
        <div className="col">
          {wallet && ownerId && <ConnectedWallets ownerId={ownerId} />}
          {(wallet || security) && !ownerId && <Card title="Linked accounts"><p className="hint">Linked accounts appear on the canonical MIA domain.</p></Card>}
          {security && ownerId && <SecurityCenter auth={{ kind: 'authenticated', ownerId, mfaVerified: false }}
            sessionRemainingMs={sessionRemainingMs} activeSessions={activeSessions} onSessionsChanged={onSessionsChanged} />}
          {!wallet && !security && <Card title={view?.title ?? 'This view is unavailable'} right={<Badge v="Access limited" tone="b-warn" />}>
            <div className="mia-owner-explanation">
              <span className="mia-settings-icon"><Icon name={view?.icon ?? 'lock'} size={22} /></span>
              <p>{view?.detail ?? 'Choose a workspace above to review its availability, or open Wallet and Security Center to manage your owner session.'}</p>
            </div>
          </Card>}
        </div>
        <Card title="Workspace availability">
          <dl className="mia-owner-status">
            <div><dt>Dashboard data</dt><dd>{readiness?.dashboardData === 'unavailable' ? 'Unavailable' : 'Unverified'}</dd></div>
            <div><dt>PAPER execution</dt><dd>Locked</dd></div>
            <div><dt>LIVE execution</dt><dd>Locked</dd></div>
          </dl>
          <p className="hint">Signing in grants owner access. Funding, wallet signing, and withdrawals remain locked.</p>
        </Card>
      </div>
    </Page>
  </AtelierFrame>;
}
