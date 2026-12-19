# Deployment & Operations Guide

## Deploy
- Build before deployment: `npm ci && npm run build`. This builds `web/dist` and compiles the server into `server/dist`.
- Start the compiled server with `NODE_ENV=production npm start`. Production startup requires both build outputs and does not depend on dev-only `tsx`/Vite packages. Local development can use `npm start` after `npm install`; the launcher falls back to `tsx` when no production build exists. Default bind is loopback on a desktop and `0.0.0.0` inside detected
  containers so forwarded ports work; override with `MIA_HOST`. Front it with a TLS reverse proxy if you expose it remotely.
- Paths (`data/`, `web/dist`) resolve from the repository location, not the shell's working directory. The session cookie is `HttpOnly; SameSite=Strict` and gains `Secure` only when `MIA_SECURE_COOKIE=1` (set it explicitly whenever MIA is served over HTTPS; `NODE_ENV` does not enable it); state-changing requests require the
  `x-mia-csrf` header.
- Set `MIA_PUBLIC_ORIGIN` to the canonical HTTPS origin when a proxy rewrites the request's Host. Serve the UI and API on that origin and redirect alternate hostnames at the edge. Browser API requests with a foreign origin are refused. The app derives browser authority from this configuration or the request's Host and TLS settings. Origin-absent health and command-line requests still use the existing route access rules.
- Secrets only via environment variables (`.env.example`). They never reach the browser, logs (redacted), or LLM prompts.

## Operation One: Vercel target, cutover blocked (ADR-INFRA-001)

Owner directive (2026-11-29): consolidate toward one Vercel production project and one public origin,
`https://www.miaai.trade`, with Cloudflare DNS and Privy authentication. This supersedes the previous
Railway-only *target*. It does not certify Vercel as an operational trading runtime.

### Permanent infrastructure policy

`miaai` is the sole approved Vercel production project; keep existing application logic in this monorepo.
Cloudflare manages the domain (DNS-only initially); Privy remains the authentication/wallet boundary.
Approved Vercel-integrated durable storage may be provisioned only with owner authorization. No new retired-host
deployment configuration, CLI actions, service URLs, credentials or runtime dependencies are permitted.
Run `npm run verify:infrastructure` locally; CI scans tracked operational files and current deployment guides
without exposing matching lines. Historical audit records are retained, but do not authorize new deployment work.
PR #141 is obsolete; #138's unrelated interface work must be reviewed separately from its retired hosting setup.
This directive supersedes earlier hosting instructions in historical architecture and engineering reports.

### Discovered infrastructure state (2026-11-29)

- Vercel MIA Hobby team has three existing Git-linked projects: `miaai` (canonical candidate, owns the
  domain), `naokiri` (duplicate frontend), and `naokiri-server` (separate backend). Recent deployments
  were blocked by ignored-build settings. Historical backend builds also failed with TS2688; the
  monorepo root must supply workspace dependencies. Reuse the existing canonical project, not a fourth.
- Cloudflare currently points `www.miaai.trade` at Railway; Vercel flags DNS as misconfigured. Do not
  change DNS or attach another public hostname until the candidate is qualified.
- Railway project `mia-privy-preview`, service `mia-web-api` retains its 500 MB `/data` volume.
  Its deployed process serves maintenance health only; BrainOS is not demonstrated running there.
  The source backup inventory could not be verified. A separate Guardian staging service has no
  production deployment. Preserve both volumes and existing data.
- PR #140 is the consolidated integration foundation. Several preceding PRs are already incorporated;
  do not merge them again. PR #142 is stacked UI work; #138 and #141 contain older hosting decisions.
  Review remaining diffs rather than treating open PR count as a merge checklist.

### Hard runtime gate

The existing Fastify process starts continuous BrainOS lanes, uses transactional local SQLite WAL,
shares a durable evidence key, fences writes using a single-host lease and streams events from
process memory. A bounded, independently scaled Vercel invocation cannot provide those guarantees.
Server configuration now refuses recognized Vercel/Lambda runtimes **before initializing storage**;
this is a defense against accidental unsafe starts, not a Vercel port. A static build is not proof
that the backend works.

Before enabling the canonical project for production, replace these runtime assumptions in the
existing owning modules (not a second engine): durable shared transactional storage, persistent
event queues and checkpointed scheduling, distributed write fencing, independent position protection,
and resumable stream delivery. Demonstrate crash/retry/replay and ledger reconciliation; demonstrate
7–14 days unattended PAPER operation. LIVE remains locked.

Do not enable ignored production builds, move DNS, promote a deployment, remove old projects or
retire Railway before the gates and a separate owner-approved cutover. Cloudflare DNS-only should
be the initial target; use Vercel-assigned records and configure Privy with the exact HTTPS origin.
Existing owner-bound Privy identity and MFA must survive intact. No wallet keys are exported through
this migration tool.

### Executable migration rehearsal (implemented)

On a protected, isolated machine/volume with sufficient free space, obtain an existing encrypted
MIA snapshot and its matching JSON manifest. The source must be quiesced or captured consistently
by the existing backup tool; do not copy a live WAL database as an ordinary file. Keep the original
backup encryption and evidence signing keys separately in a secure secret store.

Set `MIA_OFFLINE=1`, the original `MIA_BACKUP_KEY`, and original `MIA_EVIDENCE_KEY` through the
private process environment. Unset `MIA_DATA_DIR` for isolated staging (or point it at an existing
source directory). Never paste actual credentials into command history or GitHub.

```sh
npm run backup -- verify /protected/source/mia-YYYYMMDDTHHMMSSZ.db.enc
npm run backup -- stage /protected/source/mia-YYYYMMDDTHHMMSSZ.db.enc /protected/rehearsal-new
```

