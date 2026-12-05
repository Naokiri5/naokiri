import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { fetchProvider, registerProvider, setRateLimit, providerCircuitState, PROVIDER_CIRCUIT_COOLDOWN_MS } from '../src/providers/http.js';

let offline: boolean;
beforeEach(() => {
  offline = config.offline;
  config.offline = false;
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
});
afterEach(() => {
  config.offline = offline;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const register = (id: string) => registerProvider({
  id, name: id, sourceClass: 'cex', markets: ['crypto'], license: 'fixture', hosts: ['example.invalid'],
  realtime: 'REALTIME', requiresCredentials: false,
});
const url = 'https://example.invalid/market';
const success = () => new Response('{"ok":true}', { status: 200 });

describe('canonical market provider cooldown', () => {
  it('honors Retry-After across all callers without counting suppressed calls as network failures', async () => {
    const info = register('cooldown-fixture');
    const fetch = vi.fn().mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '5' } })).mockImplementation(async () => success());
    vi.stubGlobal('fetch', fetch);
    await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 429 });
    await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 429 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(info.errorCount).toBe(1);
    vi.advanceTimersByTime(4999);
    await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 429 });
    vi.advanceTimersByTime(1);
    await expect(fetchProvider(info.id, url)).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(info.status).toBe('LIVE');
  });
  it('uses a conservative fallback for invalid Retry-After without blocking other providers', async () => {
    const a = register('fallback-fixture');
    const b = register('other-fixture');
    const fetch = vi.fn().mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': 'invalid' } })).mockImplementation(async () => success());
    vi.stubGlobal('fetch', fetch);
    await expect(fetchProvider(a.id, url)).rejects.toMatchObject({ status: 429 });
    await expect(fetchProvider(b.id, url)).resolves.toEqual({ ok: true });
    vi.advanceTimersByTime(59_999);
    await expect(fetchProvider(a.id, url)).rejects.toMatchObject({ status: 429 });
    vi.advanceTimersByTime(1);
    await expect(fetchProvider(a.id, url)).resolves.toEqual({ ok: true });
    expect(() => setRateLimit(a.id, NaN)).toThrow('INVALID_PROVIDER_RATE_LIMIT');
  });
  it('does not clear a cooldown when an already dispatched request succeeds', async () => {
    const info = register('concurrent-fixture');
    let finish!: (r: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '3' } }));
    vi.stubGlobal('fetch', fetch);
    const first = fetchProvider(info.id, url);
    await Promise.resolve();
    await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 429 });
    finish(success());
    await expect(first).resolves.toEqual({ ok: true });
    expect(info.status).toBe('DEGRADED');
    await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 429 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('canonical transport-failure circuit', () => {
  const unavailable = () => new Response('', { status: 503 });
  it('opens after five consecutive transport/5xx failures and keeps suppressed calls separate from real failures', async () => {
    const info = register('failure-circuit-fixture');
    const other = register('failure-circuit-other');
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error('connection to https://example.invalid/private/secret-fixture failed'))
      .mockImplementation(async () => unavailable());
    vi.stubGlobal('fetch', fetch);
    await expect(fetchProvider(info.id, url)).rejects.toThrow(/transport failure/);
    expect(info.lastError).not.toContain('secret-fixture');
    for (let i = 0; i < 4; i++) {
      expect(providerCircuitState(info.id)).toBe('CLOSED');
      await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 503 });
    }
    expect(providerCircuitState(info.id)).toBe('OPEN');
    expect(info.status).toBe('DOWN');
    expect(info.errorCount).toBe(5);
    await expect(fetchProvider(info.id, url)).rejects.toThrow(/circuit open/);
    expect(info.errorCount).toBe(5);
    expect(fetch).toHaveBeenCalledTimes(5);
    fetch.mockImplementation(async () => success());
    await expect(fetchProvider(other.id, url)).resolves.toEqual({ ok: true });
    vi.advanceTimersByTime(PROVIDER_CIRCUIT_COOLDOWN_MS - 1);
    await expect(fetchProvider(info.id, url)).rejects.toThrow(/circuit open/);
    vi.advanceTimersByTime(1);
    expect(providerCircuitState(info.id)).toBe('HALF_OPEN');
    await expect(fetchProvider(info.id, url)).resolves.toEqual({ ok: true });
    expect(providerCircuitState(info.id)).toBe('CLOSED');
    expect(info.status).toBe('LIVE');
  });

  it('allows one half-open probe, reopens after its failure, and ignores successful obsolete responses', async () => {
    const info = register('concurrent-failure-circuit');
    let finishOld!: (response: Response) => void;
    const old = new Promise<Response>(resolve => { finishOld = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(old).mockImplementation(async () => unavailable());
    vi.stubGlobal('fetch', fetch);
    const prior = fetchProvider(info.id, url);
    const priorResult = expect(prior).rejects.toThrow(/obsolete provider circuit response/);
    await Promise.resolve();
    for (let i = 0; i < 5; i++) await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 503 });
    expect(providerCircuitState(info.id)).toBe('OPEN');
    vi.advanceTimersByTime(PROVIDER_CIRCUIT_COOLDOWN_MS);
    let finishProbe!: (response: Response) => void;
    const probe = new Promise<Response>(resolve => { finishProbe = resolve; });
    fetch.mockReturnValueOnce(probe);
    const probing = fetchProvider(info.id, url);
    const probeResult = expect(probing).rejects.toMatchObject({ status: 503 });
    await Promise.resolve();
    await expect(fetchProvider(info.id, url)).rejects.toThrow(/probe in progress/);
    finishOld(success());
    await priorResult;
    expect(providerCircuitState(info.id)).toBe('HALF_OPEN');
    expect(info.status).toBe('DOWN');
    expect(info.lastOkAt).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(7);
    finishProbe(unavailable());
    await probeResult;
    expect(providerCircuitState(info.id)).toBe('OPEN');
    expect(info.errorCount).toBe(6);
    vi.advanceTimersByTime(PROVIDER_CIRCUIT_COOLDOWN_MS);
    fetch.mockImplementation(async () => success());
    await expect(fetchProvider(info.id, url)).resolves.toEqual({ ok: true });
    expect(providerCircuitState(info.id)).toBe('CLOSED');
  });

  it('resets the retryable streak after a reachable resource-level miss or valid response', async () => {
    const info = register('failure-streak-fixture');
    const fetch = vi.fn().mockImplementation(async () => unavailable());
    vi.stubGlobal('fetch', fetch);
    for (let i = 0; i < 4; i++) await expect(fetchProvider(info.id, url)).rejects.toThrow();
    fetch.mockResolvedValueOnce(new Response('', { status: 404 }));
    await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 404 });
    for (let i = 0; i < 4; i++) await expect(fetchProvider(info.id, url)).rejects.toThrow();
    expect(providerCircuitState(info.id)).toBe('CLOSED');
    fetch.mockResolvedValueOnce(success());
    await expect(fetchProvider(info.id, url)).resolves.toEqual({ ok: true });
    await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 503 });
    expect(providerCircuitState(info.id)).toBe('CLOSED');
    expect(info.errorCount).toBe(9);
  });

  it('does not certify recovery from a malformed probe and still honors a subsequent Retry-After', async () => {
    const info = register('invalid-probe-circuit-fixture');
    const fetch = vi.fn().mockImplementation(async () => unavailable());
    vi.stubGlobal('fetch', fetch);
    for (let i = 0; i < 5; i++) await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 503 });
    vi.advanceTimersByTime(PROVIDER_CIRCUIT_COOLDOWN_MS);
    fetch.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await expect(fetchProvider(info.id, url)).rejects.toThrow('invalid JSON response');
    expect(providerCircuitState(info.id)).toBe('OPEN');
    vi.advanceTimersByTime(PROVIDER_CIRCUIT_COOLDOWN_MS);
    fetch.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '5' } }));
    await expect(fetchProvider(info.id, url)).rejects.toMatchObject({ status: 429 });
    expect(providerCircuitState(info.id)).toBe('CLOSED');
    await expect(fetchProvider(info.id, url)).rejects.toThrow(/rate-limit cooldown/);
    expect(fetch).toHaveBeenCalledTimes(7);
    vi.advanceTimersByTime(5000);
    fetch.mockImplementation(async () => success());
    await expect(fetchProvider(info.id, url)).resolves.toEqual({ ok: true });
  });

  it('does not expose malformed JSON contents or count them as transport outages', async () => {
    const info = register('invalid-json-circuit-fixture');
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('private-fixture-not-json', { status: 200 })));
    for (let i = 0; i < 5; i++) await expect(fetchProvider(info.id, url)).rejects.toThrow('invalid JSON response');
    expect(info.lastError).not.toContain('private-fixture');
    expect(providerCircuitState(info.id)).toBe('CLOSED');
  });
});
