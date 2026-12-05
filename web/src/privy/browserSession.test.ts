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
    vi.stubGlobal('navigator', { locks: { request: (_name: string, change: () => unknown) => change() } });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('discards a pre-logout OAuth intent after a tab returns to MIA', async () => {
    const callbackTab = sessionStorage;
    await expect(requestPrivySignIn(appId)).resolves.toBe(true);
    vi.stubGlobal('sessionStorage', storage());
    recordPrivyLogout(appId);
    vi.stubGlobal('sessionStorage', callbackTab);
    expect(takePrivySignIn(appId)).toBeNull();
    await expect(requestPrivySignIn(appId)).resolves.toBe(true);
    expect(takePrivySignIn(appId)).not.toBeNull();
  });

  it('refuses an already consumed intent when logout happens while awaiting the Privy token', async () => {
    await expect(requestPrivySignIn(appId)).resolves.toBe(true);
    const intent = takePrivySignIn(appId);
    expect(intent).not.toBeNull();
    expect(canExchangePrivySignIn(appId, intent!)).toBe(true);
    const exchangingTab = sessionStorage;
    vi.stubGlobal('sessionStorage', storage());
    recordPrivyLogout(appId);
    vi.stubGlobal('sessionStorage', exchangingTab);
    expect(canExchangePrivySignIn(appId, intent!)).toBe(false);
  });

  it('invalidates a consumed intent even when storage is full', async () => {
    await expect(requestPrivySignIn(appId)).resolves.toBe(true);
    const intent = takePrivySignIn(appId);
    expect(intent).not.toBeNull();
    const exchangingTab = sessionStorage;
    vi.stubGlobal('sessionStorage', storage());
    const writeRejected = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage is full.', 'QuotaExceededError');
    });
    recordPrivyLogout(appId);
    vi.stubGlobal('sessionStorage', exchangingTab);
    expect(canExchangePrivySignIn(appId, intent!)).toBe(false);
    await expect(requestPrivySignIn(appId)).rejects.toThrow('site storage enabled');
    writeRejected.mockRestore();
    await expect(requestPrivySignIn(appId)).resolves.toBe(true);
    expect(canExchangePrivySignIn(appId, intent!)).toBe(false);
  });

  it('expires a consumed intent while the token or cookie mutation is pending', async () => {
    vi.useFakeTimers();
    await expect(requestPrivySignIn(appId)).resolves.toBe(true);
    const intent = takePrivySignIn(appId);
    expect(intent).not.toBeNull();
    expect(canExchangePrivySignIn(appId, intent!)).toBe(true);
    vi.advanceTimersByTime(5 * 60_000);
    expect(canExchangePrivySignIn(appId, intent!)).toBe(false);
  });
});
