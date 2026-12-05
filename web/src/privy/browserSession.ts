const SIGN_IN_WINDOW_MS = 5 * 60_000;
const memory = new Map<string, string | null>();
const signInKey = (appId: string) => `mia:privy-sign-in:${appId}`;
const logoutKey = (appId: string) => `mia:privy-logout:${appId}`;
const logoutRevisionKey = (appId: string) => `mia:privy-logout-revision:${appId}`;
const SESSION_CHANGE_KEY = 'mia:session-change';
const SESSION_MUTATION_LOCK = 'mia:owner-session';
type SessionChange = 'sign-in' | 'sign-out';

function read(key: string) {
  if (memory.has(key)) return memory.get(key);
  try { return sessionStorage.getItem(key); }
  catch { return null; }
}

function write(key: string, value?: string) {
  try {
    if (value === undefined) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
    memory.delete(key);
  } catch { memory.set(key, value ?? null); }
}

export function privyLogoutPending(appId: string) {
  return read(logoutKey(appId)) === '1';
}

function logoutRevision(appId: string): string | null {
  try { return localStorage.getItem(logoutRevisionKey(appId)) ?? ''; }
  catch { return null; }
}

const supportsSessionLock = () => typeof navigator.locks?.request === 'function';

/** Serialize changes to the shared HttpOnly cookie across tabs. */
export function withSessionMutation<T>(change: () => Promise<T>): Promise<T> {
  return supportsSessionLock() ? navigator.locks.request(SESSION_MUTATION_LOCK, change) : change();
}

/** Only an explicit sign-in can authorize exchanging the SDK token after an OAuth redirect. */
export function requestPrivySignIn(appId: string) {
  if (privyLogoutPending(appId)) return false;
  const revision = logoutRevision(appId);
  if (revision === null || !supportsSessionLock())
    throw new Error('Use a current browser with site storage enabled to sign in securely.');
  write(signInKey(appId), JSON.stringify({ deadline: Date.now() + SIGN_IN_WINDOW_MS, revision }));
  return true;
}

/** SDK state changes and a remount can see the same intent. Only one may use it. */
export function takePrivySignIn(appId: string) {
  if (privyLogoutPending(appId)) return null;
  const key = signInKey(appId);
  const value = read(key);
  if (value == null) return null;
  write(key);
  try {
    const { deadline, revision } = JSON.parse(value) as { deadline: number; revision: string };
    const now = Date.now();
    return Number.isFinite(deadline) && deadline > now && deadline <= now + SIGN_IN_WINDOW_MS &&
      typeof revision === 'string' && canExchangePrivySignIn(appId, revision) ? revision : null;
  } catch { return null; }
}

export function canExchangePrivySignIn(appId: string, revision: string) {
  return supportsSessionLock() && !privyLogoutPending(appId) && logoutRevision(appId) === revision;
}

/** Record server-confirmed logout even if another tab is off-origin in an OAuth flow. */
export function recordPrivyLogout(appId: string) {
  try { localStorage.setItem(logoutRevisionKey(appId), crypto.randomUUID()); }
  catch { /* Server logout still succeeds if local storage changes are blocked. */ }
  requirePrivyLogout(appId);
}

export function requirePrivyLogout(appId: string) {
  write(signInKey(appId));
  write(logoutKey(appId), '1');
}

export function completePrivyLogout(appId: string) {
  write(logoutKey(appId));
}

export function cancelPrivySignIn(appId: string) {
  write(signInKey(appId));
}

/** A same-origin notification to reread the server's cookie-backed state. */
export function publishSessionChange(change: SessionChange) {
  try { localStorage.setItem(SESSION_CHANGE_KEY, `${change}:${crypto.randomUUID()}`); }
  catch { /* Focus and visibility checks cover browsers that block storage. */ }
}

export function subscribeSessionChanges(listener: (event: SessionChange) => void) {
  const receive = (event: StorageEvent) => {
    if (event.key !== SESSION_CHANGE_KEY) return;
    const change = event.newValue?.split(':', 1)[0];
    if (change === 'sign-in' || change === 'sign-out') listener(change);
  };
  window.addEventListener('storage', receive);
  return () => window.removeEventListener('storage', receive);
}
