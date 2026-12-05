# MIA Google sign-in recovery

Incident reviewed on 2026-12-05 (Asia/Manila). Source baseline: `a8660670eaf9eab51342925f7b19ff4248bdd7c9`,
the wallet-to-Autopilot recovery in PR #163. This package is a draft until its code, configuration and real
owner sign-in evidence are complete. A successful build does not certify trading or MFA.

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
connection errors fail closed. The existing 10-second statement timeout remains unchanged. The 7.1-second
connection-attempt budget is not an end-to-end request SLA and excludes SQL and cleanup.

`x-mia-request-id` is a server-generated opaque correlation ID. Structured `mia.auth` logs contain only the
allowlisted route, fixed stage/outcome/cause, status, attempt and elapsed milliseconds. They omit raw error
messages, SQL, credentials, JWTs, cookies, IP addresses, owner DIDs and account details. The health probe also
reports classified failures without creating a session or asserting that Google OAuth works.

### Atelier V22 owner workspace

PR #142 / `49038ede5904be0d3ec8c898c723a7a5c9d465b2` is already an ancestor of this baseline. Its V22 frame,
four primary destinations and V4 branding are reused through one presentation component, `AtelierFrame`.
The identity-only owner workspace supplies its existing authenticated session and availability views;
the full runtime caller retains its own data hooks and actions.

Never mount the runtime Shell, SSE, trading pages or Joe tools merely to display the frame. The owner
workspace reports data unavailable/unverified and execution locked. No balances, fills, performance,
engine health or REFLEX health are fabricated. Linking remains disabled without server-verified MFA.

## Verification and release checklist

| Layer | Required evidence | Current state |
|---|---|---|
| Incident boundary | Provider 401 redirect rejection and separate MIA state 503 | Reproduced |
| Callback contract | One same-origin callback from different paths/query/fragment; one provider; embedded creation off | Regression failed before fix; focused checks passed after fix |
| Connection recovery | Bounded transient connect-only retry, no transaction replay, permanent failure refusal, cleanup and redaction | Focused checks passed; full gate recorded in handoff |
| Atelier identity scope | Four destinations, V4 frame, responsive layout, session expiry/logout, no non-identity API calls | Implementation complete; integrated browser results recorded in handoff |
| Privy production allowlist | Exact callback accepted by the correct app | Pending dashboard access/configuration |
| Google owner session | Provider completion → MIA owner exchange → refresh → sign-out | Not verified |
| Server-verified MFA | Independent capability evidence, not inferred from Google/Privy login | Not verified; linking/signing stay locked |
| Trading runtime and LIVE | Existing qualification and execution gates | Remain locked; outside this repair |

Before a production release, run the repository gates on the exact candidate: `npm run typecheck`,
`npm test`, `npm run build`, `npm run test:e2e`, `npm run verify:infrastructure`, `npm run scan:secrets`,
and `npm audit --audit-level=high`. Record failures honestly. Independent review is required before
integration into #140; no automatic merge, financial-writer switch or trading qualification follows.

After the Privy setting is applied, verify the original Google initialization no longer reports a rejected
redirect, then complete a real owner sign-in on the canonical domain. Confirm the MIA owner exchange,
cookie-backed refresh, wallet-only scope and sign-out. A valid but different Privy identity must remain
rejected; do not auto-link, transfer or rebind accounts by matching email. OAuth initiation success alone
does not establish account ownership or a completed session.

Use the browser's request status and the gateway's correlation ID to locate a failure. Do not attach an
unredacted HAR, authorization header, callback URL or provider response containing tokens to the PR.

## Rollback

If the candidate causes a regression, return the canonical alias to the last verified identity deployment
(`dpl_2ZD3omdLDXhPNCkh7Np25gEc8HKs` at investigation time), after confirming it remains the correct rollback
target. Revert the scoped code commit instead of restoring the entire historical V22 tree. No schema or
financial-state migration is introduced. Keep the runtime, owner and LIVE gates intact.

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

## Codex continuation

Continue from this branch and inspect the current diff and shared handoff first. Confirm the production
Privy app and exact callback entry through authorized dashboard access. Do not invent a second auth system
or widen preview scopes. Re-run the original provider initialization and authorized owner flow after the
configuration change; update only the evidence actually obtained. Keep PAPER defaults, independent REFLEX,
TESTNET protection parity, exact owner binding, disabled unverified-MFA capabilities and the LIVE lock.
