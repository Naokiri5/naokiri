# MIA — Privy wallet authentication

The Vercel identity gateway is in draft #155. Wallet Nexus V2 builds on it in draft #158. The same protected
entry serves Autopilot and Wallet. Automated tests use locally signed proofs. A real owner check on the
protected deployment and canonical domain remains a release requirement.

## Canonical code path

- Frontend: `web/src/privy/WalletLogin.tsx`, `OwnerWorkspace.tsx`, `browserSession.ts`, and `web/src/ProtectedApp.tsx`.
- Backend: `server/src/security/privy.ts`, `stepUp.ts`, `totp.ts`, `server/src/api/auth.ts`, `routes.ts`.
- Sessions: existing MIA HttpOnly, SameSite=Strict session cookie, hashed session record, and matched-route authentication/CSRF guard. The logout endpoint requires `x-mia-csrf: 1`; old setup/login clients retain their historical header compatibility, but are disabled in production Privy mode.
- Owner: pre-approved `did:privy:...` from server configuration or administrator command; *never* automatically bind the first visitor. Once linked, the database binding has precedence over an environment change.
- Protected actions: existing TOTP step-up and risk gates remain authoritative. Login is **not** permission to sign transactions, withdraw funds, or place live-money orders.
- Wallet sign-in is the default. Embedded wallet auto-creation is off, and linked wallet addresses are read-only.
- Authenticated identity sessions report separate dashboard and trading availability. Cross-tab notifications
  carry no session credentials. Each tab revalidates against the existing auth-state API. Privy sign-in uses
  browser storage and Web Locks to order cookie changes. A server-confirmed logout invalidates an earlier
  sign-in intent, including a tab that is away completing OAuth.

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
4. The Vercel identity candidate serves only `/api/auth/state`, `/api/auth/privy/config`, `/api/auth/privy/login` and `/api/auth/logout`. It requires the exact canonical origin, `MIA_WALLET_PRODUCTION=1` and a sensitive `MIA_WALLET_DATABASE_URL` for the restricted production PostgreSQL role. Keep previews on their separate schema and credentials. The full dashboard requires the persistent Fastify backend until the canonical PostgreSQL migration, streaming and runtime are qualified.
5. Place the domain's DNS and HTTPS routing under operator control (Cloudflare can provide DNS/proxy). Confirm cookies, `/api/auth/state`, and authenticated API/SSE requests work through the production HTTPS origin. Never allow cache/CDN storage for `/api/*` responses.

## Protected Privy One rehearsal

Use the stable [Autopilot preview](https://miaai-git-codex-mia-privy-one-owner-wallets-mia-a3d2.vercel.app/autopilot)
after its deployment points to the reviewed #158 revision. Keep Vercel Authentication enabled and approve this
exact HTTPS origin in Privy for the owner check. The `codex/mia-privy-one-owner-wallets` branch uses its own
`mia_rehearsal_privy_one_preview` schema and the role from `scripts/privy-one-preview-grants.sql`. Bind its
`MIA_WALLET_PREVIEW=1`, sensitive `MIA_WALLET_PREVIEW_DATABASE_URL` and owner setting to this Preview branch.
The role handles owner sign-in, session recovery and sign-out. Production wallet metadata stays in its production
scope. Removing or disabling the branch's preview switch and redeploying returns the rehearsal to the runtime gate.
The owner can navigate between Autopilot and Wallet on this scope. Dashboard data remains unavailable and the
PAPER and LIVE execution gates remain locked.

## Owner enrollment

- The approved owner ID is a **Privy user DID**, not an Ethereum/Solana wallet address.
- If the DID is not yet known, complete Privy login on a **private staging instance** to read the returned user DID, then pre-provision the correct ID on the server. A failed first authorization must not create an owner.
- Before first owner binding, MIA creates and verifies a database backup. Set `MIA_BACKUP_KEY` in the backend environment for online or production setups. Backup or verification failure aborts owner binding.
- After wallet login, enroll the MIA authenticator in Security Center using the setup code displayed on the server console. Sensitive actions remain blocked until 2FA enrollment is completed.
- Existing data and paper trading remain in their original database. Avoid switching to public passphrase fallback.

## Security limitation requiring sign-off

**Privy's access-token JWT identifies an authenticated user DID, not which login method was used on that occasion.** MIA verifies the JWT signature, issuer, audience and expiry and requires the server-approved owner. That alone is **not independent cryptographic proof of wallet possession for each session**.

Match the Privy Dashboard methods to the approved release policy. MIA's client method selection controls what its sign-in dialog offers. Claims about proof of wallet possession require independently verified attestation. The backend requires the signed session ID on Privy access tokens. The signed-in production identity screen and the full Wallet and Smart Portfolio pages display provider-reported addresses only while the current Privy user matches the authenticated MIA owner. Preview sessions omit the wallet display. Session state and displayed addresses confer no funding or signing permission.

The Connected Accounts card reports verified link status for the matching Privy owner without showing email
addresses or provider identifiers. A linked passkey has no authority over MIA action step-up. Privy performs
the account link itself. Require provider-enforced step-up or a supported server-mediated ceremony before
adding link controls. The restricted hosted identity role cannot enroll or consume MIA TOTP credentials.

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
