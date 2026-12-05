# MIA — Privy wallet authentication

The Vercel identity gateway builds on #155. The public domain serves identity release `ba7192d`.
Wallet Nexus V2 in draft #158 shares one protected entry across Autopilot, Wallet and Security Center.
Its automated tests use locally signed proofs. The owner verifies the wallet, linked provider and authenticator
flows on the protected deployment before the draft can be promoted.

## Canonical code path

- Frontend: `web/src/privy/WalletLogin.tsx`, `OwnerWorkspace.tsx`, `browserSession.ts`, and `web/src/ProtectedApp.tsx`.
- Vercel gateway in `server/src/security/privyWalletPreview.ts` uses `postgresPrivySessions.ts`. The full Fastify
  runtime uses `privy.ts`, `stepUp.ts`, `totp.ts` and `server/src/api/auth.ts`.
- Sessions: existing MIA HttpOnly, SameSite=Strict session cookie, hashed session record, and matched-route authentication/CSRF guard. The logout endpoint requires `x-mia-csrf: 1`; old setup/login clients retain their historical header compatibility, but are disabled in production Privy mode.
- Owner: pre-approved `did:privy:...` from server configuration or administrator command; *never* automatically bind the first visitor. Once linked, the database binding has precedence over an environment change.
- Protected actions: existing TOTP step-up and risk gates remain authoritative. Login is **not** permission to sign transactions, withdraw funds, or place live-money orders.
- Wallet sign-in is the default. Embedded wallet auto-creation is off, and linked wallet addresses are read-only.
- Authenticated identity sessions report separate dashboard and trading availability. Cross-tab notifications
  carry no session credentials. Each tab revalidates against the existing auth-state API. Privy sign-in uses
  browser storage and Web Locks to order cookie changes. With site storage enabled, a server-confirmed logout
  invalidates earlier sign-in intents, including a tab that is away completing OAuth. The gateway exchange checks
  the five-minute intent deadline and current marker after retrieving the Privy token and acquiring the lock.

## Server and Privy Dashboard prerequisites

