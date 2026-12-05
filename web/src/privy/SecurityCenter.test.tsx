import { renderToStaticMarkup } from 'react-dom/server';
import { usePrivy } from '@privy-io/react-auth';
import { describe, expect, it, vi } from 'vitest';
import { SecurityCenter, linkedSignInMethods } from './SecurityCenter';

vi.mock('@privy-io/react-auth', () => ({ usePrivy: vi.fn() }));
vi.mock('../api', () => ({ api: vi.fn() }));

const ownerId = 'did:privy:test_owner_01';
const accounts = [
  { type: 'google_oauth', email: 'owner@example.test' },
  { type: 'email', address: 'backup@example.test' },
  { type: 'wallet', chainType: 'ethereum', walletClientType: 'metamask', address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed' },
];

function render(sdkId: string, activeSessions?: number) {
  vi.mocked(usePrivy).mockReturnValue({
    ready: true, authenticated: true, user: { id: sdkId, linkedAccounts: accounts, mfaMethods: [] },
  } as unknown as ReturnType<typeof usePrivy>);
  return renderToStaticMarkup(<SecurityCenter auth={{ kind: 'authenticated', ownerId, mfaVerified: false }} sessionRemainingMs={30 * 60_000} activeSessions={activeSessions} />);
}

describe('Security Center', () => {
  it('lists linked Google and email sign-in for the verified owner', () => {
    const markup = render(ownerId);
    expect(markup).toContain('owner@example.test');
    expect(markup).toContain('backup@example.test');
    expect(markup).toContain('30 min');
  });

  it('conceals sign-in methods for a different Privy account', () => {
    const markup = render('did:privy:test_other_01');
    expect(markup).not.toContain('owner@example.test');
    expect(markup).not.toContain('0x5aAeb6');
  });

  it('shows every permission locked on the identity-only deployment, including signing and LIVE', () => {
    const markup = render(ownerId);
    for (const capability of ['dashboard:read', 'paper:run', 'strategy:edit', 'wallet:sign', 'live:execute']) expect(markup).toContain(capability);
    expect(markup).not.toContain('>Allowed<');
  });

  it('keeps account linking disabled without a server-verified MFA session', () => {
    expect(render(ownerId)).toMatch(/<button[^>]*disabled=""[^>]*>Link Google or email<\/button>/);
  });

  it('offers to sign out other sessions only when another session is active', () => {
    expect(render(ownerId, 3)).toMatch(/<button[^>]*>Sign out other sessions<\/button>/);
    expect(render(ownerId, 3)).not.toMatch(/<button[^>]*disabled=""[^>]*>Sign out other sessions/);
    expect(render(ownerId, 1)).toMatch(/<button[^>]*disabled=""[^>]*>Sign out other sessions/);
    expect(render(ownerId)).toMatch(/<button[^>]*disabled=""[^>]*>Sign out other sessions/);
  });

  it('renders the authenticator card from server MFA state without enabling account linking', () => {
    const card = (enrolled: boolean, verified: boolean) => renderToStaticMarkup(
      <SecurityCenter auth={{ kind: 'authenticated', ownerId, mfaVerified: verified }} mfaEnrolled={enrolled} />);
    expect(render(ownerId)).toContain('Operator setup code');
    expect(card(true, false)).toContain('Verify session');
    expect(card(true, true)).toContain('Verified for this session');
    expect(card(true, false)).toMatch(/<button[^>]*disabled=""[^>]*>Link Google or email<\/button>/);
  });

  it('ignores malformed linked-account metadata', () => {
    expect(linkedSignInMethods([null, 'x', { type: 'email' }, { type: 'google_oauth', email: 7 }])).toEqual([]);
  });
});