The staging command refuses plaintext, wrong keys, tampered snapshots, existing destinations and
destinations inside the active data directory. It uses private files, validates the existing backup
integrity/audit/memory checks, restores exact database bytes, preserves the operator-supplied evidence
key, and writes `restore.json` last with matching plaintext SHA-256 digests. The marker is **not**
a production readiness certificate. The evidence key's historical identity and ledger/position
reconciliation require separate verification. This command does not start a trading session, open
the authoritative database, migrate to PostgreSQL, transfer wallet private keys or change hosting.

### Source migration inventory (implemented)

After staging, on the same isolated, private directory, run:

```sh
MIA_OFFLINE=1 npm run backup -- inventory /protected/rehearsal-new
```

The inventory command opens only the existing staged snapshot in read-only mode and refuses active
data directories, missing restore markers, changed checksums, SQLite sidecars, public files and an existing
inventory. It writes private `inventory.json` atomically, with the source/schema/database digests,
column names, row counts (as decimal strings), stable ordering and typed SHA-256 row digests. FTS virtual
and shadow tables are marked for index reconstruction; sequence state is catalogued separately.
Integer values are hashed as exact 64-bit integers and real values as IEEE-754 bytes, so no JavaScript
rounding silently changes the fingerprint. No row contents, evidence keys or wallet credentials are emitted.
Rowid tie-breakers are SQLite-local; preserve source ordering or explicitly map it when importing.
This is **source evidence only**: source marker provenance depends on the authenticated staging procedure;
it does not compare a PostgreSQL destination, reverify the historical evidence key, certify a cloud runtime,
or authorize trading. Keep the report private and use it when designing and verifying an approved destination mapping.

### PostgreSQL import, fenced leases and durable dispatch (implemented for rehearsal)

Use a newly authorized, isolated PostgreSQL 16+ database and a dedicated migration role with
schema creation permissions, not the production application role. Supply its
`MIA_POSTGRES_MIGRATION_URL` through the private environment, using verified TLS and a direct,
session-preserving connection. Never paste its value into a CLI argument or a report. Then run:

```sh
# Rehearse a complete load and reconciliation without persisting the schema.
MIA_OFFLINE=1 npm run backup -- import-postgres /protected/rehearsal-new mia_rehearsal_trial --dry-run
# Explicitly persist a NEW isolated schema only after a successful rehearsal.
MIA_OFFLINE=1 npm run backup -- import-postgres /protected/rehearsal-new mia_rehearsal_trial
```

Only canonical schema versions 15, 16, 17 and 18 are accepted. The importer creates a **new** isolated
schema; it never overwrites an existing schema, executes untrusted snapshot DDL, activates a
runtime, or transfers wallet credentials. It restores authoritative tables, exact typed row
counts and hashes, foreign keys, indexes, immutable evidence triggers and identity sequence
high-water marks, then commits an internal reconciliation receipt only after all checks pass. The optional dry run
performs the same writes and checks in a transaction but rolls the new schema back, returning
`dryRun: true, persisted: false`. It is safe to repeat, but never overwrites a committed schema.
Any failed check rolls back the transaction; if commit/rollback certainty is lost, inspect the
isolated schema and receipt before retrying. FTS virtual/shadow indexes are derived and must
be rebuilt against the future PostgreSQL search implementation. The command neither provisions
a database nor grants application or tenant roles. The receipt deliberately reports
`productionReady: false`, `evidenceKeyVerified: false` and `runtimeActivated: false`.
A tested synthetic database is not evidence that the owner's actual backup was imported.

Schema 16 adds bounded checkpoints for the existing six BrainOS lanes. Schema 17 adds at
most one pending dispatch intent per lane (transport state, not a new scheduler). The incumbent
engine still records fenced attempts and completion. The isolated PostgreSQL lease and dispatch
adapters share the lease contract from `ops/leaseContract.ts` and use database clock time,
a permanent epoch row and current lease row locked in the same transaction. A holder must have
a unique invocation identity and renew/release with its exact fence. A pending dispatch survives
an invocation restart; scheduling twice returns the same token, and claiming the exact token
atomically consumes its intent and writes the existing RUNNING checkpoint. An old or duplicated
message cannot claim or finish successor work. A new generation records an interrupted attempt
without reusing its attempt ID. Ambiguous transaction acknowledgements poison the connection;
discard it and reconcile rather than replaying blindly. No runtime or order adapter is enabled.

The integration suite tests exact NUMERIC(38,18) decimal strings, 64-bit INTEGER values,
binary content, repeatable dry-run rollback, immutable constraints, lease contention, duplicate
dispatch and stale-fence rejection. Embedded PostgreSQL tests run offline; the separate
`postgres-rehearsal` CI job also uses two independent sessions of a disposable PostgreSQL 16
service, capped to a synthetic loopback database. This is not a hosted production readiness test.
Legacy eight-decimal cash ledger values and historical REAL columns are preserved exactly;
the new decimal helpers are a future shared-storage boundary, not a claim that current
order sizing and financial stores have been ported.

**Remaining activation gate:** port the synchronous domain stores and transactions (including
OMS, positions, audit and memory), bind the shared lease lifecycle and durable dispatch to the
actual runtime, persist event delivery, independently schedule position protection and implement
Vercel workflow transport. No simulated or second OMS may become authoritative.
Reconcile the actual authenticated backup and historical evidence key, verify least-privilege
permissions, RLS where appropriate, Privy owner binding, recovery and continuous PAPER execution.
Until those checks pass, the serverless startup gate stays in force; no split writers, no
production DNS cutover, no old data deletion, and no LIVE execution.

Verify the staged data and its ownership in isolation, test any append-only schema migration, then
compare exact financial totals, positions, session state, and audit/memory chains before considering
a database cutover. Preserve the same Privy ownership identifiers and evidence signing key. Keep the
source backup and rollback deployment until the new runtime has passed the operational gates.

