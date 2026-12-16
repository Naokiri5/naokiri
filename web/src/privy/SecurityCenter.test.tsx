import { renderToStaticMarkup } from 'react-dom/server';
import { usePrivy } from '@privy-io/react-auth';
import { describe, expect, it, vi } from 'vitest';
import { SecurityCenter } from './SecurityCenter';

vi.mock('@privy-io/react-auth', () => ({ usePrivy: vi.fn() }));
vi.mock('../api', () => ({ api: vi.fn() }));

const ownerId = 'did:privy:test_owner_01';
const firstVerifiedAt = new Date('2026-11-01T00:00:00Z');
const accounts = [
  { type: 'google_oauth', email: 'owner@example.test', firstVerifiedAt },
  { type: 'email', address: 'backup@example.test', firstVerifiedAt },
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
    expect(markup).toContain('<dt>Google</dt><dd>Linked</dd>');
    expect(markup).toContain('<dt>Email</dt><dd>Linked</dd>');
    expect(markup).not.toContain('@example.test');
    expect(markup).toContain('30 min');
  });

  it('conceals sign-in methods for a different Privy account', () => {
    const markup = render('did:privy:test_other_01');
    expect(markup).not.toContain('<dt>Google</dt>');
    expect(markup).not.toContain('<dt>Email</dt>');
  });

  it('shows every permission locked on the identity-only deployment, including signing and LIVE', () => {
    const markup = render(ownerId);
    for (const capability of ['dashboard:read', 'paper:run', 'strategy:edit', 'wallet:sign', 'live:execute']) expect(markup).toContain(capability);
    expect(markup).not.toContain('>Allowed<');
  });

  it('offers to sign out other sessions only when another session is active', () => {
    expect(render(ownerId, 3)).toMatch(/<button[^>]*>Sign out other sessions<\/button>/);
    expect(render(ownerId, 3)).not.toMatch(/<button[^>]*disabled=""[^>]*>Sign out other sessions/);
    expect(render(ownerId, 1)).toMatch(/<button[^>]*disabled=""[^>]*>Sign out other sessions/);
    expect(render(ownerId)).toMatch(/<button[^>]*disabled=""[^>]*>Sign out other sessions/);
  });

  it('renders setup only when the gateway enables MFA, including identity-only sessions without browser owner metadata', () => {
    const card = (enrolled: boolean, verified: boolean) => renderToStaticMarkup(
      <SecurityCenter auth={{ kind: 'authenticated', mfaVerified: verified }} mfaEnabled mfaEnrolled={enrolled} />);
    expect(render(ownerId)).not.toContain('Operator setup code');
    expect(card(false, false)).toContain('Operator setup code');
    expect(card(true, false)).toContain('Verify session');
    expect(card(true, true)).toContain('Verified for this session');
    expect(card(true, true)).toContain('Linked accounts appear on the canonical MIA domain.');
    expect(card(true, true)).not.toContain('Link Google or email');
  });
});
