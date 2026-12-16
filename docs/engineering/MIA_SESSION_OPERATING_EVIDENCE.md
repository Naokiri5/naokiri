# MIA: connect the dashboard to recorded operations

This enhancement adds a working observation path to the existing Autopilot page. The owner can inspect source responses, scanner progress, protection and session-linked fill receipts through the existing authenticated API. It adds no trading command.

Baseline: PR #166, commit `b4c37dbf8adf1b7eb47eeedf1ad4045231e4d187`. Work is on a separate enhancement branch. Existing PR branches and production are unchanged by this package.

## What the owner sees

The existing Run Session and Close Session controls remain first. A new **What MIA is doing** panel follows them and precedes the lifecycle timeline and research views.

| Section | Data | Meaning |
|---|---|---|
| Sense | Binance HTTP response observation from this process | A response was observed. This does not establish valid market data or executable depth. |
| Think | Persisted scanner checkpoint for the current engine generation | An attempt started, completed, failed or expired. A completed scan does not mean a trade qualified. |
| Think details | Latest stored decision with its original content digest and matching row fields | Historical decision evidence across the owner pipeline. It is not claimed to belong to the selected session. |
| Defend | Existing shared protection presentation | The same expiring protection verdict already used by Autopilot and Joe. |
| Execute | Canonical fill receipts linked to the selected opening authorization | Recent entry and exit records, with quantity, price, fee and links to the existing decision page. |

The four navigation destinations stay Autopilot, Smart Portfolio, Trader Joe and Settings. The original Atelier layout, Brand V4 assets, Joe portrait and existing routes are reused.

![Autopilot displaying source, evaluation, protection and recorded entry and exit receipts](assets/mia-session-operations-desktop.png)

**Actual local PAPER test after a protective exit and session closure.** The recorded entry and exit receipts come from the existing backend and ledger with synthetic market inputs. Provider polling is disabled and the scanner is unverified in this isolated fixture. The image shows the tested interface, not current production status or market performance.

## Frontend, API and data flow

`GET /api/session/paper-spot` already authenticates the owner, sets `Cache-Control: no-store` and reads a coherent database snapshot. This change adds the optional `snapshot.operations` field to that response.

| File | Responsibility |
|---|---|
| `server/src/ops/paperSessionOperations.ts` | Build bounded read-only observations from existing records. |
| `server/src/ops/paperSpotSessionView.ts` | Include those observations in the existing session snapshot and observation clock. |
| `web/src/paperSessionOperations.ts` | Validate the optional response before display. |
| `web/src/paperSessionSnapshot.ts` | Keep invalid optional evidence separate from the valid session and Close observation. |
| `web/src/components/SessionOperations.tsx` | Display the observations and expire source/scanner labels independently. |
| `web/src/pages/AutopilotSession.tsx` | Compose the new panel using the existing request and controls. |

There is no additional polling loop, provider request, financial writer or execution endpoint. The existing hook supplies its request-start monotonic timestamp. A one-shot display timer handles an operational deadline that expires before the next poll.

### TypeScript integration

The page composes the delivered component from its existing session observation. This is the actual integration in `web/src/pages/AutopilotSession.tsx`:

```tsx
{showOperations && (
  <SessionOperations
    snapshot={paper.snapshot}
    requestedAt={paper.requestedAt}
    protection={presentProtection(paper, true)}
  />
)}
```

`showOperations` retains the page's runtime and PAPER capability checks. `requestedAt` is the existing monotonic request-start time; it is not replaced with the time at which the component renders. The component accepts no order-submission callback. The full response types and validator live in `web/src/paperSessionOperations.ts`; the backend producer is `server/src/ops/paperSessionOperations.ts`.

### The receipt link

The existing OMS records `sessionEvidence` on each PAPER entry fill. It contains the session ID, session version and engine fencing epoch. The new view matches all three against the verified opening authorization. It joins exit receipts through the accepted entry's position and trace.

The constant session ID alone is insufficient. A reopened authorization must not inherit earlier receipts, even when both authorizations start at the same clock value. An exit with its entry outside the inspected window is not attributed to the selected authorization.