### Production-blocker closure sequence (ADR-INFRA-001, continuation)

The write-capable PostgreSQL rehearsal now uses the same pure session transition contract as the
incumbent SQLite engine (`ops/sessionContract.ts`, `ops/tradingMandateContract.ts`).
`PostgresDurableSessions` executes expired-mandate drain and lease-takeover recovery inside the
existing pinned transaction, locks the permanent engine epoch then lease/session rows, verifies
database time and exact fence before and after the mutation, and records the session event with a
version compare-and-swap. The single `UNFILLED_APPROVAL` predicate cancels only approval rows
without execution evidence. It never closes an open position, restores entry authority, creates
a session, submits an order or makes ledger writes. A recovery of RUNNING records the original two
events and leaves entries suspended; a draining session rebinds its fence without reopening.

The existing PG lane dispatch also exposes `scheduleDue` using database-clock start-to-start cadence.
An existing generation's pending token is returned unchanged, duplicate periodic wakes before
the due time are ignored, and a successor generation gets its own prompt protection/recovery pass.
Immediate event-driven wakes still use the same queue, not an alternative scheduler. Neither
operation is connected to an external service or authorized production runtime yet.

The remaining dependency-ordered work is the following. A green test against synthetic fixtures
does not authorize a production migration.

| Gate | Implementation owner / concrete work | Acceptance evidence |
|---|---|---|
| P0. Shared domain transaction | `db/db.ts`, `portfolio/ledger.ts`, `portfolio/calendar.ts`, `core/audit.ts`, `exec/oms.ts`: extract deterministic common logic; use explicit asynchronous repositories and a dedicated PostgreSQL connection per unit of work. Reuse integer units, owner mandate, risk policy and OMS's transactional entry/exit invariants. Lock epoch → lease → session → account → order/position, serialize audit append, insert ledger/fill/decision/audit atomically. Port manual allocation, approvals, close and recovery, reconciliation and idempotency in the same authority. Do not translate arbitrary SQL or use a synchronous facade over async PG. | Paired SQLite/PG replay with identical order/fill/position/ledger totals, competing entries cannot overspend, exact cash units, duplicate/reordered delivery and lost commit acknowledgement, process kill between each write, no partial commits. |
| P1. Operational scheduling | `bot/bot.ts`, `ops/laneCheckpoint*.ts`, `ops/postgresLaneCheckpoint.ts`: extract bounded lane functions, preserve independent protection and book refresh; use existing PG dispatch intent as durable outbox and lease epoch as fencing. Explicitly bind a transport identity to the run; never equate independent invocation IDs with authority or resume a lost owner mandate. Establish real provider latency, queue delay and next-due/deadline telemetry. | Protection default 15 s, stale threshold 45 s at defaults, no entry on stale/failing monitor, exits independent of entry halt, duplicate and out-of-order message tests, restart/takeover, expiry/drain and quota-exhaustion fault injection. No scheduler is accepted if its service-level capacity cannot sustain these deadlines. |
| P2. Authentication/event/search port | `api/auth.ts`, `core/bus.ts`, `core/telemetry.ts`, `knowledge/`: transactional persistent event cursor (not process-only SSE), bounded replay with authorization, resync on cursor gap; rebuild derived PostgreSQL full-text indexes from imported canonical content. Preserve Privy subject/wallet binding and authenticated MFA/step-up, prevent preview access to production credentials. Separate migrator owner, narrowly granted application writer, evidence reader, and read-only assistant. Revoke public rights; use RLS for tenant-scoped tables only with validated server-derived identity, not browser-supplied account IDs. | Data isolation across roles, read-only assistant write denial, event replay across instances, unauthenticated/foreign-origin/CORS/CSRF denial, lost event recovery, search result parity and immutable evidence verification. |
| P3. Real provider and strategy qualification | `fabric/`, `market/`, `providers/`, `choice/`, `lab/`, canonical risk/OMS. Use sequence-checked streams/backfill with gap/finality/staleness checks, persist watermarks, qualify real historical data and forward PAPER results. FAST needs verified executable sell routes and token safeguards; DEEP needs futures contract, margin, liquidation, funding, and reduce-only rules; both share same capital and protection gate. | Verified real-provider gap reconnect and funding/cost simulation, negative security fixtures, out-of-sample/walk-forward results with no leakage, strategy passport and no auto-promotion on synthetic data. |
| P4. Hosted rehearsal and deployment | Obtain a separately approved PostgreSQL 16+ target with TLS, private backup/evidence key, verified source ownership. Import dry run then isolated committed schema, verify row digests and *semantic* ledger/order/position/audit/memory reconciliation. Exactly one writer, one deployment project (`miaai`); other project configurations stay inert until cutover. Authenticate preview independently, verify Privy allowed origin, Cloudflare DNS-only CNAME/TLS target and API smoke. | Exact-commit build and deployed health, identity/data isolation, real provider test, recovery drill and signed migration/cutover receipts; source retained, documented rollback with no split writers. |
| P5. Attended then unattended PAPER qualification | Preserve owner Run/Close and authorized limits; independently monitor outages, exits, capital, reconciliation, and fallbacks. Only after the preceding gates, schedule 7–14 days of continuous PAPER and alert for stale monitor/protection failure. | Real elapsed days with coverage, zero duplicate financial writes, zero unexplained balance discrepancies, validated recovery/replay; never describe a simulated clock or synthetic results as prospective operational evidence. |
| P6. LIVE and old service retirement | Keep LIVE locked (G01–G14). Independent security review, isolated signer/venue adapter, appropriate real-money authorization and real qualified track record (> existing gate constraints). Owner separately approves DNS cutover/retirement only after verified backups and stable PAPER. | All existing release gates independently verified, rollback tested, no production funds used during rehearsal. |

