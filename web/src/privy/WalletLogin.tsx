import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PrivyProvider, useLogin, useModalStatus, usePrivy } from '@privy-io/react-auth';
import { toSolanaWalletConnectors } from '@privy-io/react-auth/solana';
import { api, ApiError } from '../api';
import { WalletAccess } from './WalletAccess';
import { requestPrivySignIn, takePrivySignIn, canExchangePrivySignIn, cancelPrivySignIn, handlePrivySignInError, requirePrivyLogout,
  completePrivyLogout, privyLogoutPending, withSessionMutation } from './browserSession';
import { displayLinkedWallets } from './linkedWallets';

const LOGIN_LABELS = {
  wallet: 'Connect wallet with Privy',
  google: 'Continue with Google',
  email: 'Continue with email',
  passkey: 'Sign in with a passkey',
} as const;
export type PrivyLoginMethod = keyof typeof LOGIN_LABELS;
export const WALLET_LOGIN_METHODS: PrivyLoginMethod[] = ['wallet'];
export const isPrivyLoginMethod = (value: unknown): value is PrivyLoginMethod =>
  typeof value === 'string' && Object.hasOwn(LOGIN_LABELS, value);

export type PrivyPublicConfig = {
  enabled: boolean; appId: string | null; linked: boolean; ownerConfigured: boolean;
  embeddedWallets: boolean; walletActions: 'LOCKED';
  loginMethods?: PrivyLoginMethod[];
};

/** Keep the access screen usable if the provider or one of its wallet adapters cannot initialize. */
export class PrivyAccessBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <WalletAccess title="Unable to open MIA access" role="alert">
      <p>The sign-in interface could not start. Try again.</p>
      <button className="primary mia-wallet-button" onClick={() => this.setState({ failed: false })}>Try again</button>
    </WalletAccess> : this.props.children;
  }
}

/** ONE SDK provider for sign-in, dashboard wallet display and sign-out. */
export function PrivyShell({ appId, loginMethods = WALLET_LOGIN_METHODS, children }: { appId: string; loginMethods?: PrivyLoginMethod[]; children: ReactNode }) {
  const solana = useMemo(() => toSolanaWalletConnectors({ shouldAutoConnect: false }), []);
  return <PrivyProvider appId={appId} config={{
    loginMethods,
    // Privy's redirect allowlist is exact. Keep callback state on the same origin and
    // return to a route that mounts this provider, irrespective of the starting page.
    customOAuthRedirectUrl: new URL('/app/wallet', window.location.origin).href,
    appearance: {
      theme: 'dark', accentColor: '#4f8cff', showWalletLoginFirst: true, walletChainType: 'ethereum-and-solana',
      walletList: ['metamask', 'phantom', 'coinbase_wallet', 'rainbow', 'detected_ethereum_wallets',
        'detected_solana_wallets', 'wallet_connect'],
    },
    externalWallets: { solana: { connectors: solana } },
    embeddedWallets: {
      ethereum: { createOnLogin: 'off' },
      solana: { createOnLogin: 'off' },
    },
  }}>{children}</PrivyProvider>;
}

/** The server verified the Privy proof but it belongs to a different Privy user than the bound owner. */
export const OWNER_MISMATCH = 'This Privy account is not the configured MIA owner.';
export const ownerMismatchHelp = (multipleMethods: boolean) => multipleMethods
  ? 'MIA rejected this Privy account. Use your original wallet or an email or Google login already linked to your MIA owner account.'
  : 'MIA rejected this Privy account. Connect the wallet you first used for MIA.';

function friendly(e: unknown) {
  if (e instanceof ApiError) return e.status === 503
    ? 'Privy verification is unavailable. Retry when the service recovers.'
    : e.message;
  return e instanceof Error ? e.message : 'Wallet verification failed';
}