Receipt checks include the stored audit digest, adjacent predecessor links inside the returned window, the fabric envelope and payload digest, timestamps, canonical PAPER account and venue, order/fill/position identifiers, and exact ledger cash units. These checks describe the returned receipts. Whole-account reconciliation and complete trade-outcome verification remain separate existing functions.

### Bounded reads

- At most 256 audit IDs are inspected from the current tail; only fill-event bodies are loaded.
- A fill-event body is limited to 16 KiB, and a decision report to 256 KiB.
- At most 12 receipts are returned.
- Audit reads use the primary-key range; decision reads use the existing time index; receipt joins use primary keys and the existing ledger-reference index.
- The response reports the inspected window and whether records lie outside it.

“No matching receipt” means no matching receipt was found in that window. It is never presented as zero session trades or a complete history.

## Failure behavior

| Condition | Result |
|---|---|
| Source or scanner deadline passes | Its current label expires without waiting for the next poll. |
| Scanner belongs to an older engine generation | No current scanner claim is displayed. |
| Latest decision is malformed, altered or future-dated | It is unverified; an older record is not substituted. |
| Receipt is malformed, duplicated or inconsistent | No execution claim is made from that window. |
| Optional observation read fails | A fixed, non-sensitive diagnostic is logged; the existing session and Close observation remain available. |
| Optional field is absent or invalid at the client | The panel says operating evidence is unavailable. |
| An unfamiliar decision label matches a JavaScript inherited property | It renders through the plain-text fallback; it cannot select an object or function from the label map. |
| Entire canonical session response is unavailable | Existing session-observation failure behavior remains in force. |
| Identity-only workspace or LIVE selected | No new runtime observation capability is granted. |

The provider registry updates `lastOkAt` for some reachable HTTP errors, including 404. The new display therefore uses `lastResponseAt` and “Last observed response.” It does not call this a successful market-data fetch.

## Run and verify

Use Node >=22.13 and the existing lockfile:

```bash
npm ci
npm test -w server -- test/paper-session-operations.test.ts test/paper-spot-session-view.test.ts test/session-preflight.test.ts
npm test -w web -- src/paperSessionOperations.test.tsx src/paperSessionSnapshot.test.ts src/protectionPresentation.test.ts
npm run typecheck
npm run build
npm test
npm run verify:infrastructure
npm run scan:secrets
npm run test:e2e
```

`e2e/paper-session-actions.spec.ts` exercises the real local owner login, Run, canonical PAPER entry, Close, protection exit and recorded receipt display against Fastify and an isolated SQLite database. Its market input is synthetic and external requests are disabled. This establishes software behavior, not market performance or deployed-runtime qualification.

`e2e/session-operations.spec.ts` checks early source/scanner expiry and missing/malformed optional responses while Close remains available. These targeted display-failure cases use controlled API responses. They complement the real-backend journey.

See the verification entry in `PROJECT_ONE_UNIFIED_MIGRATION.md` section 7a for the completed checks and remaining integration gates.

### Verification record — 2026-12-06, Asia/Manila

These checks cover this enhancement over the exact #166 baseline above, not the combined #140 integration or a hosted deployment.

| Check | Result |
|---|---|
| Workspace typecheck | Passed. |
| Web and server production build | Passed; the existing large-chunk warning remains. |
| Full server suite | 146 files passed, 2 skipped; 2,042 tests passed, 21 skipped. |
| Full web suite | 19 files and 189 tests passed, including four decision-label regression cases. |
| Focused backend observation and session regressions | 4 files and 62 tests passed, included in the full server count. |
| Focused browser journey and observation failures | 3 tests passed: real local Run/entry/Close/protective exit, independent expiry, and optional-response failure. |
| Full browser suite | All 104 passed on the rebuilt candidate after the final decision-label hardening. |
| Infrastructure policy | 19 tests passed and the policy check passed. |
| Security source regressions | 27 tests passed after the final display hardening. |
| Secret scan | Passed with the new source and test files staged. |
| Dependency audit | No moderate, high or critical findings; one existing low-severity transitive `minimatch` finding. Dependencies are unchanged. |
| Independent review | Backend, frontend, accounting linkage, authority boundaries, failure behavior and query plans reviewed; no unresolved blocking finding. |