#### P1 increment: bounded lane tick (in-process)

`runBoundedTick(budgetMs)` in `server/src/bot/bot.ts` runs the existing lanes once, without
perpetual timers, for a caller that already owns the process (a supervised worker today, a
durable workflow step later). It reuses the same lane functions, lease, durable lane checkpoints
and protection heartbeat as `startBot`; it adds no scheduler, route, writer or authority.

- Order is protective first: position books, protection, ticker, scan, background.
- Protection is never skipped or interrupted for budget. Ticker and scan start only when this
  tick's protection pass completed and its heartbeat is current; scan also needs a completed
  ticker pass. The canonical decision, risk gate and OMS still decide every entry.
- The budget (at most 300 s) only stops later lanes from starting. Each lane reports
  `COMPLETED`, `FAILED` or `SKIPPED` with a reason (`STANDBY`, `IN_FLIGHT`, `LEASE_LOST`,
  `PROTECTION_NOT_CURRENT`, `TICKER_NOT_CURRENT`, `BUDGET_EXHAUSTED`).
- A caller must first call `attachBoundedRuntime()` explicitly; a tick never re-attaches a stopped
  engine. Attach refuses after an integrity takeover refusal (only the owner restart resets it),
  beside the timers or during shutdown, and `startBot` throws while bounded mode is active rather
  than silently doing nothing. Overlapping ticks and invalid budgets are rejected.
- Protection currency is re-checked right before the ticker and scan lanes and must belong to the
  same lease generation. A settlement wake never starts a scan outside a tick in bounded mode; the
  tick's own scan covers it. A scan that reaches the budget stops, reports `FAILED` and leaves its
  settlement cursor unadvanced. Offline mode is allowed (tests); production runs online.
- Calls in one process share one engine lease generation. A new process per call would start a
  new generation whose takeover recovery suspends a running owner session, so entries would stay
  denied. Durable cross-process invocation identity bound to the session remains open, as does
  any hosted trigger. No route, cron, Vercel function or configuration change was added, and the
  serverless startup refusal in `config.ts` is unchanged.

#### F1 increment 1: exit settlement shared by SQLite and the PostgreSQL rehearsal

- `exec/settlementContract.ts` holds the pure exit settlement: lot sizing (sub-lot remainders close with
  the fill), fee and PnL arithmetic, the deterministic `exit-<position>-<seq>` client order id, ledger
  amounts and notes. It refuses any fill whose basis is not `BOOK` (invariant #4); freshness and full depth
  remain the caller's book pricing (`simulateExitFill` in SQLite, the `priceExit` callback in PostgreSQL).
  `exec/oms.ts` `applyExit` uses it with unchanged SQL, write order, crash points and arithmetic.
- `exec/fillEvents.ts` exposes the pure `buildPaperFillEvent`; `recordPaperFill` keeps its reads.
- `exec/postgresSettlement.ts` is the rehearsal-only PostgreSQL exit unit of work on
  `PostgresRehearsalSession` (schema-locked to `mia_rehearsal_*`): engine fence, position `FOR UPDATE` with
  the caller's expected open quantity (the counterpart of the SQLite compare-and-set, so a retried exit whose
  first attempt committed writes nothing), ledger then audit table locks (same order as the allocation port)
  taken before pricing, an execution timestamp bounded by the database clock, the caller's synchronous book
  pricing at the database clock including already consumed depth, the shared plan, the fill event appended
  to the audit chain, and a second fence check before `COMMIT`. Exits read only the stop-fill buffer from the
  stored policy (an older policy shape never blocks an exit). Nothing in the runtime imports it; SQLite
  remains the only authoritative writer.
- `test/settlement-paired.test.ts` imports a verified backup of a real open position into PGlite and
  settles the same exit in both stores: orders, fills, ledger units, position, protective stop and the
  fill event must match (store-generated ids and the audit row clock excluded). It also covers partial
  exits with the next deterministic sequence, refusal of missing or non-`BOOK` fills, duplicate delivery,
  a retried partial exit after a lost acknowledgement, rollback on lease loss (holder change and TTL expiry)
  inside the unit, a stale execution clock, lock-before-price ordering and session poisoning on a lost
  `COMMIT` acknowledgement. The PostgreSQL side replays the fill SQLite priced; real cross-connection
  concurrency belongs to the CI PostgreSQL 16 suite (open).
- Still open for F1/F2: entry (with competing-entry overspend protection under a shared account lock),
  approvals, bundles, policy and marks; CI PostgreSQL 16 concurrency for settlement; the single-writer switch.

#### F1 increment 2: entry settlement under the PostgreSQL ledger lock

- `exec/settlementContract.ts` adds `entryFillDenial` (slippage, price through stop or target, notional and
  per-trade/aggregate depth-walk risk limits, with the incumbent reason strings) and `planEntrySettlement`
  (position exit state, hold policy, ledger debits). `portfolio/sessionCapital.ts` now exposes one session
  capital SQL for both stores and the pure `foldSessionCapital`; `ops/tradingMandate.ts` exposes the pure
  `mandateCapitalVerdict`. The SQLite OMS uses all of them with unchanged order, SQL and messages.
- `PostgresEntrySettlement` (in `exec/postgresSettlement.ts`) takes the engine fence, then the session row,
  then the ledger and audit table locks, and re-checks under them: duplicate client order, running PAPER
  SPOT session bound to this fence, mandate binding/scope/expiry/strategy/policy, consensus expiry, accepted
  policy version, the executable fill limits, exact cash units and the session capital ceiling. It then writes
  the entry order, fill, position, protective stop, BUY and FEE ledger rows and the BUY fill event with session
  evidence, and checks the fence again before `COMMIT`. Competing entries serialize on those locks.
