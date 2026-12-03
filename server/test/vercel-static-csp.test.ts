import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { contentSecurityPolicy } from '../src/security/privy.js';

// The canonical Vercel project serves the SPA statically (web/vercel.json), so the browser CSP is not produced by
// Fastify there. It must stay byte-identical to the server's Privy-enabled policy so wallet sign-in gets exactly the
// same allowances on either host, and nothing more.
describe('static Vercel CSP', () => {
  const previous = process.env.MIA_PRIVY_APP_ID;
  afterEach(() => {
    if (previous === undefined) delete process.env.MIA_PRIVY_APP_ID;
    else process.env.MIA_PRIVY_APP_ID = previous;
  });

  it('matches the server policy with Privy enabled', () => {
    process.env.MIA_PRIVY_APP_ID = 'a'.repeat(25);
    const config = JSON.parse(readFileSync(new URL('../../web/vercel.json', import.meta.url), 'utf8')) as {
      headers: { source: string; headers: { key: string; value: string }[] }[];
    };
    const csp = config.headers.find((entry) => entry.source === '/(.*)')?.headers.find((h) => h.key === 'Content-Security-Policy')?.value;
    expect(csp).toBe(contentSecurityPolicy());
  });
});