export function WalletLogin({ appId, onDone, loginMethods = WALLET_LOGIN_METHODS, sessionEnded = false }: {
  appId: string; onDone: () => void; loginMethods?: PrivyLoginMethod[]; sessionEnded?: boolean;
}) {
  const { ready, authenticated, logout, getAccessToken } = usePrivy();
  const { isOpen } = useModalStatus();
  const multipleMethods = loginMethods.length > 1;
  const accountSignInAvailable = loginMethods.some(method => method === 'email' || method === 'google');
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loggingOut, setLoggingOut] = useState(() => privyLogoutPending(appId));
  const [logoutAttempt, setLogoutAttempt] = useState(0);
  const exchanging = useRef(false);
  const signInMethod = useRef<PrivyLoginMethod | null>(null);
  const { login } = useLogin({
    onError: (code) => {
      const walletFlow = signInMethod.current === 'wallet';
      if (!handlePrivySignInError(appId, code, walletFlow && isOpen)) {
        signInMethod.current = null;
        return;
      }
      if (!walletFlow) {
        setError('Privy sign-in failed. Please try again.');
      } else if (code === 'user_does_not_exist') {
        setError('Privy could not find a MIA account for this wallet. Use your original MIA sign-in.');
      } else {
        setError('Privy could not verify the wallet. Approve the sign-in message in your wallet when you retry.');
      }
    },
  });

  useEffect(() => {
    if (ready) { setSlow(false); return; }
    const t = window.setTimeout(() => setSlow(true), 12_000);
    return () => clearTimeout(t);
  }, [ready]);

  useEffect(() => {
    if (!ready || !authenticated || loggingOut || exchanging.current) return;
    const intent = takePrivySignIn(appId);
    if (intent === null) return;
    exchanging.current = true;
    setBusy(true); setError(null);
    void (async () => {
      try {
        const accessToken = await getAccessToken();
        if (!accessToken) throw new Error('Privy did not return an authenticated access token.');
        await withSessionMutation(async () => {
          if (!canExchangePrivySignIn(appId, intent)) {
            setError('This sign-in expired or was interrupted. Start sign-in again.');
            return;
          }
          await api('/api/auth/privy/login', { body: { accessToken } });
          onDone(); // server session is authoritative
        });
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

  const start = async (method?: PrivyLoginMethod) => {
    if (!ready || busy || starting || loggingOut || (!authenticated && !method)) return;
    setError(null);
    setStarting(true);
    try {
      if (!await requestPrivySignIn(appId)) {
        setError('This sign-in was interrupted. Start sign-in again.');
        return;
      }
      signInMethod.current = method ?? null;
      if (authenticated) setAttempt(value => value + 1);
      else if (method) login({ loginMethods: [method], disableSignup: true });
    } catch (e) { cancelPrivySignIn(appId); setError(friendly(e)); }
    finally { setStarting(false); }
  };
  return <WalletAccess title={multipleMethods ? 'Sign in to MIA' : 'Connect your wallet'}>
    <p>{multipleMethods ? 'Sign in with a method linked to your MIA owner account.' : 'Verify your MIA owner wallet to sign in.'}</p>
    {sessionEnded && <p className="hint" role="status">Your MIA session ended. Sign in again.</p>}
    <div className="col">
      {authenticated
        ? <button className="primary mia-wallet-button" disabled={!ready || busy || starting || loggingOut} onClick={() => void start()}>
            {busy ? 'Verifying with MIA…' : 'Continue with this Privy account'}
          </button>
        : loginMethods.map(method => <button key={method} className={`${method === 'wallet' ? 'primary' : 'ghost'} mia-wallet-button`}
            disabled={!ready || busy || starting || loggingOut} onClick={() => void start(method)}>
            {method === 'wallet' && !ready ? 'Loading Privy…' : LOGIN_LABELS[method]}
          </button>)}
    </div>
    {!authenticated && accountSignInAvailable && <p className="hint">For a wallet created by Privy, use the email or Google sign-in you originally used for MIA.</p>}
    {authenticated && !loggingOut &&
      <button className="ghost mia-wallet-button" disabled={busy || starting} onClick={() => { setError(null); requirePrivyLogout(appId); setLoggingOut(true); }}>
        {multipleMethods ? 'Use another sign-in method' : 'Use another wallet'}</button>}
    {loggingOut && <div className="hint" role="status">Disconnecting your previous Privy session…</div>}
    {loggingOut && error && error !== ownerMismatchHelp(multipleMethods) && <button className="ghost mia-wallet-button" onClick={() => { setError(null); setLogoutAttempt(value => value + 1); }}>Retry wallet sign-out</button>}
    {slow && !ready && <div className="hint" role="status">Privy is not responding. Verify the App ID, allowed domain, installed wallet and internet access.</div>}
    {error && <div className="banner stale" role="alert">{error}</div>}
    <p className="hint">Secured by Privy · Owner-only access</p>
  </WalletAccess>;
}

const walletLabels = { embedded: 'Privy embedded', external: 'Linked external', smart: 'Smart wallet', unknown: 'Linked wallet' } as const;

function useOwnerAccounts(ownerId?: string) {
  const { authenticated, ready, user } = usePrivy();
  return { ready, accounts: authenticated && !!ownerId && user?.id === ownerId ? user.linkedAccounts : null };
}

export function ConnectedWallets({ ownerId }: { ownerId?: string }) {
  const { ready, accounts } = useOwnerAccounts(ownerId);
  const [feedback, setFeedback] = useState('');
  const wallets = accounts ? displayLinkedWallets(accounts) : [];
  const copy = async (address: string) => {
    try { await navigator.clipboard.writeText(address); setFeedback('Address copied.'); }
    catch { setFeedback('Clipboard access is unavailable.'); }
  };
  return <section className="card"><div className="hd"><h2>Privy linked wallets</h2></div><div className="bd">
    {!ready ? <p className="hint" role="status">Loading linked wallets…</p>
      : !accounts ? <p className="hint">Verify the same Privy account as your MIA owner session to view its wallets.</p>
      : wallets.length === 0 ? <p className="hint">This Privy account has no linked EVM or Solana wallet addresses.</p>
      : <div className="col">{wallets.map(({ chain, address, source }) => <div className="row" key={chain + address}>
          <strong>{chain === 'ethereum' ? 'EVM' : 'Solana'}</strong><span className="mono">{address.slice(0, 8)}…{address.slice(-6)}</span>
          <span className="hint">{walletLabels[source]}</span>
          <button type="button" className="ghost sm" onClick={() => void copy(address)}>Copy address</button>
        </div>)}<span className="hint" role="status">{feedback}</span></div>}
    <p className="hint">Privy reports these addresses separately from your paper balance. Funding, signing and withdrawals remain locked.</p>
  </div></section>;
}

const accountMethods = [
  ['wallet', 'Wallet'], ['google_oauth', 'Google'], ['email', 'Email'], ['passkey', 'Passkey'],
] as const;

export function ConnectedAccounts({ ownerId }: { ownerId?: string }) {
  const { ready, accounts } = useOwnerAccounts(ownerId);
  return <section className="card"><div className="hd"><h2>Connected accounts</h2></div><div className="bd">
    {!ownerId ? <p className="hint">Linked accounts appear on the canonical MIA domain.</p>
      : !ready ? <p className="hint" role="status">Loading linked sign-in methods…</p>
      : !accounts ? <p className="hint">Verify the same Privy account as your MIA owner session to view its linked methods.</p>
      : <dl className="mia-owner-status">{accountMethods.map(([type, label]) => <div key={type}>
          <dt>{label}</dt>
          <dd>{accounts.some(account => account.type === type && account.firstVerifiedAt instanceof Date &&
            Number.isFinite(account.firstVerifiedAt.getTime())) ? 'Linked' : 'No verified link'}</dd>
        </div>)}</dl>}
  </div></section>;
}
