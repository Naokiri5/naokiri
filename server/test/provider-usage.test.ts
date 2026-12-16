import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { fetchProvider, registerProvider } from '../src/providers/http.js';
import { providerUsageSnapshot, recordProviderDispatch, recordProviderModelTokens } from '../src/providers/usage.js';

const offline = config.offline;
afterEach(() => { config.offline = offline; vi.unstubAllGlobals(); });

describe('provider usage observation', () => {
  it('counts outbound network attempts, including admitted redirects, and excludes preflight refusals', async () => {
    const id = 'usage-http-fixture';
    registerProvider({ id, name: 'Fixture', sourceClass: 'cex', markets: ['crypto'], license: 'fixture',
      realtime: 'REALTIME', requiresCredentials: false, hosts: ['api.example.invalid'] });
    const snapshot = () => providerUsageSnapshot([id]).providers[0];
    const transport = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/v2/quote' } }))
      .mockResolvedValueOnce(Response.json({ price: 100 }))
      .mockRejectedValueOnce(new Error('synthetic transport failure'));
    vi.stubGlobal('fetch', transport);

    config.offline = true;
    await expect(fetchProvider(id, 'https://api.example.invalid/v1/quote')).rejects.toThrow('offline mode');
    expect(snapshot()).toMatchObject({ dispatchedRequests: 0, reportedInputTokens: null, reportedOutputTokens: null });
    config.offline = false;
    await expect(fetchProvider(id, 'https://api.example.invalid/v1/quote')).resolves.toEqual({ price: 100 });
    await expect(fetchProvider(id, 'https://api.example.invalid/v1/quote')).rejects.toThrow('transport failure');
    expect(transport).toHaveBeenCalledTimes(3);
    expect(snapshot()).toMatchObject({ dispatchedRequests: 3, tokenReportedResponses: 0 });
  });

  it('keeps token usage unknown until an upstream response reports valid counts', () => {
    const id = 'usage-sdk-fixture';
    recordProviderDispatch(id);
    recordProviderModelTokens(id, { input: -1, output: 5 });
    recordProviderModelTokens(id, { input: 5, output: NaN });
    expect(providerUsageSnapshot([id]).providers[0]).toMatchObject({
      dispatchedRequests: 1, tokenReportedResponses: 0, reportedInputTokens: null, reportedOutputTokens: null,
    });
    recordProviderModelTokens(id, { input: 0, output: 5 });
    recordProviderDispatch(id);
    recordProviderModelTokens(id, { input: 10, output: 7 });
    expect(providerUsageSnapshot([id])).toMatchObject({ scope: 'PROCESS', providers: [{ id,
      dispatchedRequests: 2, tokenReportedResponses: 2, reportedInputTokens: 10, reportedOutputTokens: 12,
    }] });
  });
});
