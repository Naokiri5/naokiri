import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canExchangePrivySignIn, recordPrivyLogout, requestPrivySignIn, takePrivySignIn } from './browserSession';

const appId = 'cmtestprivyapp00000000001';

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

describe('sign-in intents and logout across tabs', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', storage());
    vi.stubGlobal('sessionStorage', storage());
    vi.stubGlobal('navigator', { locks: { request: vi.fn() } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('discards a pre-logout OAuth intent after a tab returns to MIA', () => {
    const callbackTab = sessionStorage;
    expect(requestPrivySignIn(appId)).toBe(true);
    vi.stubGlobal('sessionStorage', storage());
    recordPrivyLogout(appId);
    vi.stubGlobal('sessionStorage', callbackTab);
    expect(takePrivySignIn(appId)).toBeNull();
    expect(requestPrivySignIn(appId)).toBe(true);
    expect(takePrivySignIn(appId)).not.toBeNull();
  });

  it('refuses an already consumed intent when logout happens while awaiting the Privy token', () => {
    expect(requestPrivySignIn(appId)).toBe(true);
    const revision = takePrivySignIn(appId);
    expect(revision).not.toBeNull();
    expect(canExchangePrivySignIn(appId, revision!)).toBe(true);
    const exchangingTab = sessionStorage;
    vi.stubGlobal('sessionStorage', storage());
    recordPrivyLogout(appId);
    vi.stubGlobal('sessionStorage', exchangingTab);
    expect(canExchangePrivySignIn(appId, revision!)).toBe(false);
  });
});
