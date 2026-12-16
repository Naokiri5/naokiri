import { workspaceAccessSchema } from '@mia/contracts/workspace-access';

/**
 * Wallet Nexus V2 access contract (frontend-only display and routing logic).
 *
 * Authentication proves who the owner is. It never grants execution authority: wallet signing and LIVE
 * execution are hard-false here, and every server route keeps its own fail-closed checks. This module only
 * decides what the browser may show or offer. It must never be used as an authorization source on the server.
 */

export type AuthState =
  | { kind: 'loading' }
  | { kind: 'signed_out' }
  | { kind: 'forbidden'; reason: 'not_owner' }
  | { kind: 'unavailable'; retryAfterSeconds?: number }
  | { kind: 'authenticated'; sessionId?: string; ownerId?: string; mfaVerified: boolean };

/** What the deployed backend is certified to serve. Anything uncertain is false. */
export type RuntimeReadiness = {
  dashboardReadCertified: boolean;
  paperCertified: boolean;
  liveCertified: boolean;
  liveLocked: boolean;
};

export const CAPABILITIES = ['dashboard:read', 'paper:run', 'strategy:edit', 'wallet:sign', 'live:execute'] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** The current Vercel deployment serves identity only; the trading backend stays behind the runtime gate. */
export const IDENTITY_ONLY_RUNTIME: RuntimeReadiness = Object.freeze({
  dashboardReadCertified: false, paperCertified: false, liveCertified: false, liveLocked: true,
});

export function canAccess(auth: AuthState, runtime: RuntimeReadiness, capability: Capability): boolean {
  if (auth.kind !== 'authenticated') return false;
  switch (capability) {
    case 'dashboard:read': return runtime.dashboardReadCertified;
    case 'paper:run':
    case 'strategy:edit': return runtime.dashboardReadCertified && runtime.paperCertified && auth.mfaVerified;
    // MIA never asks a wallet to sign, and this build never executes LIVE, whatever the runtime claims.
    case 'wallet:sign':
    case 'live:execute': return false;
  }
}

/** Admit the runtime workspace only with an explicit claim from the authenticated server reply. */
export function hasRuntimeWorkspaceAccess(reply: {
  authenticated?: boolean;
  workspaceAccess?: unknown;
  scope?: unknown;
  readiness?: unknown;
}): boolean {
  // The legacy scope and readiness fields belong to the hosted identity response.
  if (reply.authenticated !== true || reply.scope !== undefined || reply.readiness !== undefined) return false;
  const access = workspaceAccessSchema.safeParse(reply.workspaceAccess);
  return access.success && access.data.scope === 'runtime';
}

const RETURN_BASE = 'https://mia.invalid';

/** Same-origin, path-only return target. Anything else (absolute, protocol-relative, API, odd chars) is rejected. */
export function safeReturnPath(raw: unknown, fallback = '/autopilot'): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return fallback;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return fallback;
  let url: URL;
  try { url = new URL(raw, RETURN_BASE); } catch { return fallback; }
  if (url.origin !== RETURN_BASE || url.pathname.startsWith('/api/') || url.pathname === '/api') return fallback;
  return url.pathname + url.search + url.hash;
}

/** Map the auth-state HTTP outcome to an entry state. Only 401 and 403 are meaningful; everything else is an outage. */
export function loadEntryState(status: number, retryAfter?: string | null): AuthState {
  if (status === 401) return { kind: 'signed_out' };
  if (status === 403) return { kind: 'forbidden', reason: 'not_owner' };
  const seconds = retryAfter != null && /^\d{1,5}$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : undefined;
  return seconds === undefined ? { kind: 'unavailable' } : { kind: 'unavailable', retryAfterSeconds: seconds };
}

/**
 * Account linking starts only from an authenticated owner session with a fresh MFA verification. After the provider
 * finishes, the caller must re-verify the session DID via the server (`afterLinkStillOwner`); accounts are never
 * merged by comparing email addresses or wallet strings.
 */
export function mayBeginLink(auth: AuthState): boolean {
  return auth.kind === 'authenticated' && !!auth.ownerId && auth.mfaVerified;
}

export function afterLinkStillOwner(before: AuthState, after: AuthState): boolean {
  return before.kind === 'authenticated' && !!before.ownerId && after.kind === 'authenticated' && before.ownerId === after.ownerId;
}
