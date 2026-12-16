// @ts-check
import { z } from 'zod/mini';

const schemaVersion = 'mia.workspace-access.v1';
const liveExecution = 'LOCKED';

export const WORKSPACE_SESSION_MAX_MS = 12 * 3600_000;
export const privyAppIdSchema = z.string().check(z.regex(/^[A-Za-z0-9]{25}$/));

// Workspace access is a routing claim for an authenticated session. The runtime
// scope still requires the canonical PAPER preflight and owner step-up.
export const runtimeWorkspaceAccess = Object.freeze({
  schemaVersion, scope: 'runtime', paperExecution: 'CHECK_REQUIRED', liveExecution,
});
export const walletWorkspaceAccess = Object.freeze({
  schemaVersion, scope: 'wallet-only', paperExecution: 'LOCKED', liveExecution,
});

const envelope = { schemaVersion: z.literal(schemaVersion), liveExecution: z.literal(liveExecution) };
export const workspaceAccessSchema = z.discriminatedUnion('scope', [
  z.strictObject({ ...envelope, scope: z.literal(runtimeWorkspaceAccess.scope),
    paperExecution: z.literal(runtimeWorkspaceAccess.paperExecution) }),
  z.strictObject({ ...envelope, scope: z.literal(walletWorkspaceAccess.scope),
    paperExecution: z.literal(walletWorkspaceAccess.paperExecution) }),
]);
