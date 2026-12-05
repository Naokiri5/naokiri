import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Connections } from './Account';

const { readConnections } = vi.hoisted(() => ({ readConnections: vi.fn() }));
vi.mock('../api', async importOriginal => ({ ...await importOriginal<typeof import('../api')>(), useApi: readConnections }));
vi.mock('../privy/WalletLogin', () => ({ ConnectedWallets: () => null }));

const since = '2026-12-05T08:00:00.000Z';
const resetsAt = '2026-12-06T00:00:00.000Z';
const budget = { scope: 'SHARED_SQLITE_DATABASE', state: 'EXHAUSTED', limit: 8, used: 8, resetsAt: Date.parse(resetsAt) };
const existingResponse = { latency: [], providers: [] };
const usage = {
  scope: 'PROCESS', since: Date.parse(since), anthropicDailyBudget: budget,
  providers: [
    { id: 'anthropic', dispatchedRequests: 3, reportedInputTokens: 42, reportedOutputTokens: 0, tokenReportedResponses: 1 },
    { id: 'binance', dispatchedRequests: 2, reportedInputTokens: null, reportedOutputTokens: null, tokenReportedResponses: 0 },
  ],
};

function render(data: unknown, error: string | null = null) {
  readConnections.mockClear().mockReturnValue({ data, error });
  return renderToStaticMarkup(<Connections />);
}

describe('Connections API usage', () => {
  it('shows observed process requests and model tokens distinctly from the shared request cap', () => {
    const markup = render({ ...existingResponse, usage });
    expect(readConnections).toHaveBeenCalledExactlyOnceWith('/api/connections', expect.any(Object));
    expect(markup).toContain('aria-label="Provider requests and reported tokens"');
    expect(markup).toContain(`dateTime="${since}"`);
    expect(markup).toContain('Provider account quotas and billing are unknown.');
    expect(markup).toContain('same SQLite database');
    expect(markup).toContain('Exhausted');
    expect(markup).toContain('<dt>Daily cap</dt><dd class="mono" style="margin:0">8</dd>');
    expect(markup).toContain('<dt>Requests reserved</dt><dd class="mono" style="margin:0">8</dd>');
    expect(markup).toContain(`dateTime="${resetsAt}"`);
    expect(markup).toContain('anthropic</th><td class="num">3</td><td class="num">42</td><td class="num">0</td><td class="num">1</td>');
    expect(markup).toContain('binance</th><td class="num">2</td><td class="num">Unknown</td><td class="num">Unknown</td><td class="num">0</td>');
  });

  it('shows an unconfigured cap without inventing a limit or reset', () => {
    const markup = render({ ...existingResponse, usage: {
      ...usage, anthropicDailyBudget: { ...budget, state: 'UNCONFIGURED', limit: null, used: null, resetsAt: null },
    } });
    expect(markup).toContain('No daily cap configured');
    expect(markup).toContain('<dt>Daily cap</dt><dd class="mono" style="margin:0">—</dd>');
    expect(markup).toContain('<dt>Reset time (local)</dt><dd style="margin:0">Unknown</dd>');
    expect(markup).not.toContain(`dateTime="${resetsAt}"`);
  });

  it('handles loading and leaves usage unavailable for old responses or a failed refresh', () => {
    expect(render(null)).toContain('Loading API usage…');
    const oldResponse = render(existingResponse);
    expect(oldResponse).toContain('Hot-path latency');
    expect(oldResponse).toContain('Current API usage is unavailable.');
    const failedRefresh = render({ ...existingResponse, usage }, 'Request timed out');
    expect(failedRefresh).toContain('Request timed out');
    expect(failedRefresh).toContain('Current API usage is unavailable.');
    expect(failedRefresh).not.toContain('Provider requests and reported tokens');
    expect(failedRefresh).not.toContain(`dateTime="${resetsAt}"`);
  });
});
