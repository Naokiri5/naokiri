import { isPrivyUserId, privyAppId, privyConfigProblem, privyEnabled } from './privyToken.js';

/**
 * Wallet Nexus V2 auth health / config validator. Reports status only: it never signs in, refreshes, links,
 * approves MFA or signatures, and never returns a secret value or connection string.
 */
export type DatabaseProbe = 'ok' | 'failed' | 'skipped';
export type AuthHealth = {
  status: 'ok' | 'degraded' | 'not_configured';
  checks: {
    privyAppId: boolean; loginMethods: boolean; ownerDid: boolean; publicOrigin: boolean;
    embeddedWalletsOff: boolean; database: DatabaseProbe;
  };
  walletSigning: 'LOCKED'; liveExecution: 'LOCKED';
  checkedAt: string;
};

function canonicalOrigin(raw: string | undefined) {
  const url = URL.parse(raw?.trim() ?? '');
  return !!url && url.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash;
}

export async function authHealthTick(probe: (() => Promise<void>) | null, now = new Date()): Promise<AuthHealth> {
  const checks = {
    privyAppId: privyAppId() !== null,
    loginMethods: privyConfigProblem() === null,
    ownerDid: isPrivyUserId(process.env.MIA_PRIVY_OWNER_ID?.trim()),
    publicOrigin: canonicalOrigin(process.env.MIA_PUBLIC_ORIGIN),
    embeddedWalletsOff: process.env.MIA_PRIVY_EMBEDDED_WALLETS !== '1',
    database: 'skipped' as DatabaseProbe,
  };
  if (probe) {
    try { await probe(); checks.database = 'ok'; }
    catch { checks.database = 'failed'; }
  }
  const configured = privyEnabled() && checks.ownerDid && probe !== null;
  const status = !configured ? 'not_configured'
    : checks.database === 'ok' && checks.embeddedWalletsOff ? 'ok' : 'degraded';
  return { status, checks, walletSigning: 'LOCKED', liveExecution: 'LOCKED', checkedAt: now.toISOString() };
}