The local runner used Node 24.22.3 and Chromium 158.0.8127.0. A temporary browser configuration selects the available Chromium executable and an isolated `/tmp` data directory because this environment cannot use the normal browser download and the runtime correctly refuses a world-writable ancestor for its data directory. Browser web security, application storage checks and authentication remained enabled. Temporary dependency/browser installations and runner adaptations are outside the repository and are not application dependencies.

The first full browser run reported 101 passes, one failure waiting for asset-search results, and two dependent navigation cases not run. The unchanged seven-case navigation suite and both subsequent full 104-case runs passed, including the rebuilt candidate after the final display fix. The original failure did not retain a request trace, so its cause remains unconfirmed. No search code, expectations or timeouts were changed to obtain a pass. Subsequent full runs retain failure traces.

Final review separately reproduced a decision-label render failure for `__proto__`, and missing labels for `constructor` and `toString`. The component now checks `Object.hasOwn` before using its display map. The regression cases pass for all three inherited names and an ordinary unfamiliar label.

An independent `git merge-tree` check of #166 `b4c37db` with #140 `3971946` was clean. The enhancement patch also applies cleanly to that combined tree. This is textual compatibility only: the full gate on the combined integration tree remains required before landing in #140. The skipped tests and local synthetic browser journey do not establish PostgreSQL or hosted LIVE qualification.

## What still blocks the proposed autonomous hosted system

This package connects a useful dashboard feature to the current local PAPER runtime. It does not complete PostgreSQL financial cutover, durable hosting, futures accounting, source transport wiring or live venue execution.

| Next package | Concrete result required |
|---|---|
| Authentication integration | Combine #158/#162 owner MFA/passkeys/throttling with #166's validated workspace and connection-failure contract; preserve both sets of tests. |
| F1/F2 financial foundation | Admission and settlement use the same canonical PostgreSQL state; paired replay preserves balances and idempotency; one writer remains authoritative. |
| R1/R2 continuous operation | A durable runner and independently scheduled protection complete recovery and protection within their configured deadlines. |
| Source transport | Real producers feed the existing SYNAPSE path; checkpoints, gaps and snapshot recovery survive restarts. |
| Futures PAPER | LONG/SHORT, funding, collateral, fees, margin and reduce-only behavior work through the canonical risk and OMS path. |
| Release qualification | Current integration head passes the repository gates, hosted tests and required prospective PAPER evidence before any separate LIVE authorization. |

These packages retain their owners and acceptance gates in section 7a. The current Vercel runtime refusal must not be removed to make the dashboard appear operational.

## Copy into Codex for continuation

```text
Continue MIA in Naokiri5/naokiri from the reviewed integration candidate.
Read AGENTS.md, CLAUDE.md, applicable .claude/rules and the shared section 7a register.
Keep all existing PR branches intact. Make additive changes on a separate branch.
Reuse the current Autopilot controls, session observation, decision/risk path, OMS and ledger.
Use MIA_SESSION_OPERATING_EVIDENCE.md to understand the delivered observation feature.
Choose the next incomplete package from the register and respect its file ownership.
Before changing it, reproduce its missing behavior with a focused executable check.
Implement the complete producer -> backend -> API -> dashboard behavior required by that package.
Use actual recorded state; missing, stale or inconsistent evidence must remain explicit.
Do not create a second engine, writer, polling loop or trading authority.
Do not unlock hosted PAPER or LIVE by changing a flag or weakening a release gate.
Verify the exact combined revision with its focused tests, typecheck, build, full applicable
suites, infrastructure checks, secret scan and real-backend browser journey.
Record changed files, exact results, current limitations and integration conflicts in section 7a.
Keep production and existing PRs unchanged until the reviewed release is authorized.
```
