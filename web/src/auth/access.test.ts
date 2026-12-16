import { describe, expect, it } from 'vitest';
import { runtimeWorkspaceAccess, walletWorkspaceAccess } from '@mia/contracts/workspace-access';
import {
  CAPABILITIES, IDENTITY_ONLY_RUNTIME, afterLinkStillOwner, canAccess, hasRuntimeWorkspaceAccess, loadEntryState, mayBeginLink, safeReturnPath,
  type AuthState, type RuntimeReadiness,
} from './access';

const owner: AuthState = { kind: 'authenticated', ownerId: 'did:privy:owner12345', mfaVerified: false };
const ownerMfa: AuthState = { ...owner, mfaVerified: true };
const everythingCertified: RuntimeReadiness = { dashboardReadCertified: true, paperCertified: true, liveCertified: true, liveLocked: false };

describe('hasRuntimeWorkspaceAccess', () => {
  const runtime = { authenticated: true, workspaceAccess: runtimeWorkspaceAccess };

  it('requires a valid runtime claim on a verified owner reply', () => {
    expect(hasRuntimeWorkspaceAccess(runtime)).toBe(true);
    expect(hasRuntimeWorkspaceAccess({ ...runtime, authenticated: false })).toBe(false);
    expect(hasRuntimeWorkspaceAccess({ authenticated: true, workspaceAccess: walletWorkspaceAccess })).toBe(false);
    expect(hasRuntimeWorkspaceAccess({ authenticated: true })).toBe(false);
    expect(hasRuntimeWorkspaceAccess({ ...runtime, workspaceAccess: { ...runtimeWorkspaceAccess, liveExecution: 'UNLOCKED' } })).toBe(false);
    expect(hasRuntimeWorkspaceAccess({ ...runtime, workspaceAccess: { ...runtimeWorkspaceAccess, schemaVersion: 'future' } })).toBe(false);
  });

  it('keeps the identity workspace when legacy scope or hosted readiness are present', () => {
    expect(hasRuntimeWorkspaceAccess({ ...runtime, scope: 'wallet-only' })).toBe(false);
    expect(hasRuntimeWorkspaceAccess({ ...runtime, scope: 'unknown' })).toBe(false);
    expect(hasRuntimeWorkspaceAccess({ ...runtime, readiness: { dashboardData: 'unavailable', paperExecution: 'locked' } })).toBe(false);
    expect(hasRuntimeWorkspaceAccess({ ...runtime, readiness: 'malformed' })).toBe(false);
  });
});

describe('canAccess', () => {
  it('denies every capability before authentication', () => {
    for (const auth of [{ kind: 'loading' }, { kind: 'signed_out' }, { kind: 'forbidden', reason: 'not_owner' },
      { kind: 'unavailable', retryAfterSeconds: 5 }] as AuthState[])
      for (const capability of CAPABILITIES) expect(canAccess(auth, everythingCertified, capability)).toBe(false);
  });

  it('keeps wallet signing and LIVE execution gated even when the runtime claims LIVE certification', () => {
    expect(canAccess(ownerMfa, everythingCertified, 'wallet:sign')).toBe(false);
    expect(canAccess(ownerMfa, everythingCertified, 'live:execute')).toBe(false);
  });

  it('grants only certified read access to an authenticated owner', () => {
    const readOnly = { ...IDENTITY_ONLY_RUNTIME, dashboardReadCertified: true };
    expect(canAccess(owner, readOnly, 'dashboard:read')).toBe(true);
    expect(canAccess(ownerMfa, readOnly, 'paper:run')).toBe(false);
    expect(canAccess(ownerMfa, readOnly, 'strategy:edit')).toBe(false);
  });

  it('grants nothing on the identity-only deployment', () => {
    for (const capability of CAPABILITIES) expect(canAccess(ownerMfa, IDENTITY_ONLY_RUNTIME, capability)).toBe(false);
  });

  it('requires MFA for paper and strategy changes', () => {
    expect(canAccess(owner, everythingCertified, 'paper:run')).toBe(false);
    expect(canAccess(ownerMfa, everythingCertified, 'paper:run')).toBe(true);
    expect(canAccess(ownerMfa, everythingCertified, 'strategy:edit')).toBe(true);
  });
});

describe('safeReturnPath', () => {
  it.each([
    ['/autopilot', '/autopilot'],
    ['/terminal/BTCUSDT?tf=1h#chart', '/terminal/BTCUSDT?tf=1h#chart'],
  ])('keeps same-origin path %s', (raw, expected) => expect(safeReturnPath(raw)).toBe(expected));

  it.each([
    'https://evil.example/autopilot', '//evil.example', '/\\evil.example', 'javascript:alert(1)', 'autopilot',
    '/api/auth/logout', '/api', '/a\nb', '', undefined, 42, `/${'x'.repeat(600)}`,
  ])('rejects %s', raw => expect(safeReturnPath(raw)).toBe('/autopilot'));
});

describe('loadEntryState', () => {
  it('maps 401 to signed_out and 403 to forbidden owner mismatch', () => {
    expect(loadEntryState(401)).toEqual({ kind: 'signed_out' });
    expect(loadEntryState(403)).toEqual({ kind: 'forbidden', reason: 'not_owner' });
  });
  it('treats every other status as unavailable, with a bounded Retry-After', () => {
    expect(loadEntryState(503, '30')).toEqual({ kind: 'unavailable', retryAfterSeconds: 30 });
    expect(loadEntryState(500, 'soon')).toEqual({ kind: 'unavailable' });
    expect(loadEntryState(200)).toEqual({ kind: 'unavailable' });
  });
});

describe('account linking', () => {
  it('requires an authenticated, MFA-verified owner session', () => {
    expect(mayBeginLink({ kind: 'signed_out' })).toBe(false);
    expect(mayBeginLink(owner)).toBe(false);
    expect(mayBeginLink(ownerMfa)).toBe(true);
  });
  it('re-verifies that the DID is unchanged after linking', () => {
    expect(afterLinkStillOwner(ownerMfa, ownerMfa)).toBe(true);
    expect(afterLinkStillOwner(ownerMfa, { ...ownerMfa, ownerId: 'did:privy:someoneelse' })).toBe(false);
    expect(afterLinkStillOwner(ownerMfa, { kind: 'forbidden', reason: 'not_owner' })).toBe(false);
  });
});
