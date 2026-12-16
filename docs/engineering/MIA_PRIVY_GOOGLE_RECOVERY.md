# MIA Google sign-in recovery

The incident was investigated on 2026-12-05 (Asia/Manila) against PR #163 at
`a8660670eaf9eab51342925f7b19ff4248bdd7c9`. The recovery is reconciled with the shared Atelier shell in
PR #166 at `983461c49edda6c34e9fc64dd96456f766d3dda8`. Hosted owner sign-in requires the provider setting
and release checks below.

## Confirmed root cause and separate backend observation

The Google button in the live Privy modal reproduced **“Something went wrong / Try again later”** before
Google account selection. A diagnostic OAuth initialization request for the same app and return route
received HTTP **401** with **`Redirect URL is not allowed`** from Privy. The requested return URL was:

```text
https://www.miaai.trade/app/wallet
```

Privy's public app configuration reported Google enabled and `https://www.miaai.trade` in allowed domains.
The separate OAuth return-URL allowlist rejected the application's callback. This failure precedes both
Google authentication and MIA's `POST /api/auth/privy/login` owner-session verification. Changing the owner
DID, accepting a Google token directly, or broadening MIA's origin policy would not repair this boundary.

Independently, `GET /api/auth/state` returned a MIA dependency 503 at 17:53 Manila (09:53 UTC), with upstream
service time approximately 3,588 ms. Its next health probe returned 200 with database `ok`, approximately
259 ms upstream; a subsequent state read also returned 200. The code's 3,500 ms PostgreSQL connection timeout
is consistent with the failure timing. The original log omitted its cause, so **Neon cold-start causation
is not proven**. This is a distinct resilience/diagnostics issue, not evidence that Google failed inside MIA.

No credentials, cookies, OAuth codes, state values, tokens, raw connection strings or owner identifiers
belong in this document or in diagnostic logs.

## Repair contract

### OAuth return route

`PrivyShell` uses the installed SDK's `customOAuthRedirectUrl` option to return to the current origin's
`/app/wallet`, regardless of the page, query string or fragment where login begins. Previously the SDK
defaulted to `window.location.href`, so each entry route could require a different allowlist entry.

`/app/wallet` mounts the existing `ProtectedApp` and single `PrivyProvider`; the landing page `/` does not.
Privy retains responsibility for PKCE, state, provider callback parsing and token acquisition. Preserve
the returned query parameters until the SDK consumes them. The MIA exchange still requires an explicit,
unexpired sign-in intent and the existing server owner verification. Signup remains disabled.

### Required Privy configuration — not yet applied

