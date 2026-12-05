import { useEffect, useRef, useState, type ReactNode } from 'react';
import { PrivyProvider, useLogin, usePrivy } from '@privy-io/react-auth';
import { api, ApiError } from '../api';
import { WalletAccess } from './WalletAccess';
import { requestPrivySignIn, takePrivySignIn, requirePrivyLogout, completePrivyLogout, privyLogoutPending } from './browserSession';
import { displayLinkedWallets } from './linkedWallets';

export type PrivyLoginMethod = 'wallet' | 'email' | 'google';

export type PrivyPublicConfig = {
  enabled: boolean; appId: string | null; linked: boolean; ownerConfigured: boolean;
  embeddedWallets: boolean; walletActions: 'LOCKED';
  loginMethods?: PrivyLoginMethod[];
};

/** ONE SDK provider for sign-in, dashboard wallet display and sign-out. */
export function PrivyShell({ appId, loginMethods = ['wallet'], children }: { appId: string; loginMethods?: PrivyLoginMethod[]; children: ReactNode }) {
  return <PrivyProvider appId={appId} config={{
    loginMethods,
    appearance: { theme: 'dark', accentColor: '#4f8cff', showWalletLoginFirst: true },
    embeddedWallets: {
      ethereum: { createOnLogin: 'off' },
      solana: { createOnLogin: 'off' },
    },
  }}>{children}</PrivyProvider>;
}

/** The server verified the Privy proof but it belongs to a different Privy user than the bound owner. */
export const OWNER_MISMATCH = 'This Privy account is not the configured MIA owner.';
export const ownerMismatchHelp = (multipleMethods: boolean) => multipleMethods
  ? 'That sign-in belongs to a different Privy account, so MIA signed it out. Use the wallet, email or Google login you first used for MIA. A new email or Google login creates a separate Privy account until you link it to your owner account.'
  : 'That wallet belongs to a different Privy account, so MIA signed it out. Connect the wallet you first used for MIA.';

function friendly(e: unknown) {
  if (e instanceof ApiError) return e.status === 503
    ? 'Privy verification is unavailable. Retry when the service recovers.'
    : e.message;
  return e instanceof Error ? e.message : 'Wallet verification failed';
}