- Also checked under the locks after the independent trading-risk review: `PAPER_TRADE` decision, owner control
  (pause, emergency, PAPER mode, no control change since session start), an authorization bound to this
  decision, instrument and expiry, a `BOOK`-basis fill, and request clocks bounded by the database clock
  (expiries judged at the later of the two; no future-dated request).
- **Update (BrainOS G2):** the canonical risk gate now also runs on PostgreSQL state (`risk/postgresGate.ts`), and
  `PostgresEntryRequest.riskGate` re-runs it inside the entry unit under its locks, single entries and bundle legs.
  It is still a rehearsal and optional until the unit is wired to a runtime.
- **F2 blockers (not acceptable for an authoritative writer):** the risk gate (sizing, open-risk, position and
  correlation limits) is evaluated on SQLite state by the incumbent caller, and reconciliation, protection
  checkpoint, runtime integrity, decision evidence and the strategy configuration version are caller-supplied.
  Gate-stage refusals (last-moment risk, authorization issue) leave no PostgreSQL row until the gate itself is
  ported; approvals are not ported yet. Recorded refusals write no ORDER journal row or bus event (SQLite does).
  No `lock_timeout` is set yet. Real two-connection concurrency is still to be proven in the CI PostgreSQL 16 suite.
- DB05 recorded rejections: execution refusals (consensus expiry, policy version or validity, priced-fill
  reasons, non-`BOOK` fill, fill limits, cash units, capital ceiling) are recorded as a `REJECTED` entry order
  under the same client order id, exactly like SQLite `reject()`, so a retry answers `DUPLICATE` in both stores.
  Admission conflicts (clock, decision, authorization binding, duplicate, session, mandate including a changed
  risk policy, fence, owner control) write nothing. The fence is re-checked after the refusal row, so a lease lost
  inside the unit rolls it back.
- `test/entry-settlement-paired.test.ts`: identical booked rows and fill event from the same snapshot and gate
  output; competing entries never overspend exact cash; the capital ceiling over real PostgreSQL session bookings;
  owner halt and control change, unbound or expired authorization, non-`BOOK` fill; duplicate, policy version, clock,
  consensus expiry, stale book, price through stop, stale strategy configuration, non-running or unbound
  session refusals; rollback on lease expiry inside the unit (fill and recorded refusal); a recorded refusal row
  identical to SQLite's for the same refusal, retry as DUPLICATE, and no row when the mandate policy changed.

#### F1 increment 3: owner approval lifecycle (rehearsal only)

- `PostgresApprovals` (`exec/postgresSettlement.ts`) ports `queueForApproval`, owner rejection and `expireApprovals`;
  owner approval executes through `PostgresEntrySettlement.settle` with `actor: 'owner'`. Not wired to the runtime.
- The owner path requires the matching `PENDING_APPROVAL` order and executes only the stored decision behind it
  (a substituted report answers `PENDING_APPROVAL_MISMATCH`); it books or rejects that same order, never a second row.
  `APPROVAL_POLICY_VERSION_CHANGED` is a recorded refusal, as in SQLite.
- Entry and approval admission share one helper with SQLite's order and reasons, now including the decision-evidence
  time check (`ENTRY_EVIDENCE_OUTSIDE_SESSION`). The approval identity checks (`matchesApproval`, `readApproval`)
  live in `exec/paperOrders.ts` and are shared by both stores.
- Every approval mutation takes the settlement lock order (fence where SQLite asserts one, ledger, audit), so
  approvals and entries serialize. The owner's `order.approve` / `order.reject` audit rows are appended in the same
  transaction, before the outcome, as in SQLite; an approval carrying execution evidence is never closed.
- Paired tests: identical pending row; owner execution books rows identical to SQLite; owner rejection, consensus
  expiry and missing-decision expiry produce SQLite's rows and reasons; an owner refusal rejects the pending order;
  APPROVAL mode, a changed approval policy and owner audit parity are covered. Remaining F2 gaps: caller-supplied
  reconciliation/decision-evidence admission and gate output, and no two-connection concurrency test yet.

#### F1 increment 4: portfolio marks checkpoint (rehearsal only)

- `portfolio/marksContract.ts` holds the pure valuation (`valueOpenPositions`) and day/week/high-water projection
  (`projectedMarks`) moved unchanged from `portfolio/ledger.ts`; the SQLite ledger and `PostgresPortfolioMarks`
  (`portfolio/postgresMarks.ts`) both use it. Not wired to the runtime.
- The PostgreSQL checkpoint takes the settlement lock order (fence, ledger, audit), values open positions only from a
  caller-supplied executable mark read after the locks, writes nothing when any position cannot be marked, and checks
  the fence again before `COMMIT`. A mark that is not a finite, positive price counts as missing (in both stores).
  PostgreSQL is stricter than SQLite on a ledger row whose amount and exact units diverge (the checkpoint fails).
  Open positions are read in `opened_at, id` order in both stores so float sums are identical.
- Legacy-checkpoint funding history is ordered by `ts, amount_units` in both stores (PostgreSQL has no `rowid`): rows
  sharing a timestamp apply withdrawals first, the conservative reference. This changes SQLite only for same-millisecond
  deposit/withdrawal ties.
- `test/portfolio-marks-paired.test.ts`: identical marks for cash only, an open position and a legacy checkpoint with a
  same-timestamp deposit and withdrawal; nothing written for an incomplete valuation, a skewed clock or a lost lease.

#### F1 increment 5 (PHOENIX PH05): risk-policy persistence (rehearsal only)

- `risk/postgresPolicy.ts` ports `acceptPolicy`: owner only, schema-validated, append-only versions and the
  `risk.policy.accept` audit row in one transaction, under the settlement lock order (ledger, audit), so policy changes
  and settlements serialize. `postgresCurrentPolicy` reads the newest version.