For the same production app ID that `/api/auth/state` supplies, open the
[Privy dashboard](https://dashboard.privy.io/) and choose **Configuration → App settings → Advanced**.
Add this exact **Allowed OAuth redirect URL**, retaining other independently required entries:

```text
https://www.miaai.trade/app/wallet
```

Use HTTPS, no trailing slash, query or wildcard. Keep the existing allowed origin
`https://www.miaai.trade`. Do not empty the redirect list: an empty list removes that restriction.
Production credentials/origins must not be copied into an arbitrary preview.

This application return URL is distinct from the Google Cloud OAuth client's provider callback,
`https://auth.privy.io/api/v1/oauth/callback`. No Google credential or callback change has been justified
by the observed rejection. No new MIA Google callback endpoint is needed.

### Database connection recovery and diagnosis

The identity gateway reuses the same session repository and restricted PostgreSQL role. Its connection
wrapper permits at most two connections, each with the existing 3,500 ms connect timeout, separated by
100 ms. Only an explicitly classified transient connect timeout/reset/temporary DNS failure qualifies.
The failed client must close successfully before a second connection is opened.

Once SQL or session work begins, it is never replayed. In particular, an uncertain COMMIT, login issuance,
logout, audit append or session revocation must not be retried. Credential, TLS, permissions and unknown
connection errors fail closed. The code preserves an acknowledged result if connection cleanup fails and
records that failure separately. The existing 10-second statement timeout applies to SQL. The 7.1-second
connection-attempt budget excludes SQL and cleanup.

`x-mia-request-id` is a server-generated opaque correlation ID. Structured `mia.auth` logs contain only the
allowlisted route, fixed stage/outcome/cause, status, attempt and elapsed milliseconds. They omit raw error
messages, SQL, credentials, JWTs, cookies, IP addresses, owner DIDs and account details. Requests that share
a cached database health sample use the same correlation ID. Rejected origins cannot read or populate that
cache. Database health probes are read-only and `GET /api/auth/health` reports OAuth as untested.

### Atelier V22 owner workspace

PR #142 at `49038ede5904be0d3ec8c898c723a7a5c9d465b2` is an ancestor of this baseline. `ProtectedApp`
uses the same routed Atelier `Shell` for both scopes. The identity-only scope mounts the existing wallet
and account status views and reports limited service availability. The full runtime scope owns the
trading data hooks and actions. Linking requires server-verified MFA.

## Verification and release checklist

| Layer | Required evidence | Current state |
|---|---|---|
| Incident boundary | Provider 401 redirect rejection and separate MIA state 503 | Reproduced |
| Callback contract | One same-origin callback across routes, query strings and fragments with embedded wallet creation off | Covered by `WalletLogin.test.tsx` |
| Connection recovery | Bounded transient connect-only retry, no transaction replay, permanent failure refusal, cleanup and redaction | Covered by `privy-wallet-resilience.test.ts` and `auth-health.test.ts` |
| Atelier identity scope | Four destinations, V4 frame, responsive layout, session expiry and logout with identity-only API use | Verify against the integrated browser suite |
| Privy production allowlist | Exact callback accepted by the correct app | Pending dashboard access/configuration |
| Google owner session | Provider completion → MIA owner exchange → refresh → sign-out | Not verified |
| Server-verified MFA | Independent capability evidence, not inferred from Google/Privy login | Not verified; linking/signing stay locked |
| Trading runtime and LIVE | Existing qualification and execution gates | Remain locked; outside this repair |

Before a production release, run the repository gates on the exact candidate: `npm run typecheck`,
`npm test`, `npm run build`, `npm run test:e2e`, `npm run verify:infrastructure`, `npm run scan:secrets`,
and `npm audit --audit-level=high`. Record the results and independent review in the integration handoff.

After the Privy setting is applied, verify the original Google initialization no longer reports a rejected
redirect, then complete a real owner sign-in on the canonical domain. Confirm the MIA owner exchange,
cookie-backed refresh, wallet-only scope and sign-out. A valid but different Privy identity must remain
rejected; do not auto-link, transfer or rebind accounts by matching email. OAuth initiation success alone
does not establish account ownership or a completed session.

Use the browser's request status and the gateway's correlation ID to locate a failure. Do not attach an
unredacted HAR, authorization header, callback URL or provider response containing tokens to the PR.

## Rollback

Record the canonical identity deployment before promotion. If the candidate causes a regression, validate
that deployment as the rollback target and restore its alias. To roll back the source, revert the scoped
OAuth recovery commit. Keep the runtime, owner and LIVE gates intact.

The exact same-origin OAuth callback entry can remain while rolling back code; removing it recreates the
confirmed Google failure on `/app/wallet`. Remove an entry only when it is no longer legitimately used.
If diagnostics show an authentication or TLS configuration failure, correct that cause; never disable TLS,
owner verification, origin checks or MFA requirements to restore access.

## Primary references

- [Privy: allowed OAuth redirect URLs](https://docs.privy.io/recipes/react/allowed-oauth-redirects)
- [Privy: allowed domains](https://docs.privy.io/recipes/dashboard/allowed-domains)
- [Privy: configure login methods and provider callback](https://docs.privy.io/basics/get-started/dashboard/configure-login-methods)
- [Privy: documented customOAuthRedirectUrl configuration](https://docs.privy.io/recipes/capacitor-oauth)
- Installed `@privy-io/react-auth` 3.52.0 `PrivyClientConfig` and OAuth initialization source, pinned in the lockfile
- [Neon: connection latency and timeouts](https://neon.com/docs/connect/connection-latency)
