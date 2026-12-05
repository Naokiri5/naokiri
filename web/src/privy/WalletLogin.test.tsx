import { renderToStaticMarkup } from 'react-dom/server';
import { usePrivy } from '@privy-io/react-auth';
import { describe, expect, it, vi } from 'vitest';
import { ConnectedAccounts, ConnectedWallets } from './WalletLogin';

vi.mock('@privy-io/react-auth', () => ({ usePrivy: vi.fn() }));

const ownerId = 'did:privy:test_owner_01';
const address = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

function renderWallets(sdkId: string, authenticated: boolean, requestedOwner?: string) {
  vi.mocked(usePrivy).mockReturnValue({
    ready: true, authenticated,
    user: { id: sdkId, linkedAccounts: [{ type: 'wallet', chainType: 'ethereum', walletClientType: 'privy', address }] },
  } as ReturnType<typeof usePrivy>);
  return renderToStaticMarkup(<ConnectedWallets ownerId={requestedOwner} />);
}

describe('linked wallets on the owner screen', () => {
  it('shows a linked address and the copy control for the verified owner', () => {
    const markup = renderWallets(ownerId, true, ownerId);
    expect(markup).toContain('0x5aAeb6…1BeAed');
    expect(markup).toContain('Copy address');
  });

  it.each([
    ['different Privy account', 'did:privy:test_other_01', true, ownerId],
    ['signed-out Privy account', ownerId, false, ownerId],
    ['missing owner binding', ownerId, true, undefined],
  ] as const)('conceals the wallet for a %s', (_label, sdkId, authenticated, requestedOwner) => {
    const markup = renderWallets(sdkId, authenticated, requestedOwner);
    expect(markup).not.toContain('0x5aAeb6');
    expect(markup).not.toContain('Copy address');
  });
});

describe('connected sign-in methods', () => {
  it('shows verified link status without exposing identifiers or implying MFA', () => {
    const firstVerifiedAt = new Date('2026-11-01T00:00:00Z');
    vi.mocked(usePrivy).mockReturnValue({
      ready: true, authenticated: true, user: { id: ownerId, linkedAccounts: [
        { type: 'google_oauth', email: 'owner@example.com', firstVerifiedAt },
        { type: 'email', address: 'unverified@example.com', firstVerifiedAt: null },
      ] },
    } as ReturnType<typeof usePrivy>);
    const markup = renderToStaticMarkup(<ConnectedAccounts ownerId={ownerId} />);
    expect(markup).toContain('<dt>Google</dt><dd>Linked</dd>');
    expect(markup).toContain('<dt>Email</dt><dd>No verified link</dd>');
    expect(markup).not.toContain('@example.com');
    expect(markup).not.toContain('MFA');
    const mismatch = renderToStaticMarkup(<ConnectedAccounts ownerId="did:privy:test_other_01" />);
    expect(mismatch).not.toContain('<dt>Google</dt>');
  });
});

describe('owner mismatch guidance', () => {
  it('matches the server rejection text exactly so the wrong Privy account is signed out', async () => {
    const { OWNER_MISMATCH, ownerMismatchHelp } = await import('./WalletLogin');
    expect(OWNER_MISMATCH).toBe('This Privy account is not the configured MIA owner.');
    expect(ownerMismatchHelp(true)).toContain('email or Google');
    expect(ownerMismatchHelp(false)).toContain('wallet you first used');
  });
});