- Shared unit helpers (lock order, audit append, request-clock bound) moved to `exec/postgresUnit.ts`, which writes no
  financial table, so PostgreSQL writers do not import each other (financial-writer inventory rule).
- `test/risk-policy-paired.test.ts`: identical version, policy and audit detail to SQLite; non-owner and invalid
  policies write nothing.

#### R1/R2 implementation increment: isolated shared-financial rehearsal

- The incumbent authenticated PAPER allocation route now locks, validates exact cash units and appends the ledger and audit record in one SQLite transaction. Optional UUID `requestId` supports audited matching-intent replay; conflicting reuse is rejected. Unkeyed legacy requests are still accepted as separate new requests (the existing UI does not persist a retry key). An HTTP retry with an uncertain outcome must reuse the original UUID, never create a new one. These are simulated allocations, not Privy wallet movements.
- `portfolio/postgresAllocation.ts` ports the same allocation contract into the dedicated isolated PostgreSQL rehearsal session. Until **all** financial writers adopt a common account-row lock, the rehearsal explicitly takes the ledger table lock then the audit table lock and commits both together. Neither the API nor the trading bot can import this adapter. Ambiguous commits poison the connection; reconcile in a fresh session with the original key. The replay verifies the recorded allocation and its neighboring audit links, not the entire audit history.
- `portfolio/postgresReconciliation.ts` executes the same core ledger, realized-PnL and fill/fee evidence checks as the incumbent SQLite store on a REPEATABLE READ, READ ONLY snapshot. Exact integer-unit totals are never converted through lossy driver values; negative cash fails reconciliation. This does not replace independent full position/stop/principal/unknown-order or audit-chain reconciliation.
- `PostgresLaneCheckpoints.scheduleDueGroup` creates independently committed protective, book-refresh, entry and background dispatch groups. Call protective groups independently, not by waiting for entry or research. `transportHealth` exposes database-clock dispatch ages, generation, completion and overdue running attempts under the exact fence; it is a low-frequency rehearsal diagnostic, **not** permission to enter or proof of executable position protection. Unknown or interrupted work stays quarantined until reconciled; hosted transport, durable market data, financial/memory writes and time-budget validation remain outstanding.
- No schema version bump, second ledger, autonomous authority, production deployment, paid plan change, or LIVE unlock. This advances P0/P1 but does not finish either, and the startup refusal remains active.


**Hosting feasibility check (2026-11-30):** a regular Vercel function has a bounded execution duration;
legacy Hobby cron is daily, and the beta Schedules minimum interval/jitter is 15 minutes. Vercel
Workflow (Fastify uses its build-time integration, not just TypeScript directive strings) can run
bounded checkpointed background work; at Hobby's 50,000 monthly events, one successful 15-second
step and sleep alone produces about 864,000 events per 30 days, before retries. Vercel Daemons
(beta) support continuously running worker processes but have ephemeral local files and no inbound
HTTP; a Hobby team has 420 GB-hours/month memory quota (1 GiB minimum instance consumes that in
about 17.5 days) plus CPU quota and service stops on exhaustion. A Daemon also requires a container
build. Do not add a container build or change deployment settings merely to experiment; verify
the team's current eligibility, plan, quotas, costs and deployment model first. Prefer a qualified
Vercel-native continuously running protection worker with PostgreSQL and bounded Vercel Workflows
for slower research and maintenance, or keep PAPER testing limited to an explicitly supervised
window if the present plan cannot deliver continuous protection. **No new subscription, Railway
deployment, ignored-build override, or DNS change is authorized by this proposal.** Quota exhaustion
must prohibit new entries and alert; it cannot be counted as uninterrupted protection.

