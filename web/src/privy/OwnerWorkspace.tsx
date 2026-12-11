import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { WalletAccess } from './WalletAccess';
import { ConnectedWallets } from './WalletLogin';
import { SecurityCenter } from './SecurityCenter';

export type IdentityReadiness = {
  authentication: 'ready';
  dashboardData: 'unavailable';
  paperExecution: 'locked';
  liveExecution: 'locked';
};

/** Identity sessions can navigate these views without starting the dashboard or stream. */
export function OwnerWorkspace({ onLogout, ownerId, readiness, sessionRemainingMs, activeSessions, onSessionsChanged,
  mfaEnabled, mfaEnrolled, mfaVerified }: {
  onLogout: () => Promise<void>; ownerId?: string; readiness?: IdentityReadiness;
  sessionRemainingMs?: number; activeSessions?: number; onSessionsChanged: () => Promise<void>;
  mfaEnabled: boolean; mfaEnrolled: boolean; mfaVerified: boolean;
}) {
  const { pathname } = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const location = pathname.replace(/^\/app(?=\/|$)/, '').replace(/\/+$/, '');
  const path = !location || location === '/dashboard' ? '/autopilot' : location;
  const wallet = path === '/wallet';
  const security = path === '/security';
  const title = wallet ? 'Signed in to MIA' : security ? 'Security Center' : path === '/autopilot' ? 'Autopilot' : 'MIA workspace';

  const signOut = async () => {
    setBusy(true);
    setError(null);
    try {
      await onLogout();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sign-out failed');
    } finally { setBusy(false); }
  };

  return <WalletAccess title={title}>
    <p>Your MIA owner session is active.</p>
    <nav className="mia-owner-nav" aria-label="Owner workspace">
      <Link to="/autopilot" aria-current={path === '/autopilot' ? 'page' : undefined}>Autopilot dashboard</Link>
      <Link to="/app/wallet" aria-current={wallet ? 'page' : undefined}>Wallet</Link>
      <Link to="/security" aria-current={security ? 'page' : undefined}>Security Center</Link>
    </nav>
    {wallet && ownerId && <ConnectedWallets ownerId={ownerId} />}
    {wallet && !ownerId && <p className="hint">Linked accounts appear on the canonical MIA domain.</p>}
    {security && <SecurityCenter auth={{ kind: 'authenticated', ownerId, mfaVerified: mfaEnabled && mfaVerified }}
      mfaEnabled={mfaEnabled} mfaEnrolled={mfaEnrolled} sessionRemainingMs={sessionRemainingMs}
      activeSessions={activeSessions} onSessionsChanged={onSessionsChanged} />}
    <dl className="mia-owner-status">
      <div><dt>Dashboard data</dt><dd>{readiness?.dashboardData === 'unavailable' ? 'Unavailable' : 'Unverified'}</dd></div>
      <div><dt>PAPER execution</dt><dd>Locked</dd></div>
      <div><dt>LIVE execution</dt><dd>Locked</dd></div>
    </dl>
    <button className="primary mia-wallet-button" onClick={signOut} disabled={busy}>{busy ? 'Signing out…' : 'Sign out'}</button>
    {error && <div className="banner stale" role="alert">{error}</div>}
  </WalletAccess>;
}
