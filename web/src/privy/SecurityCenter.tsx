import { useState } from 'react';
import { usePrivy } from '@privy-io/react-auth';
import { api } from '../api';
import { CAPABILITIES, IDENTITY_ONLY_RUNTIME, canAccess, mayBeginLink, type AuthState, type Capability } from '../auth/access';
import { ConnectedWallets } from './WalletLogin';
import { AuthenticatorSetup } from './AuthenticatorSetup';

const CAPABILITY_LABELS: Record<Capability, string> = {
  'dashboard:read': 'View the dashboard',
  'paper:run': 'Run PAPER trading',
  'strategy:edit': 'Edit strategies',
  'wallet:sign': 'Sign with a wallet',
  'live:execute': 'Execute LIVE trades',
};

type SignInMethod = { kind: 'Google' | 'Email'; label: string };

/** Display-only: Privy SDK metadata for the matched owner. Never used to authorize or merge accounts. */
export function linkedSignInMethods(accounts: readonly unknown[]): SignInMethod[] {
  const methods: SignInMethod[] = [];
  for (const account of accounts) {
    if (typeof account !== 'object' || account === null) continue;
    const { type, email, address } = account as Record<string, unknown>;
    if (type === 'google_oauth' && typeof email === 'string') methods.push({ kind: 'Google', label: email });
    if (type === 'email' && typeof address === 'string') methods.push({ kind: 'Email', label: address });
  }
  return methods;
}

function minutes(ms?: number) {
  return ms === undefined ? 'unknown' : ms < 60_000 ? 'under a minute' : `${Math.round(ms / 60_000)} min`;
}

/**
 * Wallet Nexus V2 Security Center for the identity-only deployment. It reports what the owner session can do and
 * what remains locked. Account linking and MFA enrollment stay disabled until the server verifies MFA.
 */
function OtherSessions({ activeSessions, onChanged }: { activeSessions?: number; onChanged?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const others = activeSessions === undefined ? undefined : Math.max(0, activeSessions - 1);
  const revoke = async () => {
    setBusy(true); setMessage('');
    try {
      const { revoked } = await api<{ revoked: number }>('/api/auth/sessions/revoke-others', { body: {} });
      setMessage(revoked === 1 ? 'Signed out 1 other session.' : `Signed out ${revoked} other sessions.`);
      onChanged?.();
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : 'Could not sign out other sessions.'); }
    finally { setBusy(false); }
  };
  return <>
    <div className="row"><strong>Other active sessions</strong><span>{others === undefined ? 'unknown' : String(others)}</span></div>
    <button type="button" className="ghost" onClick={() => void revoke()} disabled={busy || !others}>
      {busy ? 'Signing out other sessions…' : 'Sign out other sessions'}</button>
    {message && <span className="hint" role="status">{message}</span>}
  </>;
}

export function SecurityCenter({ auth, mfaEnrolled = false, sessionRemainingMs, activeSessions, onSessionsChanged }: {
  auth: AuthState; mfaEnrolled?: boolean; sessionRemainingMs?: number; activeSessions?: number; onSessionsChanged?: () => void;
}) {
  const { ready, authenticated, user } = usePrivy();
  const matches = auth.kind === 'authenticated' && authenticated && user?.id === auth.ownerId;
  const methods = matches ? linkedSignInMethods(user?.linkedAccounts ?? []) : [];
  const mfaCount = matches ? (user?.mfaMethods?.length ?? 0) : 0;
  const mfaVerified = auth.kind === 'authenticated' && auth.mfaVerified;
  return <div className="col mia-security-center">
    <section className="card"><div className="hd"><h2>Session</h2></div><div className="bd col">
      <div className="row"><strong>Owner identity</strong><span>{auth.kind === 'authenticated' ? 'Verified by MIA' : 'Not verified'}</span></div>
      <div className="row"><strong>Session expires in</strong><span>{minutes(sessionRemainingMs)}</span></div>
      <div className="row"><strong>Server MFA check</strong><span>{mfaVerified ? 'Verified' : mfaEnrolled ? 'Not verified this session' : 'Authenticator not set up'}</span></div>
      {auth.kind === 'authenticated' && <OtherSessions activeSessions={activeSessions} onChanged={onSessionsChanged} />}
    </div></section>

    {auth.kind === 'authenticated' && <AuthenticatorSetup enrolled={mfaEnrolled} verified={mfaVerified} onChanged={onSessionsChanged} />}

    <section className="card"><div className="hd"><h2>Sign-in methods</h2></div><div className="bd col">
      {!ready ? <p className="hint" role="status">Loading sign-in methods…</p>
        : !matches ? <p className="hint">Verify the same Privy account as your MIA owner session to view its sign-in methods.</p>
        : methods.length === 0 ? <p className="hint">No Google or email sign-in is linked to this owner account.</p>
        : methods.map(method => <div className="row" key={method.kind + method.label}><strong>{method.kind}</strong><span className="mono">{method.label}</span></div>)}
      <div className="row"><strong>Privy MFA methods</strong><span>{matches ? String(mfaCount) : '—'}</span></div>
      <button type="button" className="ghost" disabled={!mayBeginLink(auth)} aria-describedby="mia-link-hint">Link Google or email</button>
      <p className="hint" id="mia-link-hint">Linking requires a server-verified MFA session and is not enabled yet. MIA never merges accounts by matching an email or wallet address.</p>
    </div></section>

    {auth.kind === 'authenticated' && <ConnectedWallets ownerId={auth.ownerId} />}

    <section className="card"><div className="hd"><h2>Permissions</h2></div><div className="bd">
      <table className="mia-permissions"><thead><tr><th scope="col">Permission</th><th scope="col">Status</th></tr></thead><tbody>
        {CAPABILITIES.map(capability => {
          const allowed = canAccess(auth, IDENTITY_ONLY_RUNTIME, capability);
          return <tr key={capability}><td>{CAPABILITY_LABELS[capability]} <span className="hint mono">{capability}</span></td>
            <td>{allowed ? 'Allowed' : 'Locked'}</td></tr>;
        })}
      </tbody></table>
      <p className="hint">Signing in proves who you are. It does not grant trading authority. The dashboard unlocks after the backend is certified; wallet signing and LIVE execution stay locked.</p>
    </div></section>
  </div>;
}