Official capability references: [Function limits](https://vercel.com/docs/functions/limitations),
[Daemons limits](https://vercel.com/docs/daemons/limits),
[Workflow limits](https://vercel.com/docs/workflows/pricing),
[Schedules limits](https://vercel.com/docs/schedules/limits),
[Legacy cron limits](https://vercel.com/docs/cron-jobs/usage-and-pricing),
[Fastify Workflow integration](https://workflow-sdk.dev/docs/getting-started/fastify).
These are deployment options, not a declaration of an activated or verified hosted runtime.

After an import, `integrity-postgres`, `compare-postgres` and `rehearse-engine` check the imported schema (runbook
Phase A steps 4–6); they accept only a `mia_rehearsal_*` schema and never make PostgreSQL the writer.

The planned single-writer switch, its go/no-go checklist and the rollback procedure are in
[`docs/brainos/CUTOVER_RUNBOOK.md`](brainos/CUTOVER_RUNBOOK.md). It cannot be executed yet.

## Backup & restore
- Data lives in `$MIA_DATA_DIR/mia.db` (SQLite WAL). Set `MIA_BACKUP_KEY` in the server environment before the first Privy owner binding and before creating online or production backups. Set a 32-byte key as hex or base64 and retain a protected copy separate from backup files.
- Run `npm run backup -- create` to create and verify an encrypted snapshot before retention. Run `npm run backup -- verify <snapshot>` with the original backup key to verify a stored snapshot. Verification checks SQLite structure and foreign-key consistency before accepting a snapshot. Legacy plaintext snapshots remain readable for recovery. The backup and data volumes must support hard links for atomic publication. Use a service-account-private temporary directory on protected storage for local snapshot and verification work files.
- Preserve the original evidence signing key separately. If you use `MIA_EVIDENCE_KEY`, restore that same value. Otherwise restore `$MIA_DATA_DIR/evidence.key` with the database before startup. MIA requires a usable persistent key when online or using an explicit data directory.
- Migrations are append-only (`server/src/db/migrations.ts`). Roll back code by redeploying the previous commit together
  with a pre-upgrade backup.

## Incidents
| Signal | Meaning | Response |
|---|---|---|
| Red "stale data" banner | ticker feed > 60 s old | New entries auto-blocked by the data-quality gate. Check Connections Hub. |
| CRITICAL "Engine stopped: integrity check failed" | a takeover found a failed check (quick_check, schema, audit or decision-memory chain, ledger reconcile, protective stops); the engine released its lease and stopped, `/api/ready` stays 503 | Read the failed checks in the journal entry and `lastError` on the Autopilot page. Preserve the database and investigate before restarting; restarting alone re-runs the same checks and alerts again. |
| `UNRECONCILED_PAPER_ORDERS` | A paper order in `NEW` or `PARTIALLY_FILLED` survived outside an atomic OMS transaction. New paper entries are blocked across strategies. | Preserve the database. Reconcile the order with its fills, position and ledger before resuming. The pending-approval cancel action leaves these orders available for investigation. |
| `monitor` or `position protection` fails in `/api/ready` | The first check tracks the independent protection schedule. The second tracks open incidents where a position lacks executable market data. | Inspect the protection incidents in the Risk Center and restore fresh, executable depth. The engine skips new automated entries while the monitor itself is stale or failing. |
| `/api/ready` check `monitor` failing | the leader's last position-monitor pass threw, or none completed within three ticker intervals | Open positions are not being evaluated. Check `lastError`, then Risk Center → Verify/protect. |
| CRITICAL "Protection unverified" | an open position has no fresh price | Risk Center → Verify/protect. Consider Close if the venue is unreliable. |
| Daily/weekly/drawdown breaker | loss limit reached | Entries blocked until the next boundary or review. Do not raise limits to bypass. |
| Strategy auto-suspended | paper expectancy decayed | Review in Strategy Lab; re-promote only after revalidation. |
| Audit gate FAIL | hash chain broken | Treat as tampering: stop the server, preserve the DB, investigate. |

Emergency actions (Risk Center) are distinct: pause new orders · cancel pending entries · verify protection ·
emergency stop (pause + cancel + verify, **no auto-close**) · close all (step-up + typed confirmation).

## Going live (not available in this build)
Requires every gate on the Release Gates page: 30-day paper evaluation, independent security review, an isolated signer
and transaction firewall (Part 24), a live venue adapter, the Independent Release Auditor sign-off, then explicit owner
authorization.

For signal handling, lease-safe drain, and three-pass offline P0 evidence, see [BrainOS shutdown and release runbook](operations/BRAINOS_SHUTDOWN_AND_RELEASE.md).

### Canonical Vercel build configuration (inert, fail-closed)

The `miaai` project's Root Directory is `web`, so its configuration lives in `web/vercel.json` and its only
function in `web/api/` (a repository-root `vercel.json` would be silently ignored). It builds the real
application from the monorepo root: `cd .. && npm ci`, then `cd .. && npm run build` (web **and** the
compiled server, so every deployment proves the exact commit compiles), serving `web/dist` with an SPA
fallback that never captures `/api`. Every `/api/*` request, including `/api/stream`, is rewritten to
`web/api/runtime-gate.mjs`, a self-contained function that returns an uncacheable
`503 runtime_not_certified` (PAPER, LIVE locked) and never imports the server, reads credentials, touches
storage or calls a provider. It is a deployable placeholder, not a backend: sign-in, portfolio and Autopilot
stay unavailable on Vercel until the runtime gate above is passed, and the `server/src/config.ts`
serverless refusal is unchanged. The file declares no schedules, functions into `server/`, or environment
values. `npm run verify:infrastructure` runs `scripts/vercel-config.test.mjs` to keep these properties.
Because Fastify does not serve the static app on Vercel, `web/vercel.json` also sends the browser CSP; a server
test (`server/test/vercel-static-csp.test.ts`) keeps it identical to the server's Privy-enabled
`contentSecurityPolicy()`. Missing `/assets/*` files return 404 instead of the SPA shell, and `index.html` is
served `no-cache`.

`web/vercel.json` sets `ignoreCommand` to the verified helper below. A configuration-file `ignoreCommand`
takes precedence over the dashboard setting, which (2026-12-02) cancelled every `miaai` deployment,
including code changes. With this file, code changes build; only verified documentation-only previews
skip. A successful preview build is not cutover: DNS, production promotion, Privy origin changes and
Railway retirement still need separate owner approval.

**One Vercel project (owner directive, 2026-12-03).** `miaai` is the only project that builds this repository.
The duplicate `naokiri` (frontend) and `naokiri-server` (backend) projects held no environment variables and no
custom domains; both now skip every build in two independent ways: their dashboard Ignored Build Step is `exit 0`,
and `scripts/vercel-ignore-build.sh` (which `web/vercel.json` makes take precedence) skips any build whose
`VERCEL_PROJECT_ID` is not `miaai`'s, production included. Nothing was deleted; reverting either setting restores
the previous behavior. Deleting the two projects is irreversible and is left for explicit owner approval.

### Free research mode (Vercel Hobby + Neon free)

A research-only mode that makes the signed-in dashboard show real BrainOS evidence without the full engine. It does not
change the hard runtime gate: `server/src/config.ts` still refuses serverless runtimes and every other `/api/*` path still
answers from `web/api/runtime-gate.mjs`.

- **What runs.** A Vercel Schedule (`brainos-research` in `web/vercel.json`, `*/15 * * * *`, GET `/api/research-tick`)
  runs one bounded pass: the FAST research (DEX Screener profiles through `assessFastMemecoinResearch`) and the DEEP
  research (Binance USD-M public candles for BTCUSDT through `reconstructDeepFuturesResearch`). Each lane has a 12 s limit;
  a failed lane is stored as UNAVAILABLE with a fixed reason (`provider_unavailable`, `timeout`, `invalid_response`).
  `fapi.binance.com` is blocked from some US regions, so DEEP can legitimately read "Provider unavailable"; choose a
  non-US function region in Vercel if DEEP is wanted. FAST candidates are capped at 20 per snapshot.
- **Where it is stored.** Table `mia_research.snapshots` in the Neon database named by `MIA_RESEARCH_DATABASE_URL`
  (created idempotently by the tick). Rows older than 7 days are pruned each pass, always keeping the newest, so the 1 GB
  free tier is not filled. Use a Neon connection string (host `*.neon.tech`); TLS `verify-full` is forced. The URL must
  log in as the dedicated role `mia_research`; any other user (including `neondb_owner` or the wallet store's role) is
  refused, so the internet-facing research function never holds owner rights over the identity schema. Create it once
  as the owner, ideally in a separate Neon database: `CREATE ROLE mia_research LOGIN PASSWORD '...';
  CREATE SCHEMA mia_research AUTHORIZATION mia_research;` and grant it nothing else.
- **Who can read it.** `GET /api/research/latest` (rewritten to `/api/research-latest`) answers only a verified owner
  session (the same session check as sign-in; never cached) and returns 401 otherwise, 503 when the store is unavailable.
  The dashboard shows the capture time; a snapshot older than 45 minutes is labelled stale.
- **Public market data (read only).** `GET /api/market/candles` (Binance spot klines; `symbol`, `interval` 15m/1h/4h/1d, `limit` 1..500) and
  `GET /api/market/dex` (DexScreener Solana pairs incl. pump.fun/PumpSwap; optional `q`) are rewritten to `/api/market-candles` and `/api/market-dex`
  ahead of the runtime-gate catch-all. Same owner-session check and production-only gate as the research read; 20 s bounded in-memory cache,
  12 s upstream timeout, generic 502 on upstream failure. The dashboard falls back to them when the trading API fails. No trading, wallet or paper authority.
- **Environment variables (Production scope only).** `CRON_SECRET` (random, at least 16 characters; Vercel sends it as
  `Authorization: Bearer ...` to the schedule) and `MIA_RESEARCH_DATABASE_URL`. The tick does nothing unless
  `VERCEL_ENV=production`, the bearer token matches (constant-time) and both values are valid.
  `GET /api/research/latest` also refuses outside `VERCEL_ENV=production`, so a preview build never uses the credential.
- **Authority.** Research only: `rolloutMode: RESEARCH_ONLY`, `tradingAuthority: false`. It places no order, opens no
  paper session and never feeds the decision, risk or order paths; paper and live execution stay locked.
- **Limits.** Hobby allows schedules as often as every 15 minutes, with a fixed 15-minute jitter window, so a run can
  start up to 15 minutes after its slot. Path-target runs are not retried, and a run can occasionally be delivered twice
  (a duplicate snapshot is harmless: the newest capture wins). That is why the dashboard reports the capture time and
  labels a snapshot stale after 45 minutes. Neon free allows 1 GB of storage and 100 compute-hours per month per project.
  Each pass wakes the database, which then stays up for about five minutes before it scales to zero, so expect it to be
  awake about a third of the time: roughly 60 compute-hours a month at the minimum 0.25 CU size. Keep scale-to-zero on
  and the compute size at its minimum.
- **Why a path target.** Vercel recommends a private `function` target for new schedules. This mode uses a `path` target
  with a constant-time `CRON_SECRET` check because the function target needs the beta `@vercel/schedules` package and a
  `functions` trigger entry that cannot be verified offline. The tick does no provider or database work before the
  secret matches. Moving to a function target is a reasonable follow-up once it can be tested on a preview.

### Preview-only ignored build helper

`scripts/vercel-ignore-build.sh` is offline-tested and wired through `web/vercel.json`.
The Vercel command resolves the Git checkout root, checks the helper exists, and invokes
it with POSIX sh. Missing Git metadata or a missing helper deliberately requests a build;
no dependency on relative invocation depth or a second project configuration.
It returns **1 (build)** for production, unknown environments,
manual/redeploy ambiguity, missing/mismatched commit identities, shallow or
diverged history and any non-documentation change. It returns **0 (skip)** only
for a nonempty, verified preview diff consisting solely of README.md or
Markdown files under docs/. The existing infrastructure verification exercises
multi-commit histories, renames, force-build overrides, missing scripts, non-Git
contexts, nested Markdown and invocation from both package directories.

Production deployments always build. The helper cannot solve plan eligibility,
serverless financial transactions, queue cadence or the runtime lock. No
dashboard settings, DNS records or production promotions were changed.


### Workstream 0 stabilization (2026-12-02)

Concurrent repository revision `36cab2a` moved the Vercel configuration into the
canonical web project and a connected Vercel preview reached READY at that SHA.
The adjacent backend project's deployment was CANCELED and the duplicate frontend
was BLOCKED. READY means a static build completed, not successful trading backend
startup or a production cutover. Do not create a second deployment root for the
retired/duplicate projects to satisfy a preview check.

The inert gate additionally declares `gateState: "INERT_503"` and `liveLocked: true`;
these are unsigned deployment responses, not operational attestations. The existing
post-deploy verifier has a credential-free observation mode for this exact state:

```sh
npm run verify:post-deploy -- --inert https://<approved-preview-origin> EXPECTED_GIT_SHA
```

It accepts only nine sampled GET routes returning the expected uncacheable 503
JSON and matching declared SHA, never sends owner or machine credentials, and
returns exit 2 (BLOCKED) even when all observations match. The normal signed
runtime diagnostic retains its distinct contract. A signed hosted diagnostic
cannot be safely allowed through the inert gate until the approved runtime
and durable cross-invocation nonce/replay handling exist. No preview protection
bypass, secret, DB connection, wallet operation, scheduler or execution endpoint
is introduced.