1. Use the existing [Privy app](https://dashboard.privy.io/) and its App ID. The default release policy permits wallet sign-in. An owner-approved policy can enable passwordless email and Google after linking each method to the existing owner in Privy and configuring the provider's exact callbacks. Set `MIA_PRIVY_LOGIN_METHODS=wallet,email,google` for that environment. Add `passkey` only after the provider configuration and the owner's registered credential have been verified on the intended origin. The sign-in dialog selects configured methods with signup disabled. Every valid MIA session requires the approved owner DID.
2. Register the **exact HTTPS frontend origin** in Privy's permitted origins. The browser must load over HTTPS on the real domain (localhost is only for development).
3. Provision the backend's environment **outside source control**:

   ```dotenv
   MIA_AUTH_MODE=privy
   MIA_PRIVY_APP_ID=<public Privy App ID>
   MIA_PRIVY_OWNER_ID=did:privy:<your approved owner DID>
   MIA_SECURE_COOKIE=1
   MIA_PRIVY_EMBEDDED_WALLETS=0
   ```

   Optionally supply `MIA_PRIVY_VERIFICATION_KEY` with the public key from your app; without it, the backend fetches Privy's public JWKS over HTTPS. Never place app secrets, trading keys, passphrases or private keys in frontend `VITE_*` variables or GitHub.
4. The Vercel gateway permits the specific identity routes listed below. Production requires the exact canonical
   origin, `MIA_WALLET_PRODUCTION=1` and a sensitive `MIA_WALLET_DATABASE_URL` for the restricted production
   PostgreSQL role. Preview uses separate schemas and credentials. Dashboard data and streaming require a
   separately certified runtime.
5. Place the domain's DNS and HTTPS routing under operator control (Cloudflare can provide DNS/proxy). Confirm cookies, `/api/auth/state`, and authenticated API/SSE requests work through the production HTTPS origin. Never allow cache/CDN storage for `/api/*` responses.

## Protected Privy One rehearsal

Use the stable [Autopilot preview](https://miaai-git-codex-mia-privy-one-owner-wallets-mia-a3d2.vercel.app/autopilot)
after its deployment points to the reviewed #158 revision. Keep Vercel Authentication enabled and approve this
exact HTTPS origin in Privy for the owner check. The `codex/mia-privy-one-owner-wallets` branch uses its own
`mia_rehearsal_privy_one_preview` schema and the role from `scripts/privy-one-preview-grants.sql`. Bind its
`MIA_WALLET_PREVIEW=1`, sensitive `MIA_WALLET_PREVIEW_DATABASE_URL` and owner setting to this Preview branch.
The role handles owner sign-in, session recovery and sign-out. Production wallet metadata stays in its production
scope. Removing or disabling the branch's preview switch and redeploying returns the rehearsal to the runtime gate.
The owner can navigate between Autopilot, Wallet and Security Center on this scope. Dashboard data remains
unavailable and PAPER and LIVE execution remain locked.

## Owner enrollment

- The approved owner ID is a **Privy user DID**, not an Ethereum/Solana wallet address.
- If the DID is not yet known, complete Privy login on a **private staging instance** to read the returned user DID, then pre-provision the correct ID on the server. A failed first authorization must not create an owner.
- Before first owner binding, MIA creates and verifies a database backup. Set `MIA_BACKUP_KEY` in the backend environment for online or production setups. Backup or verification failure aborts owner binding.
- In the full Fastify runtime, use the existing operator enrollment process. For the hosted authenticator rehearsal,
  use the isolated operator workflow below.
- Existing data and paper trading remain in their original database. Avoid switching to public passphrase fallback.

## Security limitation requiring sign-off

**Privy's access-token JWT identifies an authenticated user DID, not which login method was used on that occasion.** MIA verifies the JWT signature, issuer, audience and expiry and requires the server-approved owner. That alone is **not independent cryptographic proof of wallet possession for each session**.

Match the Privy Dashboard methods to the approved release policy. MIA's client method selection controls what its sign-in dialog offers. Claims about proof of wallet possession require independently verified attestation. The backend requires the signed session ID on Privy access tokens. The signed-in production identity screen and the full Wallet and Smart Portfolio pages display provider-reported addresses only while the current Privy user matches the authenticated MIA owner. Preview sessions omit the wallet display. Session state and displayed addresses confer no funding or signing permission.

The Connected Accounts card reports verified link status for the matching Privy owner without showing email
addresses or provider identifiers. A linked passkey has no authority over MIA action step-up. Privy performs
the account link itself. Require provider-enforced step-up or a supported server-mediated ceremony before
adding link controls. The hosted owner authenticator uses its own PostgreSQL state within the selected identity scope.

## Release checks — must all pass

- [ ] Current PR head: CI typecheck, build, security scan, unit tests and Playwright tests pass.
- [ ] A real wallet signs in through Privy on the staging HTTPS origin and receives a server-issued MIA session.
- [ ] Sign-in from Autopilot keeps the route, and refresh and sign-out work across tabs.
- [ ] The owner completes supported account linking, Google and email sign-in, and independent MFA challenges.
- [ ] Invalid token, wrong audience, wrong owner, replay after logout and missing configuration all fail closed.
- [ ] Signing in through an unintended Privy login method cannot authorize a MIA session (dashboard settings reviewed and possession/method proof decision recorded).
- [ ] Cross-site/missing-CSRF logout cannot revoke an owner session. Genuine sign-out revokes MIA session and Privy browser session.
- [ ] Authenticator enrollment and protected-action step-up pass; missing/incorrect OTP cannot unlock risk increases.
- [ ] Session cookie has `HttpOnly; SameSite=Strict; Secure` on HTTPS.
- [ ] Backend, database, server logs, API proxy, streaming, restore procedure and rollback are tested on the actual host.
- [ ] Operator approves final PR merge and release. **LIVE execution and withdrawals stay locked.**

## Verification commands

From the repository root on a Node.js version supported by `package.json`:

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run test:e2e
npm run scan:secrets
npm audit --audit-level=high
```

The unit/Playwright fixtures **do not** count as a real-world Privy wallet sign-in. If an external Vercel build is blocked by a project quota or rate limit, resolve the deployment limit separately; do not report a successful release on the basis of GitHub Actions alone.

## Rollback / incident handling

Keep the identity changes in draft until the release checks pass. For an identity gateway rollback, turn off `MIA_WALLET_PRODUCTION` and redeploy the last verified Vercel revision with the runtime gate. Keep the canonical domain on the same project and retain the database and encrypted backups. Use offline passphrase recovery only on a controlled private server. Keep signing, funding, withdrawals and LIVE execution gated during authentication tests.

## Wallet Nexus V2 increment: capability model, Security Center, auth health

- The identity routes cover state, Privy configuration and sign-in, logout, health and revoking other owner sessions.
  Authenticator routes are gated separately. The gateway keeps dashboard reads, streaming and all execution gated.
- `web/src/auth/access.ts` controls browser display. Wallet signing and LIVE execution stay locked. PAPER and strategy
  changes require a certified runtime and an authoritative server-side permission check.
- Security Center shows session expiry, server MFA status, verified linked-method status and permissions. Wallet shows
  linked wallet addresses on the canonical origin when the current Privy account matches the MIA session. Linking
  remains unavailable pending a trusted verification and provider linking flow.
- `GET /api/auth/health` reports redacted configuration checks and probes the database and the prebound owner record.
  It returns `200` for healthy status and `503` for a degraded or incomplete configuration. Each instance runs at
  most one database probe every 30 seconds.

- Session controls: the authenticated state reply includes `activeSessions`, the number of unexpired owner sessions. `POST /api/auth/sessions/revoke-others` is the sixth identity route; it needs the same-origin and `x-mia-csrf` checks as login and logout. It ends every owner session except the caller's, and only while the caller's own session is still live. Both use the existing restricted grants; the PostgreSQL 16 role test covers them for the preview, Privy One and production roles. Revocation is not written to the audit log yet, because the audit row policy only admits sign-in events.

Production serves `ba7192d` as of 5 Dec 2026. The health probe returns `ok` and the state endpoint returns `200`.
The dashboard API returns the runtime gate's `503`.

## Server-verified owner MFA (authenticator app)

A Privy token cannot prove that anyone just completed a challenge, so `mfaVerified` is decided only by the server.

- **Code path:** `server/src/security/postgresPrivyMfa.ts` (state, enrollment, verification), `totpCore.ts` (RFC 6238 math shared with the SQLite step-up in `totp.ts`), routes `POST /api/auth/mfa/enroll` and `POST /api/auth/mfa/verify` in `privyWalletPreview.ts`, and the `AuthenticatorSetup` card in Security Center.
- **Scope:** after applying the Privy One grants, set `MIA_WALLET_PREVIEW_MFA=1` on the protected Privy One
  Preview branch. Production MFA requires separately reviewed production grants and `MIA_WALLET_PRODUCTION_MFA=1`.
  Each flag only enables its own scope. Enable production after the owner completes the preview challenge and the
  production MFA release is approved.
- **First setup needs the operator.** A signed-in browser session alone can never add a second factor. From a trusted machine, as the identity schema OWNER (never the runtime role):

  ```bash
  MIA_MFA_ADMIN_DATABASE_URL='<preview schema owner connection>' npx tsx server/src/ops/privyMfaOperatorCli.ts issue mia_rehearsal_privy_one_preview
  ```

  It prints a single-use code that is valid for 30 minutes and stores only its hash. The owner enters it in Security Center, scans or types the secret into an authenticator app, and confirms with a 6-digit code.
- **Replacing** the authenticator needs a session that already passed MFA plus a current code from the old one. **Lost device:** run the same command with `reset` (it is audited), then issue a new code.
- **Rules:**
  - Codes are single use: the step must be newer than the last accepted one.
  - Verification belongs to one session. It ends with that session's logout, revocation or expiry, and lasts at most 12 hours.
  - Failures use their own throttle (`privy_mfa_throttle_v1`), so guessing codes cannot lock the owner out of signing in.
  - Setup, enrollment, verification and failures are hash-chained in `audit_log`.
- **Grants:** the three `scripts/privy-*-grants.sql` files are re-runnable. Apply the updated file as the schema owner to give an existing environment the MFA keys:
  - the runtime can read and write `privy_mfa_v1` and `privy_mfa_throttle_v1`;
  - the runtime can only overwrite `privy_mfa_enroll_v1` with a consumed marker;
  - the runtime still cannot write `privy_link`.
- Requests without a live owner session are refused before they reach the MFA throttle, so invented cookies cannot lock the owner out.
- **Server enforcement is not wired yet:** no served route needs `mfaVerified` today, because every non-identity route is still behind the runtime gate. When PAPER or strategy routes are certified, each must check MFA on the server in the same transaction. The browser flag is for display only.
- **Known limit:**
  - The authenticator secret is stored unencrypted in the identity schema, as in the SQLite design, and is readable by the restricted runtime role.
  - A follow-up can encrypt it with a Vercel-held key.
  - MFA unlocks nothing by itself. `paper:run` also needs certified dashboard and PAPER runtimes, which the Vercel runtime gate still refuses.

Still pending (not claimed by this increment):
- a per-session list with devices and times (needs a grant on `created_at`);
- a security activity feed;
- scheduled auth workers;
- Google and email linking behind fresh MFA;
- certifying a durable PAPER runtime under ADR-INFRA-001.
