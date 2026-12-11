import { useState } from 'react';
import { api } from '../api';
import { CAPABILITIES, IDENTITY_ONLY_RUNTIME, canAccess, type AuthState, type Capability } from '../auth/access';
import { ConnectedAccounts } from './WalletLogin';
import { AuthenticatorSetup } from './AuthenticatorSetup';

const CAPABILITY_LABELS: Record<Capability, string> = {
  'dashboard:read': 'Read BrainOS dashboard data',
  'paper:run': 'Run PAPER trading',
  'strategy:edit': 'Edit strategies',
  'wallet:sign': 'Sign with a wallet',
  'live:execute': 'Execute LIVE trades',
};

function minutes(ms?: number) {
  return ms === undefined ? 'unknown' : ms < 60_000 ? 'under a minute' : `${Math.round(ms / 60_000)} min`;
}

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

export function SecurityCenter({ auth, mfaEnabled = false, mfaEnrolled = false, sessionRemainingMs, activeSessions, onSessionsChanged }: {
  auth: AuthState; mfaEnabled?: boolean; mfaEnrolled?: boolean; sessionRemainingMs?: number; activeSessions?: number; onSessionsChanged?: () => void;
}) {
  const mfaVerified = mfaEnabled && auth.kind === 'authenticated' && auth.mfaVerified;
  const mfaStatus = !mfaEnabled ? 'Unavailable on this deployment' : mfaVerified ? 'Verified'
    : mfaEnrolled ? 'Verification needed this session' : 'Authenticator setup needed';
  return <div className="col mia-security-center">
    <section className="card"><div className="hd"><h2>Session</h2></div><div className="bd col">
      <div className="row"><strong>Owner identity</strong><span>{auth.kind === 'authenticated' ? 'Verified by MIA' : 'Not verified'}</span></div>
      <div className="row"><strong>Session expires in</strong><span>{minutes(sessionRemainingMs)}</span></div>
      <div className="row"><strong>Server MFA check</strong><span>{mfaStatus}</span></div>
      {auth.kind === 'authenticated' && <OtherSessions activeSessions={activeSessions} onChanged={onSessionsChanged} />}
    </div></section>

    {mfaEnabled && auth.kind === 'authenticated' &&
      <AuthenticatorSetup enrolled={mfaEnrolled} verified={mfaVerified} onChanged={onSessionsChanged} />}
    {auth.kind === 'authenticated' && <ConnectedAccounts ownerId={auth.ownerId} />}

    <section className="card"><div className="hd"><h2>Permissions</h2></div><div className="bd">
      <table className="mia-permissions"><thead><tr><th scope="col">Permission</th><th scope="col">Status</th></tr></thead><tbody>
        {CAPABILITIES.map(capability => {
          const allowed = canAccess(auth, IDENTITY_ONLY_RUNTIME, capability);
          return <tr key={capability}><td>{CAPABILITY_LABELS[capability]} <span className="hint mono">{capability}</span></td>
            <td>{allowed ? 'Allowed' : 'Locked'}</td></tr>;
        })}
      </tbody></table>
      <p className="hint">BrainOS data requires a certified runtime. Wallet signing and LIVE execution are locked.</p>
    </div></section>
  </div>;
}