export function WalletLogin({ appId, onDone, walletOnly = false, multipleMethods = false, sessionEnded = false }: {
  appId: string; onDone: () => void; walletOnly?: boolean; multipleMethods?: boolean; sessionEnded?: boolean;
}) {
  const { ready, authenticated, logout, getAccessToken } = usePrivy();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loggingOut, setLoggingOut] = useState(() => privyLogoutPending(appId));
  const [logoutAttempt, setLogoutAttempt] = useState(0);
  const exchanging = useRef(false);
  const { login } = useLogin({
    onError: (code) => {
      takePrivySignIn(appId);
      if (code !== 'exited_auth_flow' && code !== 'oauth_user_denied')
        setError(multipleMethods ? 'Privy sign-in failed. Please try again.' : 'Privy could not verify this wallet. Please try again.');
    },
  });

  useEffect(() => {
    if (ready) { setSlow(false); return; }
    const t = window.setTimeout(() => setSlow(true), 12_000);
    return () => clearTimeout(t);
  }, [ready]);

  useEffect(() => {
    if (!ready || !authenticated || loggingOut || exchanging.current || !takePrivySignIn(appId)) return;
    exchanging.current = true;
    setBusy(true); setError(null);
    void (async () => {
      try {
        const accessToken = await getAccessToken();
        if (!accessToken) throw new Error('Privy did not return an authenticated access token.');
        await api('/api/auth/privy/login', { body: { accessToken } });
        onDone(); // server session is authoritative
      } catch (e) {
        if (e instanceof ApiError && e.status === 401 && e.message === OWNER_MISMATCH) {
          // Never leave the browser signed in to a Privy account MIA rejected; sign it out so the next try starts clean.
          requirePrivyLogout(appId); setLoggingOut(true);
          setError(ownerMismatchHelp(multipleMethods));
        } else setError(friendly(e));
      }
      finally { exchanging.current = false; setBusy(false); }
    })();
  }, [ready, authenticated, getAccessToken, appId, loggingOut, onDone, attempt, multipleMethods]);

  useEffect(() => {
    if (!loggingOut || !ready) return;
    if (!authenticated) { completePrivyLogout(appId); setLoggingOut(false); return; }
    void logout().catch(() => setError('Privy sign-out failed; retry before switching accounts.'));
  }, [loggingOut, ready, authenticated, logout, appId, logoutAttempt]);

  const start = () => {
    if (!ready || busy || loggingOut || !requestPrivySignIn(appId)) return;
    setError(null);
    if (!authenticated) {
      try { login(); }
      catch (e) { takePrivySignIn(appId); setError(friendly(e)); }
    } else {
      // Already authenticated in Privy: an explicit click exchanges the token.
      setAttempt(value => value + 1);
    }
  };
  return <WalletAccess title={multipleMethods ? 'Sign in to MIA' : 'Connect your wallet'}>
    <p>{multipleMethods ? 'Sign in with a method linked to your MIA owner account.' : walletOnly ?
      'Verify your MIA owner wallet to sign in.' : 'Sign in to the MIA command center using your Privy-connected wallet.'} No passphrase or seed phrase required.</p>
    {sessionEnded && <p className="hint" role="status">Your MIA session ended. Sign in again.</p>}
    <button className="primary mia-wallet-button" disabled={!ready || busy || loggingOut} onClick={start}>
      {!ready ? 'Loading Privy…' : busy ? 'Verifying with MIA…' : multipleMethods ? 'Continue with Privy' : 'Connect wallet with Privy'}
    </button>
    {authenticated && !loggingOut &&
      <button className="ghost mia-wallet-button" onClick={() => { setError(null); requirePrivyLogout(appId); setLoggingOut(true); }}>{multipleMethods ? 'Use another sign-in method' : 'Use another wallet'}</button>}
    {loggingOut && <div className="hint" role="status">Disconnecting your previous Privy session…</div>}
    {loggingOut && error && error !== ownerMismatchHelp(multipleMethods) && <button className="ghost mia-wallet-button" onClick={() => { setError(null); setLogoutAttempt(value => value + 1); }}>Retry wallet sign-out</button>}
    {slow && !ready && <div className="hint" role="status">Privy is not responding. Verify the App ID, allowed domain, installed wallet and internet access.</div>}
    {error && <div className="banner stale" role="alert">{error}</div>}
    <div className="mia-wallet-security"><span>Verified owner sign-in</span><span>Owner access protected</span><span>LIVE trading locked</span></div>
    <p className="hint">Wallets are for identity only. MIA will not sign transactions, transfer funds or export keys.</p>
  </WalletAccess>;
}

const walletLabels = { embedded: 'Privy embedded', external: 'Linked external', smart: 'Smart wallet', unknown: 'Linked wallet' } as const;

export function ConnectedWallets({ ownerId }: { ownerId?: string }) {
  const { authenticated, ready, user } = usePrivy();
  const [feedback, setFeedback] = useState('');
  const matches = authenticated && !!ownerId && user?.id === ownerId;
  const wallets = matches ? displayLinkedWallets(user?.linkedAccounts ?? []) : [];
  const copy = async (address: string) => {
    try { await navigator.clipboard.writeText(address); setFeedback('Address copied.'); }
    catch { setFeedback('Clipboard access is unavailable.'); }
  };
  return <section className="card"><div className="hd"><h2>Privy linked wallets</h2></div><div className="bd">
    {!ready ? <p className="hint" role="status">Loading linked wallets…</p>
      : !matches ? <p className="hint">Verify the same Privy account as your MIA owner session to view its wallets.</p>
      : wallets.length === 0 ? <p className="hint">This Privy account has no linked EVM or Solana wallet addresses.</p>
      : <div className="col">{wallets.map(({ chain, address, source }) => <div className="row" key={chain + address}>
          <strong>{chain === 'ethereum' ? 'EVM' : 'Solana'}</strong><span className="mono">{address.slice(0, 8)}…{address.slice(-6)}</span>
          <span className="hint">{walletLabels[source]}</span>
          <button type="button" className="ghost sm" onClick={() => void copy(address)}>Copy address</button>
        </div>)}<span className="hint" role="status">{feedback}</span></div>}
    <p className="hint">Privy reports these addresses separately from your paper balance. Funding, signing and withdrawals remain locked.</p>
  </div></section>;
}
