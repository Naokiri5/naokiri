# Project One: MIA AI unified production migration - status report

Date: 2026-12-02. Integration branch: `naokiri/jolly-wozniak-8q7ial` (PR #140). This report records what was
verified, what was changed, and what remains blocked. It certifies nothing that is not listed as verified.

Status vocabulary: IMPLEMENTED AND VERIFIED, IMPLEMENTED BUT NOT CERTIFIED, IN PROGRESS, BLOCKED,
NOT IMPLEMENTED, LOCKED.

## 1. Verdict

**Not release-ready. No production cutover, DNS change, Railway retirement or merge to `main` is authorized
or performed.** This increment repairs the canonical Vercel build, consolidates four finished PRs into #140 and
records the remaining gates. LIVE remains LOCKED. PAPER remains the default.

## 2. Infrastructure inventory (read-only, 2026-12-02)

| Resource | Observed state |
|---|---|
| Vercel `miaai` (canonical) | Root Directory `web`, Node 26.x, no environment variables. Owns `www.miaai.trade` (verified) and `miaai.trade` (307 to www). Every deployment up to `63a1923` was CANCELED by the Ignored Build Step. SSO protection on non-custom-domain deployments. |
| Vercel `naokiri`, `naokiri-server` | Duplicate frontend/backend projects (no env vars, no custom domains). Since 2026-12-03 both skip every build (dashboard `exit 0` plus the repo guard on `VERCEL_PROJECT_ID`); `miaai` is the only deploying project. Not deleted. |
| Railway project `mia-privy-preview` / service `mia-web-api` | Live, runs a maintenance health server only (no BrainOS). Volume `mia-persistent-data` (500 MB) mounted at `/data`, preserved. Holds the custom domain `www.miaai.trade`. Variable names present: MIA_AUTH_MODE, MIA_DATA_DIR, MIA_HOST, MIA_PORT, MIA_PRIVY_APP_ID, MIA_PRIVY_OWNER_ID, MIA_SECURE_COOKIE, NODE_ENV, PORT (values not read). |
| Railway project `mia-guardian-paper-staging` | Present, not inspected further; preserved. |
| Cloudflare DNS | `www.miaai.trade` still targets Railway (per deployment guide; direct DNS resolution was not reachable from this environment). Unchanged. |

## 3. Changes in this increment

| Commit | Change | Status |
|---|---|---|
| `e02e2bf`, `36cab2a` | `web/vercel.json` + `web/api/runtime-gate.mjs`: build both workspaces from the monorepo root, serve `web/dist` with an SPA fallback that never captures `/api`, answer every `/api/*` with an uncacheable `503 runtime_not_certified` (PAPER, LIVE LOCKED). `ignoreCommand` uses the verified docs-only preview helper, replacing the dashboard setting that cancelled every build. Static CSP kept identical to the server's Privy policy (`server/test/vercel-static-csp.test.ts`). `scripts/vercel-config.test.mjs` runs in `npm run verify:infrastructure`. | IMPLEMENTED AND VERIFIED (preview) |
| merges `7ee3a4e`, `155f74b`, `08d3970`, `a8cda3d` | PRs #142, #127, #111, #88 integrated (see register). | IMPLEMENTED AND VERIFIED (section 6) |
| locator follow-up | Soak telemetry browser test updated to the `Trading session` region name introduced by #142 (semantic merge conflict; locator only, assertions unchanged). | IMPLEMENTED AND VERIFIED |
| Codex stacked PRs #145, #146 | Bounded DEEP order-flow research (#145, research-only, no authority) and P0 100-worker task integrity, grouped QCI v4 and fenced REFLEX freshness (#146) merged into #140. Both failed CI only on a WAL-reopen paper-flow fixture whose direct evidence commit exceeded the 250 ms QCI budget on a loaded runner; the fixture now re-commits fresh evidence like production (budget unchanged). Independent reviews: #145 security, no critical/high; #146 trading-risk, no critical/high, one medium fixed (capacity outcomes no longer quarantine healthy workers). Open low items: order-flow sample usually displays as unavailable (3 s validity vs one DEEP sample per symbol about every 15 min); 256-cell cap counts unpublished edge seconds; liquidity condition workers count as predictive support; consensus freshness checks quote/book age but not candle age; a persistently late protection pass keeps entries blocked. | IMPLEMENTED AND VERIFIED (section 6) |

Live preview evidence for `36cab2a` (deployment `dpl_D11CjvJ3yZDLAZXsUJkZKK2QBPnK`, state READY):
`/api/auth/state` returned 503 `runtime_not_certified` with `no-store` and the exact commit SHA; `/autopilot`
returned the MIA shell (200); a missing `/assets/*` returned 404; every response carried the CSP, `nosniff`,
`X-Frame-Options: DENY`, `no-referrer` and HSTS. This is the first successful `miaai` build for this branch.
It is an inert placeholder: sign-in, portfolio and Autopilot are unavailable on Vercel by design.

## 4. PR reconciliation register (108 open PRs, against #140)

| Classification | PRs |
|---|---|
| MERGED | #144, #139 (via #137) |
| ALREADY INCORPORATED (close as incorporated) | #137, #135, #134, #132, #130, #129, #128, #136, #131, #118, #119, #121, #6 |
| READY FOR MERGE -> integrated into #140 in this increment | #142, #127, #111, #88 |
| NEEDS REPAIR (rebase onto #140; append-only migration renumbering where noted) | #126, #123, #124, #125, #117, #114, #109 (migration), #106 (migration, OMS), #112, #113, #110 (2 tests fail against QCI evidence verification) |
| BLOCKED (retired or non-Vercel hosting) | #138 (adds railway.json, Dockerfile and a commit retiring Vercel; its landing commit `e4cc0f6` could be cherry-picked alone if the owner prefers V5 over the integrated Brand V4), #116 (Dockerfile, docker-compose, container CI) |
| SUPERSEDED | #141 (Railway deploy), #120 (old audit docs), #61, #58, #79, #21, #19, #15, #14, #8, #28, #26, #27, and the old unified/Omega/Guardian/Nexus stacks #18, #22-25, #29-37, #39-41, #43-48, #50-53, #55-57, #59, #62-76, #80-87, #89-95, #97-98, #100-101 |

No PR was closed or commented on. Closing incorporated/superseded PRs is an owner action.

## 5. Capability status

| Capability | Status | Evidence / root cause |
|---|---|---|
| Canonical Vercel build of exact commit | IMPLEMENTED AND VERIFIED (preview) | Section 3. Production promotion not performed. |
| Vercel API backend | BLOCKED | `server/src/config.ts` refuses serverless by design: SQLite WAL, process timers, single-host leases, in-memory SSE. |
| PostgreSQL financial storage | IN PROGRESS | Rehearsal modules exist (`ops/postgres*`, `portfolio/postgresAllocation.ts`, `postgresReconciliation.ts`, `exec/postgresIncidents.ts`); OMS, ledger and risk policy remain SQLite-only (F6.01 inventory, gaps F6.02-F6.05). No approved hosted PostgreSQL target is provisioned. |
| Durable BrainOS execution (no open browser) | BLOCKED | Lanes are `setInterval` in `bot/bot.ts`; `PostgresLaneCheckpoints` exists but no bounded invocation route. Hosting feasibility (guide, 2026-11-30): Hobby Workflow event quota and Schedules cadence cannot sustain 15 s protection; Daemons need plan/quota confirmation. Owner decision required; no purchase made. |
| Independent REFLEX protection on Vercel | BLOCKED | Same root cause as above. |
| Privy wallet authentication | IMPLEMENTED BUT NOT CERTIFIED on Vercel | Code unchanged and preserved; CSP mirrored on the static host. Owner DID binding lives in the Railway `/data` database; no migration performed. Privy Dashboard origin for `https://www.miaai.trade` not changed. |
| Data migration from Railway `/data` | BLOCKED | Requires a verified encrypted snapshot via the existing backup tool (`MIA_BACKUP_KEY` not confirmed set) and an approved PostgreSQL target. Volume preserved. |
| Cloudflare DNS to Vercel | NOT IMPLEMENTED (by policy) | Requires a certified candidate and owner cutover approval. |
| 7-14 day unattended PAPER soak | NOT IMPLEMENTED | Cannot start before durable runtime and protection exist. Never simulated. |
| LIVE trading, withdrawals, wallet signing | LOCKED | Unchanged. |

## 6. Verification

Commands run on `36cab2a`: `npm ci`, `npm run typecheck` (pass), `npm run build` (pass),
`npm test` (server 1776 passed / 11 skipped; web 70 passed), `npm run verify:infrastructure` (pass),
`npm run scan:secrets` (clean). Independent security review of the Vercel slice: no critical/high findings;
all five recommendations applied.

Integrated head (four PR merges, the locator fix and the owner's `4bfce4d` merged without force):
`npm run typecheck` (pass), `npm test` (server 1803 passed / 11 skipped; web 87 passed), `npm run build` (pass),
`npm run verify:infrastructure` (pass), `npm run scan:secrets` (clean, 591 files), `npm run test:e2e` equivalent
(`playwright test -c e2e/playwright.config.ts`: 76 passed). The first integrated run failed one browser test because
#142 renamed the Autopilot region; it was fixed rather than skipped. `npm audit --audit-level=high`: 0 vulnerabilities.

## 7. Next slices (in order)

1. PostgreSQL OMS/ledger/risk-policy port behind the shared account-row lock and lease fence (F6.02-F6.05),
   SQLite remains default; paired SQLite/PG replay equality, partial/rejected fill, retry and idempotency tests.
2. Bounded-invocation lane runner. Done in-process: `runBoundedTick` (see DEPLOYMENT_GUIDE, P1 increment).
   Remaining: durable cross-process invocation identity bound to the owner session, then an authenticated,
   idempotent trigger via `PostgresLeases` + `PostgresLaneCheckpoints` with protection scheduled independently.
3. Serverless API split against PostgreSQL with resumable event cursor replacing in-memory SSE.
4. Hosted rehearsal (owner-approved PostgreSQL), data import and semantic reconciliation, Privy origin,
   then the unattended PAPER soak, then an owner-approved cutover.

## 7a. Claude / Codex engineering handoff

Single shared register for both coding agents. Update this section in the same commit as the work.
Last updated at integration head `8adae56` (branch `naokiri/jolly-wozniak-8q7ial`, PR #140).

**Trader Joe PAPER review (Codex, 2026-12-16, stacked on #180 at `947ab7b`, HOLD).**

Claude handoff — keep the existing Claude chat, Academy, provider registry and free Vercel research tick.
This change adds one optional action to the full Trader Joe page on the persistent Fastify engine.
The identity-only Vercel deployment cannot run this action. Keep it out of the scheduler, scans,
worker votes, risk gate and financial writer. No authority, dependency, schema or hosting changes.

- The owner explicitly requests `POST /api/joe/paper-review` with `{"confirm":true}`. Joe's limiter,
  session, origin and CSRF checks apply. GET only advertises the action when eligible. No chat prompt
  or model override is accepted. The assistant providers are excluded from shell feed counts.
- A query-only snapshot counts at most 20 decisions from the last 24 hours after the last control
  change. Only nine integer counts leave MIA. Risk checks overlap decisions. No instruments, prices,
  positions, account details, raw reports, instructions from users or Claude history are forwarded.
  Treat commentary as unverified. The local portion is authoritative for the counts, never for fills.
- `providers/openai.ts` uses the existing bounded HTTPS transport. One request at most, 160 output
  tokens, no tools, no retries, storage disabled in the request. One concurrent call per process.
  Identical counts in the same control period reuse the last explanation for 15 minutes. A changed
  sample during another review gets local facts. No cross-process cache. Quotas share the SQLite
  reservation logic with Anthropic, with independent keys and unchanged Anthropic record format.
  Failed dispatches consume reservations. Exhaustion or outage leaves a local summary.
- For a pilot after review, configure a dedicated server-side `OPENAI_API_KEY` in the engine secret
  store, `MIA_OPENAI_DAILY_REQUEST_LIMIT=5`, `MIA_OPENAI_TOTAL_REQUEST_LIMIT=100`, and
  `MIA_OPENAI_STOP_AT` as a future UTC instant before grant expiration, for example
  `2027-01-04T00:00:00Z`. Restart the engine. Missing or invalid settings disable the feature.
  These are attempt limits per persistent database. Configure the provider project spend limit
  separately. Check Connections for process dispatches and reported tokens. To disable, set either
  cap to zero and restart. Preserve existing control and budget records.
- Verify with `npm test -w server -- test/joe-paper-review.test.ts test/anthropic.test.ts test/env-schema.test.ts`,
  the web chatHistory tests and `e2e/trader-joe-recovery.spec.ts`. The review caught pause and late-response
  cases. Both now have regression tests. Rerun the full gate on the combined revision before landing.
  Model access and billing remain unverified. No real provider call is part of offline QA.

Provider contract checked 2026-12-16 06:03 UTC in [model documentation](https://developers.openai.com/api/docs/models/gpt-6-luna)
and the [Responses reference](https://developers.openai.com/api/reference/resources/responses/methods/create/).
Uses `gpt-6-luna`, `reasoning.effort=none`, `store=false` and `max_output_tokens`.

**Research integration review (Codex, 2026-12-16, stacked on #179 at `9c48cb4`, HOLD).**
The identity-only runtime summary reuses each mind's readiness label. A stored snapshot can contain two
unavailable providers. The browser regression covers mixed, unavailable, stale and empty responses with
execution locked. The existing PG16 evidence inventory now requires the four store cases and a scheduled
tick through PostgreSQL to the owner read. Provider data and identity are simulated. The test service
needs permission to create disposable databases on its isolated loopback cluster. No production data,
new scheduler, trading authority or additional runtime is involved.

Keep #140's API and provider changes separate from this review. Its Vercel fallback alone would omit
the owner and research routes. Reconcile both branches before any integration and run the complete
gate on the combined revision. Require `npm run test:pg16` with all 43 named assertions, the wallet
browser tests and the normal build and QA checks. Hosted delivery, provider availability and the real
owner session still need separate evidence. PAPER stays the default and LIVE stays locked.

**MIA and BrainOS performance (Codex, 2026-12-13, isolated on #177 at `9916fb6`, HOLD).**
The [benchmark report](MIA_BRAINOS_PERFORMANCE.md) covers indicators, trade bars, volume assessment,
discovery, research, QA evidence and dashboard startup. Seven offline workloads reproduced the original
results at 2.47× speed. Independent review identified a stale strategy-list risk. The optional list
precondition now rejects conflicts before step-up and inside the write transaction. Owner authentication,
PAPER controls, LIVE lock and financial writer remain in place. No schema or dependency change.
The original #177 and #140 heads already conflict in the root package files and AutopilotSession.
A local integration rehearsal retained both package additions, the restricted identity view and #140's
accessible names. Two wallet-only tests need the longer DEEP button label on that mixed tree.
Keep this work isolated until the merged revision passes the full review and verification protocol.

**#140 review follow-up (Codex):** Academy and Trader Joe pass retrieved text and metadata in
bounded, untrusted document blocks. Trader Joe explains the Risk Center pause action and cannot
change execution controls. The owner keeps the existing pause and emergency options. PAPER
allocation recovery stores an opaque request ID in the browser. The existing authenticated writer
and audit log determine whether that request booked or was cancelled, including after a lost reply.
F2 must preserve these cancellation audit records and enforce them in the PostgreSQL writer
transaction before cutover. An imported cancelled request must remain ineligible to book.

**Integrated into #140 and verified at `8adae56`:** Vercel inert build + fail-closed `/api` gate; PRs #142, #127,
#111, #88, #145, #146 (the owner directed merging the stacked Codex PRs, so #140 is no longer
stabilization-only); QCI capacity-quarantine fix; in-process bounded lane tick (`runBoundedTick`,
explicit `attachBoundedRuntime`). Full local gate on `8adae56`: typecheck, build, server 1860 passed /
14 skipped, web 89, three shuffled P0 runs, browser 76, infrastructure, secret scan, audit 0.

**BRAINOS-SMC-V1 (Codex, stacked increment, 2026-12-05):** the owner supplied 17 PDF specifications and an
illustrative six-stage HTML. See the [SMC traceability/disposition](BRAINOS_SPEC_TRACEABILITY.md#brainos-smc-v1--smart-money-concepts-research-integration).
The package is scoped to existing DEEP background research and authenticated telemetry, not a second decision engine,
OMS, worker, financial writer, database migration or promotion gate. F1/F2/R1/R2 remain Claude-owned. #156 and #157
share research files: test-merge and preserve their ingress/forecast/protection guards at integration. SMC persistence,
qualified execution, TESTNET funding and LIVE certification remain blocked on the existing prerequisites.

**Working rules for both agents**
- Never push to another agent's branch. Codex works on its own branches stacked on
  `naokiri/jolly-wozniak-8q7ial` and opens stacked draft PRs (as #145/#146 did). Claude integrates a
  stacked PR into #140 only after an independent review and the full gate pass on the merged head.
- No force-push, no history rewrite, no merge to `main` without explicit owner approval.
- One owner per file group (below). To change a file owned by the other agent, record the request
  here first. Migrations are append-only; claim the next schema version here before writing one.
- Exactly one authoritative financial writer at any time. No PG financial writes on the runtime path
  until the single-writer switch, paired replay tests and owner approval exist.

**BrainOS web research skill:** `AGENTS.md` and `CLAUDE.md` load the same
[repository skill](../../.claude/skills/brainos-web-research/SKILL.md) for each coding task. Firecrawl supports
public-source digests. Browser Use supports requested public-site extraction. Both workflows produce research evidence
and use approved tools when the task needs live web data.

**BrainOS quant reference skill**

Both agents load the same [coding skill](../../.claude/skills/brainos-quant-references/SKILL.md). Its
[catalog](../../.claude/skills/brainos-quant-references/references/quant-projects.md) maps 20 pinned upstream projects
to the existing BrainOS owners for research, market data, replay and PAPER execution review.
See [PR #175](https://github.com/Naokiri5/naokiri/pull/175) for the independent review and exact-commit verification.

**Academy strategy comparison**

Codex extends the existing Academy research endpoint and UI. Each comparison shares one closed Binance candle series,
chronological test windows and cost assumptions. A single `research_experiments` transaction saves the report and its
candidate trials. The existing qualification and PAPER execution paths keep their authority.

**Track 1 independent protection dispatch rehearsal (R2/V1, Codex follow-on to #157 at
`b15bf37`):** the shared-file scope is the existing `ops/postgresLaneTick.ts` transport and its
PG16 evidence. One protection-only invocation shares the same group scheduling, attempt claim,
runner fence, and completion as the combined tick. A separate PostgreSQL connection can finish that
attempt while the combined tick awaits its book executor. The full tick still needs its own current
protection completion before entries. Lost claim acknowledgement stays quarantined until a new fence.
Claude retains the runner, financial writer, and hosted scheduling packages. A parked book executor
with free database locks establishes transport progress. Process isolation, contention deadlines,
fresh executable liquidity, and hosted protection remain release requirements.

**Roadmap #7, #45 and #96 (Codex V1, #169):** a PostgreSQL 16 rehearsal now sends a
triggered PAPER stop through the existing protection-only dispatch and canonical exit
settlement while book refresh is parked. It verifies one protective fill, exact ledger
effects, stop cancellation and reconciliation before releasing the combined tick. The
test uses synthetic executable book data and isolated connections. Hosted market
ingestion, protection deadlines and the canonical writer cutover remain release gates.

**Track 1 protection under financial contention (Codex V1, #169):** an independent connection
holds the PAPER position row until the database clock passes the protection lease expiry. The
old attempt rolls back despite executable book pricing and loses settlement and dispatch authority.
The successor records exactly one reconciled stop and completes a new protection checkpoint.
This verifies takeover after the lock clears. Measuring a hosted deadline during contention still
requires an approved runner and shared database test.

**Foundation lock deadline verification (Codex V1, #169):** a separate PostgreSQL 16 test
holds the actual PAPER position row through a fixture-configured `lock_timeout`. The failed
checkpoint prevents new entry dispatch and leaves orders, fills, cash, and protection intact.
After the lock is released, an independent pass completes one reconciled stop under the same
lease generation. Duplicate delivery leaves financial state unchanged. Hosted protection
still requires deployment-specific lock and scheduling budgets.

The SYNAPSE dispatcher tests now use the canonical PAPER fill builder. This keeps the
non-market sequence, priority, and retry assertions valid when #161's strict fill-event
contract is combined with #157's dispatcher.

| Package | Owner | Scope / files | Status |
|---|---|---|---|
| R1 Restart-safe runner identity | Claude (after F1/F2: a serverless process model needs shared transactional storage) | `bot/bot.ts`, `ops/lease*.ts`, `ops/laneCheckpoint*.ts`, takeover/recovery in `ops/durableSession.ts`: bind a durable runner identity to the owner session so a new process per tick does not start a new lease generation that suspends the session. | NOT STARTED (next) |
| R2 Durable tick dispatch | Claude | `ops/postgresLaneCheckpoint.ts`, `ops/postgresLease.ts`: drive `runBoundedTick` from the existing PG dispatch intents. | PARTIAL: #157 contains the PostgreSQL lane transport. Domain wiring and independently scheduled protection depend on the shared writer and restart-safe runner. |
| REFORGE X stabilization | Codex | PR #147. Shared-file scope covers queued approval limits in `exec/oms.ts`, fill reconciliation in `portfolio/` and integrity classification in `bot/bot.ts`. The acceptance cases for RFX-01 through RFX-04 are in the [BrainOS traceability tracker](BRAINOS_SPEC_TRACEABILITY.md#reforge-x-stabilization). | INTEGRATED into #140 (`0af9796`, Claude review + full gate) |
| F1 PostgreSQL financial port (F6.02-F6.05) | Claude (reassigned by the owner) | `exec/oms.ts`, `exec/paperOrders.ts`, `exec/fillEvents.ts`, `portfolio/ledger.ts`, `portfolio/calendar.ts`, `core/audit.ts`, `risk/policy.ts`, `db/db.ts`, new PG repositories behind shared domain contracts; SQLite stays default. | IN PROGRESS: exit (increment 1) and entry settlement under the ledger lock (increment 2) ported for rehearsal with paired tests; recorded entry rejections (DB05) and the owner approval lifecycle (increment 3) portfolio marks (increment 4) and risk-policy persistence (PH05) done; atomic bundles (PH04) and the exit with its incident latch in one transaction done (2026-12-11); risk gate/admission on PG state open |
| F2 Single-writer switch + paired replay | Claude (reassigned by the owner) | Durable backend flag; paired SQLite/PG replay equality incl. partial/rejected fills, retries, idempotency, lost commit ack. | STARTED: `MIA_FINANCIAL_WRITER` switch point accepts only `sqlite` (owner decision 2026-12-11: keep SQLite); one paired replay lifecycle passes. Runtime wiring, hosted database and the owner's switch decision open |
| V1 Adversarial verification | Codex | Independent review and fault injection of F1/F2 and R1/R2 (do not reimplement them); findings recorded here. | PARTIAL: paired F1 owner approval rollback, lost-COMMIT-ack and pre-existing execution evidence tests in rehearsal; actual PG16 independent-connection fault lifecycle, admission/reconciliation, F2/R1/R2 remain open |
| V1 bounded protection report | Codex | Shared-file scope in `bot/bot.ts`. Verify the protection heartbeat and the same lease generation at the end of a bounded invocation. Exact P0 regressions exercise lease replacement and heartbeat expiry while lanes run. | IMPLEMENTED (stacked review) |
| P2 Privy session rehearsal | Codex | Share the existing Privy verifier and test sign-in, expiry and logout against canonical PostgreSQL rehearsal settings and sessions. | Rehearsal only. Vercel serves the wallet interface and its API remains gated. |

**V22 allocation recovery check (Codex V1, #170 from `95a2718`):** the SQLite owner cancellation
is an audit receipt. The PostgreSQL allocation rehearsal must consult the same receipt under
its incumbent ledger and audit locks before replaying or applying an imported request. Scoped
file claim for this package is `portfolio/postgresAllocation.ts` and its independent-connection
verification. Claude retains the F1/F2 port and the writer switch. No PostgreSQL path is promoted.

**QUANTUM NEXUS P0 (Codex V1, base `94dd29e`, stacked draft):** nine briefs mapped in
[traceability](BRAINOS_SPEC_TRACEABILITY.md#quantum-nexus-p0--foundation-synapse-and-chronosreflex).
Extends real PG exit contention assertions, existing NEXUS fill contracts, provider evidence truth
and prospective PAPER qualification. No financial writer or scheduler ownership changes, new migration,
parallel fabric, production credential, or hosting cutover. #156 and #157 remain related dependencies.
Do not merge this stack without independent review and the full merged-head gate; withheld later
phases remain blocked by the actual prospective PAPER window and canonical release controls.

**Feature boundary and QHEF observation integrity (Codex, stacked on #161 at `2446c37`):**
`codex/feature-bus-qhef-integrity` owns the narrow changes to `market/fabric.ts`,
`core/latency.ts`, `qhef/qhef.ts` and the existing QHEF panels. Contradictory closed-candle
overlaps latch the existing entry-quality veto; retained candles are detached from provider
objects. The single latency ring now exposes current-cohort timestamps and percentiles;
paused/failed/reset dashboard reads cannot retain a current green verdict. See
[scope, contract, acceptance tests and rollback](FEATURE_BOUNDARY_QHEF_INTEGRITY.md).
This extends #127's telemetry rather than importing either incompatible historical 97-slot
projection. It adds no health-score trading authority, automatic liquidation, learning writer,
SAB runtime, schema or dependency. F1/F2, R1/R2, #156/#157 and the parent #161 stack keep their
existing ownership and prerequisites. Independent market/risk and QHEF reviews closed the
mixed-invalid-batch quarantine and backwards-read-clock findings; neither reviewer has a
remaining HIGH/MEDIUM blocker in the reviewed scope. UI review also closed cross-panel reset
invalidation and required the server's coverage verdict before an aggregate pass. Dedicated
backend regressions passed (25 candle cases; 13 QHEF cases), including fail-before evidence.
Full exact-revision results belong in the stacked PR; HOLD for integration until the combined
head and parent prerequisites pass. PAPER protections and LIVE locks remain.

**Math50 formula evidence (Codex, stacked on #172 at `1e62cdb`):**
`codex/math50-chart-evidence` extends the existing FeatureEngine, instrument API, chart
analyzer, BrainOS cognitive registry and DITAS projections. Both spot charts read the
same bounded F02 history from closed candles. F17 markers and swing structure require
five admitted receipts in that chart observation. F18 uses the canonical Wilder ATR14
and a fixed 20-bar research lookback, with the full input prefix available by the cutoff.
DITAS captures the original F02 signal-frame values and pinned manifest before QCI.
Its read projection verifies the committed outputs and recorded receipt cutoff. A full
replay of evicted seed bars still requires durable source history or a checkpoint.

The 50 catalog rows describe source ownership, dependencies and versions. DEEP reads
F31 mark-index premium and the observed funding schedule from the existing Binance
request, with distinct source expiry. Academy reports F48 with fractional tail
mass over retained simulated trades. DITAS reports F49 as verified multiclass Brier
divided by two alongside the original score. Run the exact child and combined parent
revisions through CI and independent review before integration.

F45 and F46 require a frozen causal cohort and verified cost and execution evidence.
Comparable OI histories, realized perpetual funding, and complete FAST observation
windows remain provider prerequisites. Existing DEFEND, OMS and financial stores
retain execution authority, conditional on their documented gates. F1/F2 and R1/R2
retain the ownership documented above.

**CORTEX-02 perception (Codex, dependent on #161 at `ea9e9f2`):** `codex/cortex-02-perception` adds an owner-only
historical evidence view in QCI, using the existing committed record and DITAS frozen snapshot verifier.
The [traceability entry](BRAINOS_SPEC_TRACEABILITY.md#cortex-02--qci-perception-evidence) defines the scope and gates.
The package adds P0 coverage in the existing lifecycle. Review the stacked draft against #161 before integration.
DITAS recall, calibrated reasoning and REFLECT learning remain separate packages.

**CORTEX-03 automatic recall (Codex, extending related PR #164 at `5348053`):** claims
`ditas/recall.ts`, `ditas/memoryEvidence.ts`, bounded capture in `ditas/memory.ts`, the existing
`qci/perception.ts` projection, focused tests and QA/traceability documentation. Existing scanner
proposal capture will persist verified prior PAPER outcome references at its original cutoff.
No new worker, schema, financial writer, risk permission, scheduler or deployment. F1/F2 and R1/R2
remain with their owners. Implementation/review and exact-revision gates are in progress; HOLD.

Implementation uses the existing automatic scanner and immutable decision snapshots. The two new
test suites exercise canonical PAPER settlement/linking, later scanner capture, restart, cutoff,
corruption, deterministic boundary ties and payload limits. The integrated focused run passed
39 assertions, including perception and P0 inventory validation; the existing memory/authority
review also passed. Independent review corrected regime binding and preserved the required QCI
hash verifier, and reduced source payload processing to 1 MiB per capture. A synthetic corpus of
100 snapshots (24.28 MB) produced 20 complete proposal transactions at median 15.34 ms, p95 18.76 ms,
maximum 19.01 ms; each returned four compact episodes and explicit budget exclusions. These are
local measurements, not a hosted REFLEX or trading-performance certificate. No dependencies or
migrations changed; high-severity audit passed with one existing low `minimatch` advisory.
Full exact-revision, current-#140 compatibility and GitHub check results belong in the PR before
integration. Keep the draft unmerged while those or its prerequisite stack remain incomplete.

**CORTEX website evidence and PAPER cohort verification (Codex, extending #161 from `64c1ee3`):**
the owner decision detail reuses QCI's verified perception reader. One panel in the existing
consensus detail presents the original cutoff, regime, coverage, dissent and captured PAPER
outcomes. The staged PAPER verifier checks entry fill evidence against the verified opening
mandate before counting a closed position. See the [traceability entry](BRAINOS_SPEC_TRACEABILITY.md#website-evidence-and-paper-cohort-scope)
and #161 for evidence and rollback. Claude retains the F1/F2 financial writer and R1/R2 runtime packages.

**CORTEX observed forecast and review evidence (Codex, extending #161 from `e888083`):** scanner
and QCI own the pre-commit quote evidence. DITAS owns the original DEEP model input, claim,
settlement and closed-PAPER review checks. The existing bot research lane and verifier are the
runtime integration points. Independent engineering assignments cover scanner/memory, forecast
settlement, trade-review decoding and risk review. The team leaves the Claude foundation/runtime
package ownership in place. See the [CORTEX traceability entry](BRAINOS_SPEC_TRACEABILITY.md#cortex-observed-forecast-and-review-evidence)
for verified boundaries, operational holds and the overlapping #157/#162 work.

**Provider usage integration (Codex, extending #161 from `a164ad7`):** the existing provider
transport records outbound dispatches and the Connections Hub displays process observations.
Trader Joe and Academy share an optional Anthropic request admission cap in the existing
persistent SQLite settings store. Binance spot kline decoding sends malformed source values
through the canonical market integrity veto. See [Provider usage and candle integrity](BRAINOS_SPEC_TRACEABILITY.md#provider-usage-and-candle-integrity).

**V22 historical market data and PAPER verification (Codex V1, #161 from `58b269b`):** Strategy Lab
pages history through the existing Binance Spot decoder with a fixed close cutoff. Missing numeric
fields fail validation, observed zeros are preserved, and adjacent pages must be continuous.
Academy uses the store-only label when the provider fails or supplies no usable candles. The existing
real-book test uses the owner-authorized PAPER session and current engine fence. Its offline
counterpart runs the same admission, fill, protection, close and reconciliation with mocked depth.
The public-provider test remains opt-in. This work grants no execution authority to FAST, DEEP or Joe.

**PAPER observation mandate boundary (Codex, extending #161 from `d3b299c`):** the existing
collector, owner telemetry and staged verifier apply the same observation interval. Expired
mandates stop contributing samples even if the runtime is still draining. In-window unhealthy
samples remain visible. The regression exercises a completed encrypted snapshot through the
existing verifier. See [PAPER observation mandate boundary](BRAINOS_SPEC_TRACEABILITY.md#paper-observation-mandate-boundary).

**Track 1 PAPER receipt recovery (Codex V1, #161):** sync the candidate with the #140 PostgreSQL
admission rehearsal. The existing PG16 evidence gate now requires recovery of the committed entry
receipt after both a partial and a final exit on a separate connection. The test preserves the
original debit, fill, stop lifecycle, journal, and exact cash across retries. It injects the lost
acknowledgement after the database commits; protected execution and writer cutover remain R2/F2 work.

**Track 1 entry COMMIT interruption (Codex V1, #161):** a deferred constraint in the isolated
PG16 fixture holds the real server-side COMMIT after the PAPER entry stages its records. The
test observes the database lock, terminates the blocked backend and verifies the rollback from
another connection. A qualified retry on a fresh connection settles one entry and stop.
Subsequent delivery returns the committed receipt without repricing. This exercises the
rehearsal adapter and leaves the canonical writer cutover with F2.

**Foundation source and evidence integrity (Codex, extending #161 from `7044900`):** the existing
Binance aggregate-trade adapter validates row identity and values, discards conflicting same-ID rows
and refuses redirects. Scanner workers, BrainOS capability reporting and API consumers share
print eligibility based on source event time, local receipt and the existing retention window.
The fabric catalog reports which records have real producers. Worker reliability uses the canonical
task policy for predictive measurements and discounts. These changes preserve the existing QCI
veto and financial authority boundaries. The hosted PAPER release remains gated on F1, F2, R1 and R2.

**Original REFLECT policy (B12, Codex, #161 from `da8cbb5`):** the canonical proposal snapshot captures
the candidate's exact strategy-version regime policy before QCI. Per-trade REFLECT verifies the
recorded scope and hash before assessing suitability. Legacy or unverifiable evidence stays unassessed.
The existing coverage list skips per-trade reflection work. Decision and outcome hashes keep their
existing formats, and REFLECT remains advisory.

The Privy rehearsal requires an explicitly bound owner, writes the session with its audit record in one transaction,
and checks the signed proof's expiry again at the database clock. Each session is scoped to its Privy app and owner
binding. The PostgreSQL store uses a different hash input from SQLite so imported cookies cannot open a session.

| P2 Privy session rehearsal | Codex | Share the existing Privy verifier and test sign-in, expiry, throttling and logout against canonical PostgreSQL rehearsal settings and sessions. | #153 integrated. Follow-up implements durable login throttling. Vercel serves the wallet interface and its API remains gated. |
| Atelier V22 dashboard restoration | Codex | Starts at deployed wallet recovery `a866067` (#163), which already contains the #142 merge. Use the shared Atelier shell for verified owner sessions. Keep BrainOS requests scoped to the runtime and surface existing auth health, security checks, and release evidence in Guardian. | IMPLEMENTED (production-line review) |
| Atelier operating readiness | Codex | Starts at `983461c` (#166). `web/src/pages/Trading.tsx`, `web/src/pages/AutopilotSession.tsx` and `web/src/status.ts` consolidate unavailable wallet-only panels into session readiness and show completed scan/protection times from the existing shell in full-runtime PAPER. `e2e/autopilot-operations.spec.ts` covers capability isolation and failed status refresh. | TESTED (workspace typecheck, 134 web unit and 11 focused browser cases passed) |
| Session operating evidence | Codex | Separate `codex/mia-session-evidence-enhancement` branch from #166 `b4c37db`; read-only `ops/paperSessionOperations.ts` and the existing PAPER session response, frontend validation/presentation, backend and real owner-journey browser checks. Reads existing provider observations, generation-bound lane checkpoints, decision commitments and session-bound fill receipts. No financial writer, auth, execution gate, schema or existing PR changes. | IMPLEMENTED AND VERIFIED LOCALLY (2026-12-06 Asia/Manila): typecheck/build; server 2,042 passed / 21 skipped; web 189; final browser 104; infrastructure 19; source security 27; secret scan. [Implementation, screenshot and verification record](MIA_SESSION_OPERATING_EVIDENCE.md). Full gate on the combined #140 head and hosted qualification remain open. |

**Session operating evidence (Codex, separate branch from #166 `b4c37db`):** the new panel reuses the
canonical owner observation and exposes bounded receipt evidence for the exact opening authorization.
Source and scanner deadlines expire independently; optional observation failures retain the existing
session and Close observation. Independent architecture, data, accounting-linkage, security, UI and
query-bound review found no unresolved blocker. Final review reproduced and fixed an inherited-property
decision-label render failure with four client regressions. The first full browser run had one unexplained
search-result failure; the unchanged navigation suite and two later full browser runs passed. No search
expectation or timeout was weakened. A read-only merge-tree/patch check against #140 `3971946` was clean;
the full gate on that combined tree has not run. The linked guide records the test environment and limits.

**Autopilot current PAPER session (Codex, #166 from `66d86a8`):** the existing owner session response adds
a query-only observation of the current Binance spot mandate, generation, entry checks, protection,
account reconciliation and durable lifecycle events. The existing OMS inspection receives one as-of
clock and reports the expiry of its quote and book evidence. This shared-file change is scoped to
inspection. Protection and Run readiness expire independently of the recorded lifecycle and eligible Close.
An owner API regression exercises one real simulated authorization, duplicate Run and Close requests, and
the existing protection lane completing reconciliation. The account activity feed retains its account scope.
Candidate and outcome attribution to this session needs durable links for each event.

**Dashboard observations and owner journey (Codex, #166 from `44bcddf`):** Overview,
Decision and DITAS validate the existing account, freshness and control responses before
displaying a value or status. A Chromium test uses the existing confirmed Run and Close paths
against isolated Fastify and SQLite. Synthetic Binance inputs exercise the canonical OMS stop,
reconciliation and DITAS settlement without injecting browser API responses. Auth integration
with #158 and hosted run qualification remain release gates.

**V22 unified recovery (Codex, #166 from `781aabe`, 2026-12-06 Asia/Manila):** the Atelier shell keeps
its original Brand V4 art and four routes. Autopilot puts the existing versioned controls, protection
verdict and recorded timeline first, with FAST and DEEP as research views. Joe and Autopilot use the
same expiring owner observation. Joe recovers locally from a failed scene load or unverified chat
history and suppresses event reactions without an original session and generation binding. The still
uses the existing `web/src/assets/trader-joe.webp`. The approved rigged asset and authenticated
preview comparison remain open. Owner MFA, runtime capability admission and command authority
stay in their existing modules.

Relevant parts of the revision-pinned integration inventory are below. At the review snapshot there
were 123 open PRs, including 97 drafts and 13 pairs with a shared head. A shared head alone does not
establish that the contributions are interchangeable across different bases.

| Candidate baseline | Owner and disposition |
|---|---|
| `main` `a39ddaa`, #140 `3971946` | Incumbent release and Claude integration base. The default branch and hosted financial authority stay under their existing approvals. |
| #142 `49038ed` / merge `7ee3a4e` | Included Atelier V22 and Brand V4 design baseline. |
| #154 `a5363b4`, #155 `2d8764b`, #163 `a866067`, #166 `781aabe` | Codex identity-to-Atelier dependency chain. Keep the existing shared owner shell, capability validation and versioned session commands. |
| #167 `814ac40` | The OAuth recovery already carried by #166 is retained. The separate owner shell is superseded. |
| #159 `d4c17c0` | Ported bounded SSE coalescing into the current API client. The generic route-splitting work remains on its existing branch. |
| #157 `b15bf37`, #168 `6c4777a`, #169 `02e303e` | Claude durable transport plus Codex return-time protection and dispatch verification. Preserve first-touch forecasts and the separate protection timing tests. Hosted cadence remains unverified. |
| #161 `58b269b`, #170 `95a2718` | Codex evidence, data recovery and separate PostgreSQL rehearsal work. Retain both PostgreSQL evidence inventories, the guarded research invoker, Joe's advisory authority and exact allocation receipts. |
| #156 `c176ca0`, #160 `de79e16`, #162 `7d1e2fb` | Candidate ingress, causal SMC and defense work. Preserve unique deltas after shared-module and current-base review. |
| #141 `9ad129d` | Superseded by the approved Vercel direction. |

The combined stack needs independent review before integration. Authoritative PostgreSQL cutover,
continuous protection, authentic-data strategy qualification and prospective PAPER evidence remain
release gates. TESTNET and LIVE are still gated. Ordinary reverts on the owned PR branches are the
rollback for this interface and evidence package.

V1 reproduced the protection scheduling dependency locally. On #168 at `6c4777a`, a 15-second held book refresh
prevented the real simulated stop monitor from running until the refresh completed. On #157 at
`b15bf37`, a second PostgreSQL 16 connection observed the protection group queued while the book
executor was held. Independent hosted protection remains an R2 release requirement.

**Track 0 workspace capability contract (MIA-T0-01 / plan #10, Codex, #166):** the current
Fastify and hosted Privy auth-state routes emit the same versioned workspace claim for an
authenticated owner. The browser validates it before mounting runtime routes or starting
the runtime stream. An expired session, invalid Privy app configuration, missing proof, or
identity-only claim keeps runtime controls unavailable. This claim grants workspace access.
PAPER admission still requires the existing session preflight and owner step-up.
The shared Zod Mini contract runs directly on Node and the browser. The existing Atelier
shell and route aliases consume it. Broader lifecycle DTO and UI-state consolidation remains
separate work.

**Roadmap #60, #72 and #83 (Codex, #166):** the existing Run and Close commands accept the
session version observed by Autopilot. The server compares that version inside the mutation
transaction, so a stale tab cannot apply its action to a replacement session. Autopilot tracks
the response and refreshes the canonical session view after an uncertain outcome without
automatically resubmitting. Portfolio distinguishes a pending read, confirmed empty records,
and unavailable data. Failed or malformed reads hide unverified balances and position controls.

**Wallet gateway request handling (Codex, #166):** the existing hosted Privy gateway from #155
now cancels oversized, stalled or aborted login bodies before authentication. Malformed session
cookies cannot reach the revocation database path. Logout clears the same secure cookie and uses
PostgreSQL only when the request carries a well-formed token. This incorporates the focused #162
defenses. Owner MFA and hosted trading verification remain separate release work.

**Operation Wallet Nexus handoff to Claude.** After Claude integrated #153, Codex is extending P2 on `94dd29e` to
make login limits durable and isolate auth runtime dependencies. The F1 file request covers extracting the audit
record format and PostgreSQL append helper from `core/audit.ts` and `exec/postgresUnit.ts`. Preserve both exports,
the audit hash bytes, transaction ownership and lock ordering. Claude retains F1/F2, R1/R2 and integration review.
Qualify the protected auth candidate and record owner cutover approval before changing Cloudflare DNS.

The Privy rehearsal requires an explicitly bound owner and checks the signed proof at the database clock before
issuance and after acquiring the audit lock. The session and successful audit record commit together. Each session
is scoped to its Privy app and owner binding. A separate hash input prevents imported SQLite cookies from opening
a PostgreSQL session. The login verifier and audit writer import without initializing the BrainOS runtime.
Production identity changes must revoke all sessions atomically under the owner lock, including when restoring an
earlier binding. The rehearsal has no endpoint to change the owner or the Privy app.
The same PostgreSQL settings store now reserves login attempts across connections before calling Privy. It enforces
the existing failure thresholds and adds a 20-attempt rolling one-minute limit to bound calls during outages.
Rejected proofs and owner checks write a redacted audit event. A future HTTP adapter must supply the trusted
client identifier. The real schema 6 source needs a verified mapping before hosted use. A scoped database role,
exact-origin verification, MFA, a qualified HTTP adapter and an owner wallet sign-in remain release work.
Vercel Marketplace provisioned the owner-approved Neon Free database `miaai-auth-rehearsal`. On `98d3ba5`, a
synthetic PostgreSQL 18 rehearsal verified sign-in, session lookup and logout across two independent connections,
non-owner and legacy-cookie refusal, and the audit chain. The synthetic schema, temporary development connection and
local credential file were removed. Local PostgreSQL 16 verification passed all 12 cases on that revision.
`miaai-mocha.vercel.app` serves the static wallet interface directly while Cloudflare DNS cutover is pending.

**P3 Privy wallet preview.** Codex extends #154 on its own stacked branch. Scope covers the shared auth cookie
and public Privy response, the PostgreSQL owner session repository, the Vercel preview auth routes and the
existing wallet screen. An isolated PostgreSQL role will have access to the canonical auth tables in the
rehearsal schema. The preview session grants wallet identity only. This package leaves the production API,
the dashboard API, MFA, the single financial writer and BrainOS lane authority behind their existing gates.
The preview requires the named Vercel preview branch and deployment origin. `scripts/privy-wallet-preview-grants.sql`
scopes Neon access to settings, sessions and redacted audit writes. The PostgreSQL 16 role test proves sign-in,
logout, and refusal of owner binding writes and ledger reads. The Privy dashboard must allow the exact preview
origin before the owner can complete a real wallet challenge.

**P3 Privy wallet sign-in on the production domain (owner-requested).** The same four identity routes may serve
`MIA_PUBLIC_ORIGIN` (`https://www.miaai.trade`) only when `VERCEL_ENV=production` and `MIA_WALLET_PRODUCTION=1`,
through a separate login role `mia_wallet_production` (`MIA_WALLET_DATABASE_URL`) and its own schema
`mia_rehearsal_wallet_production`. `scripts/privy-wallet-production-grants.sql` is the preview grant file with only
names changed, and a test keeps them identical. Preview credentials cannot enable production and vice versa. The
session is wallet identity only: the dashboard, SSE, execution, MFA settings and every other /api path still answer
the runtime gate's 503, and LIVE stays locked. The Privy dashboard must list the exact production origin.

**Privy One owner wallet details.** Codex stacks on Claude's #155 production candidate and owns the public Privy
login method configuration, authenticated owner metadata, and the linked-wallet card. Wallet sign-in is the default.
Email and Google can be offered when approved and configured in Privy. The card requires an active MIA session
and a matching Privy browser account. The production identity gateway and the existing full Wallet and Smart
Portfolio pages can show it. The protected Vercel preview stays identity-only, and the hosted dashboard API is gated.
Provider-reported addresses are separate from paper capital. Wallet provisioning, durable public-account eligibility,
MFA and execution stay with their existing release gates.

**Privy One protected rehearsal.** Codex owns the exact-branch selection for #158 and its scoped PostgreSQL
grants. The rehearsal uses a dedicated login role and auth-only schema in the approved Neon Free resource.
It reuses the four owner identity routes and uses the protected Vercel branch alias for the owner check.
Claude's #155 rehearsal and the production release remain separate. The sign-in rehearsal has no wallet,
ledger, or scheduler authority.

**Wallet Nexus V2.** Codex and Claude combine the shared Autopilot sign-in, browser session recovery, and
Security Center in #158. The Privy provider and gateway serve all three views. Claude restored the canonical
identity routes with `ba7192d` and added session revocation, authenticator setup and auth health to the draft.
Codex keeps the dashboard and execution readiness separate and restricts MFA to an explicitly enabled scope.
The preview rehearsal uses the restricted MFA grants. Successful and rejected attempts acquire throttle and audit
locks in the same order, and tab logout still refreshes other tabs when notification storage is full.
Retry inside Privy's wallet dialog keeps the original sign-in attempt eligible for its remaining time. Closing
the dialog clears that attempt. The sign-in card guides owners of Privy-created wallets to their original account login.
The existing owner remains bound. The protected preview keeps its own role and displays no linked addresses.
Google and email account linking need provider-enforced step-up or a supported server-mediated ceremony. The
owner must complete the wallet, linked-provider and authenticator checks before this draft is promoted.

**AEGIS Omega automatic defense.** Codex owns the changes stacked on #158 for controls 003/019,
038/044 and 056/092. The identity gateway bounds body reads and protects its database connection budget.
The owner interface hides wallet details on a throttled check and revalidates once. The root build blocks
credential matches in both generated output directories. DITAS excludes invalid outcomes and denies new PAPER
exposure on invalid hash-check evidence through the existing risk gate. The background check and protective
exit path handle recovery. Hosted release verification and the requirements for an independent REFLEX worker
remain with the existing Vercel cutover gates.

**Wallet to Autopilot recovery.** Codex prepared a hotfix from deployed `ba7192d` for the wallet retry and
the signed-in owner workspace. The browser keeps an explicit wallet attempt available while the Privy retry
dialog is active. MIA verifies the same owner before opening Wallet, Autopilot, or Security Center. Autopilot
reports the identity deployment's data availability. The existing trading API and stream require the separate
runtime qualification. Test the canonical owner sign-in, dashboard navigation, refresh, and sign-out during
release verification.

**Project NEXUS (Phase 12) N-ID map.** The owner's 100-package blueprint is filed at
[`NEXUS_PHASE12_BLUEPRINT.md`](NEXUS_PHASE12_BLUEPRINT.md). Its N-IDs are tracked against the packages above, not as new
work: F1/F2 = N36-N42, N45, N46, N65-N76; R1/R2 = N01, N02, N06-N08, N47, N53, N61, N63, N71; the six LOW items below
= sprint item 3 (N15, N33, N47, N79); interface = N82-N88 (N84 blocked on the V29 v44 export); release/hosting =
N89-N100 (owner prerequisites). Remaining N-IDs (market, FAST, DEEP, learning) are research-only and unclaimed until
W1/W2 pass. Before claiming any N-ID, verify it against current code (W0: reuse / extend / wire / verify / defer).

**Codex integration 2026-12-03:** PR #149 (causal candle, QCI and news evidence integrity) and PR #147 (PAPER approval
bounds, fill-evidence integrity) are integrated into #140 after an independent trading-risk review (no HIGH) and the
full gate. Conflict resolution: the approval identity and `approvalBounds` live in `exec/paperOrders.ts`, shared by
SQLite and the PostgreSQL rehearsal, which now enforces the same approval ceilings. Review follow-ups fixed in #140:
PostgreSQL bot entries enforce the authorization limit price and max cost (`AUTHORIZATION_LIMIT_PRICE/MAX_COST`), and
offline PAPER without a session applies the full reconciliation gate. Open for Codex (LOW): a pending approval with
unverifiable bounds stays PENDING until expiry (consider expiring it); news credibility trusts the feed's own source
URL. Codex: rebase any new stacked work on the current #140 head; `exec/oms.ts`, `exec/paperOrders.ts` and
`exec/postgresSettlement.ts` are shared files, so record requested changes here first.

**AEGIS-100 (owner, 2026-12-03):** every stacked PR from either agent passes the division reviews and full gate in
[`AEGIS_100_PROTOCOL.md`](AEGIS_100_PROTOCOL.md) before it lands in #140. #148 is superseded by #140 and can be closed.

**AEGIS-100 integration of Codex #150, #151, #152 (2026-12-03).** Test-merged into #140 at `919b074` (#152),
`1e2d31f` (#151) and `457988c` (#150). Review fixes landed at `e2bd338`, `04ba64d` and `2512075`. Full gate on
`2512075`: typecheck, `npm test` (1946 passed, 15 skipped), build, `verify:infrastructure`, `scan:secrets` and
`test:e2e` (78 passed) all exit 0. Independent division reviews found no HIGH findings. None of the three PRs adds a
financial writer, trading authority, Railway dependency or live path.

| PR | Fixed in #140 | Open for Codex (LOW unless marked) |
|---|---|---|
| #150 S51 order flow | Cadence wording (M1 text); "not a continuous order book" and "no executable liquidity" disclaimers (L1); AST test keeping qci/decision/risk/exec/portfolio off S51 code (L2 guard); malformed fixed-point input returns UNAVAILABLE `PROJECTION_ERROR` (L5) | MEDIUM M1: push a refresh over the existing SSE topics when a sample completes, and measure how often READY is observed (do not lengthen expiry); L2: rename or document per-sample READY vs the DEGRADED manifest; L3: quiet seconds reported as missing data; L4: source digest is an in-process consistency key, not audit provenance; L6: web rebuilds the instrument ID (legacy `research.deep` rows lack `instrumentId`); L7: S51 special cases in `cognitive/registry.ts` |
| #151 wallet access | 503 shows the runtime-gate message and e2e uses the real gate body (M1); home link restored on the mark (L1); Vercel disconnection evidence (L3); e2e locator uses the exact link name | L2: focus moves to body after "Try again"; L4: check eyebrow contrast in both themes |
| #153 Privy PG session rehearsal (merged at `8d89cb0`) | Nothing changed. Gate on the merge: typecheck, `npm test` (1952 passed, 16 skipped), build, `verify:infrastructure`, `scan:secrets`, `test:e2e` (78 passed); real PG16 suite runs in CI. Security review: GO as rehearsal only, no route reaches the adapter | Before any HTTP wiring (MEDIUM): M1 enforce revocation on rebind in code (a PG rebind that updates `privy_link` and deletes sessions in one locked transaction, or a monotonic binding epoch in the hash) instead of relying on callers; M2 durable cross-instance rate limiting, `auth.login.failed` audit and client IP. LOW: logout leaves the row when the app id is unset or the binding is null or malformed; the distributed race test signals on statement send, not on an observed lock wait (poll `pg_locks`); PG same-user relink and missing env bootstrap differ from SQLite (stricter; record for cutover). Owner to confirm the Neon Free database `miaai-auth-rehearsal` approval |
| #152 TITAN 15A | T37/T40 wording no longer implies partial-fill coverage (L3) | MEDIUM M1: two writers racing one exit on separate PG16 backends; T40 does not count as passed until it exists. L1: backend death during an in-flight COMMIT is untested. L2: price fixture ignores the DB clock. L4: write down the watchdog cron cadence beside the 120 s limit. L5: shared-describe `freshDb` and the weak quantity assertion. INFO: durable exit-intent key before any F2 writer cutover |

**Project PHOENIX (owner, 2026-12-03) PH-ID map.** PHOENIX packages PH01-PH40 are completion assignments tracked
against the existing packages, not new systems. Status at `d339476`+:

| PH | Existing package | Status |
|---|---|---|
| PH01-PH02 inventory, PR reconciliation | section 4 register, AEGIS-100 gate | #147/#149 integrated; #148 superseded; older drafts per section 4 |
| PH03 PostgreSQL risk admission | F1 (F6.04) | PARTIAL: rehearsal rechecks current open-risk and position capacity, canonical stops and unresolved orders. The broader risk and evidence gate still depends on the incumbent runtime. |
| PH04 bundle settlement | F1 | REHEARSAL PORTED (`exec/postgresBundle.ts`, shared `exec/bundleContract.ts`, paired tests) |
| PH05 risk-policy persistence | F1 (F6.02) | REHEARSAL PORTED (`risk/postgresPolicy.ts`, paired tests) |
| PH06 capital reservation | F1 | PARTIAL: exact cash units and session ceiling under the ledger lock; no reservation table |
| PH07 single-writer switch | F2 | SWITCH POINT ONLY: `ops/financialWriter.ts` refuses `postgres`; flipping it needs the owner's approval |
| PH08 migration/restore rehearsal | F2, backup tooling | PARTIAL: encrypted backup/restore/import used by every paired test; hosted rehearsal blocked on provider |
| PH09-PH12 runner identity, scheduling, fencing, checkpoints | R1/R2 | Lease epoch fencing and checkpoint transport exist in rehearsal. Restart-safe runner identity and R2 domain wiring are open. |
| PH13-PH15 REFLEX, watchdog, recovery | R2, existing protection lane | in-process; independent hosted protection blocked on runtime plan |
| PH16 autonomous PAPER qualification | release gate | BLOCKED on PH07, R1/R2, hosting |
| PH17-PH24 data and intelligence | SENTINEL/EVOLUTION (#149), NEXUS N09-N35 | causal candles/news/QCI freshness integrated; FAST/DEEP research-only |
| PH25-PH32 website, API, Privy, security | interface N82-N89 | V29 v44 source still not supplied |
| PH33-PH40 Vercel, PostgreSQL, Cloudflare, release | IN/R packages, owner decisions | one `miaai` project building; `/api` fail-closed; DNS and provider pending owner |

**F1 change request from Codex V1 (Component Implementation Plan):** `codex/brainos-pg-paper-admission`, based
on #140 at `94dd29e`, adds account-capacity admission and committed receipt recovery to the existing PostgreSQL
PAPER entry transaction. The [traceability entry](BRAINOS_SPEC_TRACEABILITY.md#phase-6--f604-postgresql-paper-entry-admission)
records the lock order, PG16 assertions and remaining parity work. Claude owns F1/F2 and R1/R2. PostgreSQL
execution stays in rehearsal. #157 covers the architecture documentation corrections and the lane transport.

**TITAN Phase 15A (Codex V1, stacked on `ad9c5c6`):** 14 source briefs reconciled in
[BRAINOS_SPEC_TRACEABILITY.md](BRAINOS_SPEC_TRACEABILITY.md#titan-phase-15a--independent-foundation-and-supervision-verification).
Use the existing PostgreSQL 16 rehearsal and exact-revision gate for settlement fault verification
(T07/T37/T40); harden canonical watchdog gap detection (T39/T85/T86) and inert Vercel API boundary
tests (T77/T81/T91/T92). Gate 1/2/3 remain incomplete: no production financial switch, new command
database, alternate auth, external delivery, Vercel runtime unlock or shorter soak. F1/F2 and R1/R2
remain Claude-owned; Phase 15B development deferred pending the gate prerequisites. No merge until
independent review and passing exact-revision full gate.

**NEXUS FLOW (Phase 15) research increment**

GitHub's comparison confirms `ad9c5c6` contains all commits from #148 and is 11 commits ahead. This stack starts at
`ad9c5c6` and extends the existing DEEP sampler and `/api/choice/dual/status` read path. The 100-worker registry, the
Risk Governor, OMS, FAST research, and the PostgreSQL writer and runtime assignments retain their existing owners.

| Packages | Evidence and remaining work |
|---|---|
| OF04–OF06 | The existing bounded sampler normalizes prices and quantities, rejects sequence gaps and repeated aggregates, and expires evidence three seconds after the older of the last trade and depth transaction times. S51 reports gaps and strips expired values. |
| OF07–OF09, OF11 | S51 exposes fixed-point delta, a sample-anchored CVD series, footprint, POC, the 70% value area and existing displayed depth measures. Coverage is the share of eligible finalized one-second buckets with verified prints. Both partial edges are excluded. Session CVD and event-level OFI remain open. |
| OF13, OF18, OF29 | The deterministic Futures S51 skill appends to S01–S50 with a degraded manifest status. Individual usable samples may be ready for research and always abstain from a directional stance. The existing DEEP view displays scope, expiry, coverage and the sample features. |
| OF01–OF03, OF10, OF12, OF14–OF17, OF19–OF28, OF30 | Continuous capture, recovery and durable replay are prerequisites for validated hypotheses, worker and QCI integration, execution research and unattended PAPER qualification. PH07, R1/R2, independent hosted protection, and prospective certification remain open. |

The source digest hashes accepted normalized snapshot, depth-diff, and aggregate-trade records with exchange and
receive times, scoped to instrument and sample start. Tests replay fixtures through the sampler. No prospective
market or session evidence was collected in this increment.

Independent AEGIS review found two medium data-integrity issues and no high findings. The first aggregate bucket
now requires an earlier sequence anchor to count toward coverage, so the sampler drops that unanchored bucket.
The S51 availability timestamp now records sample completion. The older source timestamp controls expiry.

**Open review items (LOW, not blocking):** an S51 order-flow sample is valid for at most 3 s, but DEEP takes one
5.5 s sample every 5 min, rotating across BTC, ETH and SOL (about one sample per symbol every 15 min), so the panel
usually shows Unavailable or Expired; this is expected for a bounded research sample, not a feed fault;
liquidity condition workers count as predictive support;
a persistently late protection pass keeps entries blocked; transient
DEADLINE still counts toward quarantine.

**SENTINEL / EVOLUTION (Phase 13/14) import at `b00cd46`, Codex stacked draft:** see
[`BRAINOS_SPEC_TRACEABILITY.md`](BRAINOS_SPEC_TRACEABILITY.md#sentinel-phase-13--evolution-phase-14--causal-evidence-and-v1-review-increment).
Owner-requested narrow non-authorizing research evidence and existing defect repairs: prior-only closed candle
motion in canonical chart/indicator code; same-scope/timeframe scenario integrity; existing QCI LOW candle
age omission repaired; existing news provenance/receipt-clock and parser integrity. No N-ID execution
package claimed or W1/W2 bypass. No F1/F2/R1/R2 production files, migrations or LIVE gates modified.
Integrate only after independent review and exact merged-head full gate, not on the strength of these designs.

**Interface baseline (owner, 2026-12-02):** Atelier V29 "Adaptive Motion", website version 44 (MIA AI V4.0 bear emblem, original wordmark, Horizon City artwork, Overview/Insights/Evidence modes, V29 motion system), with Antigravity as the final design direction. The repository currently holds Atelier V22 + Brand V4 (#142). Version 44 lives in the owner's ChatGPT workspace and is not in this repository; UI work against it is blocked until its source or export is supplied. Do not reconstruct or redesign it from descriptions.

**Blocked on the owner:** hosted PostgreSQL provider/plan; continuous protection runtime (Vercel Daemons plan or
supervised PAPER window); `MIA_BACKUP_KEY` and encrypted `/data` snapshot; DNS/Privy origin/promotion at cutover.

**Owner decision 2026-12-03 (DNS):** the owner directed `www.miaai.trade` to be pointed at the Vercel `miaai`
project now, accepting that login, portfolio and trading (`/api`, fail-closed 503) are unavailable there until the
PostgreSQL migration and runtime gates pass. Railway keeps running untouched as the fallback; its data and volume are
not retired. Target records (Cloudflare zone `miaai.trade`, proxy off): `www` CNAME `e0ddf2ba72653c14.vercel-dns-017.com`
(was CNAME `5jifdlfl.up.railway.app`); apex `miaai.trade` A `216.198.79.1` and `64.29.17.1` (Vercel redirects the apex
to `www`). Pending: the Cloudflare connector lacks DNS edit permission, so the owner applies it or re-grants access.
The owner also asked to delete the duplicate Vercel `naokiri`/`naokiri-server` projects (dashboard confirmation
required) and the Cloudflare Workers `naokiri` project.

**Domain and wallet handoff, 2026-12-03.** Vercel's Git integration was disconnected from `naokiri` and
`naokiri-server` after confirming both held only their generated Vercel domains (evidence: their last Git deployments
are for `a5202ce` around 09:00 UTC; the later pushes `ea8a2ec` and `a78c027` created none). `miaai` stays connected and
owns both custom names. The wallet screen restores the compact MIA secure access card from the contemporaneous
Railway-era source at `a39ddaa`. The existing Privy modal and server session exchange are reused. The same card
reports unavailable service when the Vercel API gate returns HTTP 503. This UI update does not bypass that gate.

### SYNAPSE 16.1 / PHOENIX — recovery and connection increment (2026-12-04)

Baseline: `94dd29e2f9c30f2f94bb9d3afa6b4fb02ce3a017` (#140). This is a small Codex stack, not a replacement
for #140, the wallet stack #154/#155, or the ONE ORIGIN reconciliation manifest. Keep all existing authority gates.
A fresh fetch found 147 PR head refs and 132 remote branch refs; 36 PR heads are direct ancestors of the baseline.
The others need semantic review (squash/rewrite/overlap, not necessarily lost work). The earlier patch-equivalence
check found #107 and #136 represented. #118 is also represented semantically: the present `UNFILLED_APPROVAL`
transaction guards and `server/test/oms.test.ts` winning approve/cancel interleaving tests cover its two cases.
Do not merge those old PR branches wholesale.

| Workstream | Finding / ownership boundary | Next acceptance gate |
|---|---|---|
| SY-recovery / #114 | Recover only validated ticker ingress into existing Binance adapter + market fabric + quality + store; do not replace order-book or candle validation. Strict wire fields cannot coerce null/boolean/blank into zero. | Reject invalid, stale, future and conflicting/replayed provider observations; no false freshness advancement. Replay fence is process-local, not restart-durable. |
| SY-events / #150 M1 | Wire completed DEEP S51 sample transitions to the existing browser invalidation path; research only. | Fenced sample commits notify once; expiry/TTL remains truthful; no change to risk, QCI, trades or polling cadence. |
| SY-api | Stable JSON contract for existing API client; HTTP 200 with malformed/non-JSON payload must not look like a successful command. | Preserve 401/session expiry, abort and retry/error semantics; test both fetch and upload. |
| SY-wallet | #153 is incorporated; #154 and #155 are separate active drafts (`a5363b4`, `77dcbd5`). #155 preview is identity-only with an owner binding, not production financial history. | Exact-head CI run 895 failed the unit/integration step; PostgreSQL 16 job succeeded, browser/evidence jobs skipped. Repair on the wallet stack, independent review, owner wallet confirmation, HTTPS origin and session verification. Retain endpoint gate for unqualified routes. |
| SY-archive | ONE ORIGIN manifest at `b1f5079:docs/one-origin/RECONCILIATION_MANIFEST.md` is the existing legacy recovery record; do not fork a second manifest. | PHOENIX full-volume encrypted archive (15 files) is located and transfer hash matched per manifest; archive decryption and contents have not been qualified. Owner-controlled key stays off-repo. Compare isolated restore to earlier separately verified schema-6 export and choose a baseline with evidence. |
| SY-storage | Orphan `862fef2` DITAS compression branch is absent (no `ditas_blobs` or v2 snapshots on #140). It addresses the old host's volume-growth incident. | Claude must reserve a next append-only schema (18 is current); do not reuse legacy migration 8. Adapt content-addressed chunks with immutable hashes, v1 compatibility, strict reader/backup verification, PG importer support, and real PG16 tests. Do not backdate market evidence via a shared scan timestamp across awaits. |
| SY-outbox | #43 legacy outbox/relay is not in current code; current event contracts exist. `postgresIncidents.ts` explicitly records the lost-ack alert gap (F6.06). | Coordinate with F1/F2: transactional outbox with immutable event identity, relay checkpoint and consumer dedup; no second financial writer or historical schema overwrite. |
| SY-mode | #92 test-environment preflight was not recovered; `exec/authorization.ts` permits PAPER only. | Recover preflight only after reconciliation; qualify separate TESTNET credentials, venue receipts and equivalent guards before any route opens. LIVE stays locked. |
| SY-runtime | F1/F2 and R1/R2 remain the prerequisite to operating without an open browser. | Shared transaction and lease proof, restart-safe scheduler, independent REFLEX, watchdog and prospective PAPER evidence. |

Production remained `ea8a2ec`; Vercel reported READY but external DNS still targeted the old host and the public
site returned 503 maintenance. Production Privy configuration is now present, but no production database connection
was listed; the wallet preview DB is separate. Preserve the existing source and encrypted backups until restored,
reconciled and rollback-tested. No DNS, credentials, database, deployment promotion, LIVE or old-host retirement is
performed by this stack. Existing `market.price()` still returns receipt time for ticker fallback; OMS/protection source-clock
parity requires a separate owner-coordinated F1/REFLEX review and tests. Ingress validation alone does not qualify exits. Deploy only a protected preview on canonical `miaai`. Independent source review found no new execution authority; the source-clock issue above remains explicitly outside this scope. Local browser execution is blocked by absent Chromium; CI must qualify the browser regressions before integration.

## 8. Owner decisions required

1. Approve a PostgreSQL 16+ provider (Vercel Marketplace or other) and plan; none is provisioned.
2. Choose the continuous protection runtime (Vercel Daemons plan/quota, or a supervised PAPER window).
3. Set `MIA_BACKUP_KEY` on the source and authorize the encrypted snapshot of `/data`.
4. Close incorporated/superseded PRs; choose Brand V4 (integrated) or V5 landing from #138.
5. Later, at cutover only: DNS switch, Privy production origin, production promotion, retirement of the
   duplicate Vercel projects and the source service. Backups and the `/data` volume stay until then.

## Backup and rollback

Nothing destructive was done. Rolling back this increment: revert the four merge commits and/or delete
`web/vercel.json` and `web/api/`; the dashboard returns to its prior behavior. Railway, DNS, Privy and the
duplicate Vercel projects are unchanged.
