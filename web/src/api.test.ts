import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, isRuntimeLocked, publicCandlesPath, publicDexPath, uploadFile } from './api';

const fetchMock = vi.fn<typeof fetch>();
const dispatchEvent = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  dispatchEvent.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('window', { dispatchEvent });
});
afterEach(() => vi.unstubAllGlobals());

const file = new File(['fixture'], 'notes file.txt', { type: 'text/plain' });

// Both JSON requests and binary uploads expect JSON replies from the canonical API.
describe.each([
  { caller: 'api', request: () => api('/api/session/paper-spot/run', { body: {} }) },
  { caller: 'uploadFile', request: () => uploadFile('/api/academy/documents', file) },
])('$caller response contract', ({ request }) => {
  it.each([{ ok: true }, [1, 2], null, false, 0, 'value'].map(value => ({ value })))('preserves valid JSON: $value', async ({ value }) => {
    fetchMock.mockResolvedValueOnce(Response.json(value));
    await expect(request()).resolves.toEqual(value);
  });

  it.each([
    { body: '<html>Maintenance</html>', type: 'text/html' },
    { body: '', type: 'application/json' },
    { body: '{invalid', type: 'application/json' },
  ])('rejects $type HTTP 200 response with invalid JSON body $body', async ({ body, type }) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 200, headers: { 'content-type': type } }));
    await expect(request()).rejects.toMatchObject({ status: 502, message: expect.stringContaining('invalid JSON response') });
    expect(dispatchEvent).not.toHaveBeenCalled();
  });

  it('rejects an empty HTTP 204 rather than representing a JSON success', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(request()).rejects.toBeInstanceOf(ApiError);
  });

  it('preserves the runtime gate status, useful error and retry budget', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'Trading backend not certified' }, {
      status: 503, headers: { 'retry-after': '3600' },
    }));
    await expect(request()).rejects.toMatchObject({ status: 503, message: 'Trading backend not certified', retryAfterSeconds: 3600 });
  });

  it.each(['<html>Unavailable</html>', 'null', '{"error":42}', '{"error":{}}'])('retains the real failure status when its error body is not usable: %s', async (body) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 503 }));
    await expect(request()).rejects.toMatchObject({ status: 503, message: 'HTTP 503' });
  });

  it('dispatches the existing unauthorized event even if an intermediary returns non-JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Sign in first', { status: 401 }));
    await expect(request()).rejects.toMatchObject({ status: 401, message: 'HTTP 401' });
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect(dispatchEvent.mock.calls[0][0].type).toBe('mia:unauthorized');
  });
});

it('keeps aborted body reads cancelled without dispatching stale unauthorized events', async () => {
  const controller = new AbortController();
  const reason = new DOMException('Cancelled body read', 'AbortError');
  const reply = Response.json({ error: 'Expired' }, { status: 401 });
  vi.spyOn(reply, 'json').mockImplementationOnce(async () => {
    controller.abort(reason);
    throw reason;
  });
  fetchMock.mockResolvedValueOnce(reply);
  await expect(api('/api/auth/state', { signal: controller.signal })).rejects.toBe(reason);
  expect(dispatchEvent).not.toHaveBeenCalled();
});

it('preserves upload bytes and the existing CSRF and session contract', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
  await uploadFile('/api/academy/documents', file);
  expect(fetchMock).toHaveBeenCalledWith('/api/academy/documents', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-mia-csrf': '1', 'x-filename': 'notes%20file.txt' },
    credentials: 'same-origin', body: file,
  });
});

describe('public market data paths', () => {
  it('encodes the symbol, interval and search query for the read-only fallback endpoints', () => {
    expect(publicCandlesPath('BTCUSDT', '1h')).toBe('/api/market/candles?symbol=BTCUSDT&interval=1h&limit=300');
    expect(publicCandlesPath('A&B', '4h', 50)).toBe('/api/market/candles?symbol=A%26B&interval=4h&limit=50');
    expect(isRuntimeLocked('MIA is not available on this deployment yet: the trading backend has not been certified here.')).toBe(true);
    expect(isRuntimeLocked('HTTP 404')).toBe(false);
    expect(isRuntimeLocked(null)).toBe(false);
    expect(publicDexPath()).toBe('/api/market/dex');
    expect(publicDexPath('pump fun')).toBe('/api/market/dex?q=pump%20fun');
  });
});
