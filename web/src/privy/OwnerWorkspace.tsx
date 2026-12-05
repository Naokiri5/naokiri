import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api } from '../api';
import { WalletAccess } from './WalletAccess';
import { ConnectedAccounts, ConnectedWallets } from './WalletLogin';

export type IdentityReadiness = {
  authentication: 'ready';
  dashboardData: 'unavailable';
  paperExecution: 'locked';
  liveExecution: 'locked';
};

/** Identity sessions can navigate these views without starting the dashboard or stream. */
export function OwnerWorkspace({ onLogout, ownerId, readiness }: {
  onLogout: () => Promise<void>; ownerId?: string; readiness?: IdentityReadiness;
}) {
  const { pathname } = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const path = pathname.replace(/^\/app(?=\/|$)/, '').replace(/\/+$/, '') || '/autopilot';
  const wallet = path === '/wallet';
  const security = path === '/security';
  const title = wallet ? 'Signed in to MIA' : security ? 'Security Center' : path === '/autopilot' ? 'Autopilot' : 'MIA workspace';

  const signOut = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('/api/auth/logout', { body: {} });
      await onLogout();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sign-out failed');
    } finally { setBusy(false); }
  };

  return <WalletAccess title={title}>
    <p>Your MIA owner session is active.</p>
    <nav className="mia-owner-nav" aria-label="Owner workspace">
      <Link to="/autopilot" aria-current={path === '/autopilot' ? 'page' : undefined}>Autopilot</Link>
      <Link to="/app/wallet" aria-current={wallet ? 'page' : undefined}>Wallet</Link>
      {ownerId && <Link to="/security" aria-current={security ? 'page' : undefined}>Security Center</Link>}
    </nav>
    {wallet && ownerId && <ConnectedWallets ownerId={ownerId} />}
    {security && ownerId && <ConnectedAccounts ownerId={ownerId} />}
    <dl className="mia-owner-status">
      <div><dt>Dashboard data</dt><dd>{readiness?.dashboardData === 'unavailable' ? 'Unavailable' : 'Unverified'}</dd></div>
      <div><dt>PAPER execution</dt><dd>Locked</dd></div>
      <div><dt>LIVE execution</dt><dd>Locked</dd></div>
    </dl>
    <button className="primary mia-wallet-button" onClick={signOut} disabled={busy}>{busy ? 'Signing out…' : 'Sign out'}</button>
    {error && <div className="banner stale" role="alert">{error}</div>}
  </WalletAccess>;
}
