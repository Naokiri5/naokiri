> Filed from the owner's Phase 12 (Project NEXUS) blueprint, 2026-12-03, typography normalized to ASCII.
> It supplements Project ONE; the live status of each package is kept only in
> `PROJECT_ONE_UNIFIED_MIGRATION.md` section 7a (N-ID map). This file is a proposal, not an implementation record.

# MIA BrainOS - Project NEXUS | Phase 12
## 100 engineering enhancements across the existing architecture

**Date:** December 3, 2026 (Manila). **Purpose:** implementation-ready enhancement blueprint for Claude and Codex; supplement Project ONE V3, do not introduce a competing architecture. This is an engineering proposal, not an implemented or certified release. The 100 items are improvements, wiring fixes and verification tasks, not 100 new engines or findings verified to be absent.

## 0. Source baseline and critical dependencies

Repository: https://github.com/Naokiri5/naokiri ; integration: https://github.com/Naokiri5/naokiri/pull/140. Inspected current handoff: [Project ONE register](https://github.com/Naokiri5/naokiri/blob/naokiri/jolly-wozniak-8q7ial/docs/engineering/PROJECT_ONE_UNIFIED_MIGRATION.md). Source taxonomy: [64-component inventory](https://github.com/Naokiri5/naokiri/blob/naokiri/jolly-wozniak-8q7ial/docs/BRAINOS_V2_COMPONENT_INVENTORY.md), [master architecture](https://github.com/Naokiri5/naokiri/blob/naokiri/jolly-wozniak-8q7ial/docs/BRAINOS_MASTER_ARCHITECTURE.md). Inventory dates to Nov 25; do not blindly treat stale statuses (particularly Railway, order flow, bundles, QCI and cognitive imports) as present-day truth. Current integrated #140 includes PRs #145 (bounded DEEP order flow) and #146 (cognitive/worker integrity, QCI and REFLEX). Current register reports rehearsal PostgreSQL exit and entry settlements, but risk admission, approval/rejection, bundles, policy and marks still open; F2 single-writer switch and paired replay not started, R1/R2 restart-safe identity and durable dispatch not started. Claude owns F1/F2 and then R1/R2; Codex independently verifies all (V1). Preserve shared file ownership and recheck register before work. Do not let the older roadmap's ownership override this newer register.

Latest prior inspected Vercel preview on `3565d76` is READY, not proof of functional backend. Project `miaai` only. Current interface baseline is Atelier V29 Adaptive Motion website version 44, not yet in GitHub; actual source/export required. Repo holds Atelier V22 + Brand V4. No redesign from descriptions. Required external prerequisites: approved PostgreSQL provider, measured continuous protection runtime under approved hosting constraints, encrypted source snapshot and migration, configured Privy and Cloudflare cutover. Vercel runtime gate remains fail-closed until qualified. PAPER current executable spot lane; FAST and DEEP research-only until individually qualified. TESTNET requires separate sandbox capabilities and evidence; LIVE locked.

The first 64 rows N01-N64 retain the numbering of the existing 64-responsibility matrix. N65-N100 add integration, foundation, UI, security and operational work to that map. Some tasks overlap Phase 11 intentionally: link their identifiers to the already assigned work package rather than implementing twice. P0 = prerequisite/invariant; P1 = next quality/scale improvement; P2 = enhancement after safety and runtime gates; P0-fast/P0-deep = blocker only for that respective research-to-execution qualification. Every implementation must first inspect current call sites, tests, owner, PRs and scope. If already complete, verify and reuse. Do not change source or build duplicate engines on the basis of an old inventory.

## 1. Architecture and explicit authority boundaries

```mermaid
flowchart TD
    S[Provider adapters and authentic source data] --> G[Normalized market fabric and quality gates]
    G --> F[Versioned market snapshot and FeatureEngine]
    F --> W[Worker scheduler and typed task packets]
    W --> Q[QCI committed evidence and dissent]
    Q --> D[Canonical decision and qualified strategy]
    D --> R[Risk and mandate authorization]
    R --> O[OMS and durable reservation]
    O --> A[PAPER or qualified sandbox adapter]
    A --> T[Verified fills and exact settlement]
    T --> P[(PostgreSQL financial ledger and position state)]
    P --> C[Reconciliation and verified DITAS outcome]
    C --> M[Calibration and strategy qualification]
    M -. verified evidence only .-> D
    S --> X[Independent protection REFLEX]
    P --> X
    X --> O
    J[Durable lane dispatch and lease] --> W
    J --> X
    K[Independent watchdog] --> J
    K --> X
    P --> E[Durable event projections]
    Q --> E
    E --> U[Authenticated Atelier V29 UI]
    U --> H[Owner Run or Close session command]
    H --> J
```

One financial writer; one risk gateway; one session authority; one strategy registry; one market normalization path; one order lifecycle. Workers produce research evidence and bounded vetoes; frontend and Trader Joe do not control strategy or sign orders. Policy is deterministic. Independent protection has risk-reducing-only capability, and failures prevent new entries without concealing open exposure. The watchdog cannot issue trades, clear owner emergency stop or certify release. No autonomous change of risk authority, credentials, financial scope, software release or fund transfer. Do not merge unfinished scopes.

## 2. Data engineering: canonical flow and data products

| Layer | Canonical data contract (logical) | Ownership | Required quality gate |
|---|---|---|---|
| Ingress | source, venue, instrument, event and receive time, sequence/trade ID, raw evidence reference, schema version | providers + market/fabric | sequence continuity, authenticity, bounds and explicit stale/quarantine state |
| Normalized market truth | snapshot version, instrument metadata, bid/ask/depth, finalized bars, source quality, gap status, freshness deadline | market/store, quality, tradeBars, orderFlow | same replay input produces same truth; no crossed/gapped/stale book used for entry |
| Feature snapshot | immutable ID, lookback/watermark, version, source digest, calculation timestamps, missingness flags | features/indicators | no look-ahead, no invalid features, one compute per matching snapshot |
| Worker task and evidence | task ID, role/version, environment and market scope, candidate, context hash, deadline, packet digest, support/dissent/abstain and limitation | workers | exact correlation with task and snapshot; unknown or late evidence cannot authorize |
| QCI and decision | committed receipt, cohort, correlated support, mandatory veto, strategy passport/version, evidence expiry, reason codes | qci, decision | persist before authorization; revalidate exact receipt and freshness at OMS |
| Session and risk | account/environment, mandate and risk policy version, lease epoch, capital/exposure, current protection proof | ops, risk | current owner, fencing, policy and available capital verified inside transaction |
| Intent/order/fill | stable client intent ID, scope, reservation, order state, deduped fill ID, exact monetary units, fee, venue evidence | exec, portfolio | absent acknowledgment is UNKNOWN, never inferred absent; financial writes are atomic and idempotent |
| Ledger, position and reconciliation | exact entries, order/fill IDs, revision, open quantity, settled outcome, incident evidence | portfolio, exec | exact per-order/per-asset equality; diverged truth blocks new entries |
| Learning | closed outcome IDs, original decision receipt, verified P&L label, strategy version, data/version splits | ditas, lab, knowledge | no synthetic or unresolved outcome used to self-promote |
| Operational proof | session/epoch, lane/deadline, committed checkpoint, independent observation, incident delivery receipt | ops, core, qa | monotonic generation, fresh protection, independent verified receipt |
| UI projection | authorized view DTO, snapshot revision, cursor, source freshness, mode, error/reason, units | api, web | only server-derived scope; no financial calculations from stale local cache |

Use existing types and migrations; these are fields to map, not a second envelope, database or message bus. Persist only business-critical events and evidence; sample/aggregate replaceable research telemetry. Raw payloads are bounded, provenance retained, content untrusted. Distinguish at-least-once transport from exactly-once *business effects* via transactional idempotency. Use validated schemas, parameterized queries, exact money types, scopes and time semantics. Exchange event time, server receive time, monotonic local durations and database clock are distinct; record all relevant times, never extend stale evidence merely to make a trade pass.

## 3. 100 concrete enhancement packages

Each row has a canonical location, proposed enhancement and objective verification. Paths relative to `server/src/` unless noted; inspect latest exact source before editing. Work in dependency order below, not row count. P0 items fail closed. Research-only rows do not grant execution rights.

### A. Central intelligence and orchestration (existing responsibilities 1-8)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N01 P0 | Kernel - `bot/bot.ts`, `knowledge/brain.ts` | Thread a versioned cycle/task correlation ID through existing bounded ticks, evidence, decision and OMS. No giant transaction across network calls. | One cycle can be traced from scheduling to verified outcome; duplicate tick has one business effect. |
| N02 P0 | Durable session - `ops/durableSession.ts`, `tradingMandate.ts` | Persist restart-stable runner identity, generation, authority scope, expiry, drain and takeover proof. | Restart process mid-session; stale runner cannot mutate; owner halt stays latched. |
| N03 P1 | Cognitive router - `decision/think-router.ts` | Route by verified capability, market type, mandate and budget; distinguish PAPER/TESTNET/LIVE from FAST/DEEP research. | Unsupported lane, instrument or environment receives explicit BLOCKED, never fallback execution. |
| N04 P0 | Event bus - `core/bus.ts`, `fabric/contracts.ts` | Add schema/version/scope validation to canonical business topics and transactional durable dispatch only where needed; retain ephemeral bus for local UI hints. | Reject malformed/cross-scope events; duplicate delivery and restart replay preserve one effect. |
| N05 P1 | Registries - `knowledge/capabilityGraph.ts`, `knowledge/cognitive/registry.ts`, `workers/registry.ts` | Derive dependency/capability and liveness status from actual import/run receipts rather than self-reported labels. | Every responsibility and role maps to owner, inputs, consumers, tests and status; unavailable inputs show blocked. |
| N06 P0 | Health supervisor - `ops/readiness.ts`, `integrity.ts` | Compose generation-bound DB, market, lease, protection, scheduler and reconciliation readiness; separate liveness from readiness. | HTTP health may be up while readiness is false; stale/wrong-generation proofs deny entry. |
| N07 P0 | Scheduler - `bot/bot.ts`, `workers/laneScheduler.ts` | Keep HOT protection capacity separate, enforce deadlines, queue caps, in-flight dedup, starvation protection and WARM/COLD backpressure. | Saturate research; protection remains within existing deadline or fail-closed entry block activates; no claim of preemption. |
| N08 P0 | State transitions - `durableSession`, `exec/oms.ts` | Centralize legal transition rules behind existing CAS and fence checks for session, order and position; no parallel state machine. | Fuzz illegal transitions, repeated closes, unknown and stale versions; no mutation. |

### B. Market perception and chart intelligence (9-16)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N09 P1 | Gateway - `providers/*`, `providers/http.ts`, `market/fabric.ts` | Shared adapter interface with capability, rate budget, timeout, data license, reconnect and health. Stream only where verified provider supports it; bounded polling otherwise. | Disconnect/throttle/malformed response; bounded retries and explicit unavailable state, never synthetic source. |
| N10 P0 | Normalization - `market/fabric.ts`, `market/store.ts` | Canonical venue/instrument mapping, exact tick/lot precision, event ordering and snapshot/delta continuity. | Duplicate/out-of-order/conflicting sequence fixtures restore via valid resnapshot; no wrong instrument mixing. |
| N11 P0 | Data quality - `market/quality.ts`, `chart/analysis.ts` | Field-specific freshness, future time bounds, clock uncertainty, candle age, gap and executable depth checks; preserve quality verdict on every decision. | Stale candle with fresh quote fails evidence qualification; crossed book and missing depth block entry. |
| N12 P1 | Candle builder - `market/tradeBars.ts` | Connect authorized real feed to existing finalized trade bars; event-time watermark, late-event quarantine, deterministic aggregation. | Replay same source IDs twice; same finalized bars and features, no overlap/double count. |
| N13 P1 | FeatureEngine - `features/indicators.ts` | Incremental calculation, immutable snapshot key by data/version/scope, bounded cache/ring buffer, shared feature results for roles. | Incremental vs batch golden parity; no look-ahead or NaN; compute once per key. |
| N14 P2 | Structure - `chart/analysis.ts` | Produce versioned explanatory support/resistance and structure context with uncertainty; no extra vote. | Identical finalized candles yield identical output; unconfirmed bar cannot affect evaluation. |
| N15 P1 | Order flow - `market/orderFlow.ts`, `tradeBars`, `whales/prints.ts` | Extend already integrated #145 research, correct validity window versus measured poll/event latency and published-cell cap. Retain coverage and provenance, do not simply lengthen expiry. | Stale/gapped/overlap fixtures cannot support execution; bounded memory; accurate sampled vs streaming label. |
| N16 P1 | Regime - `regime/regime.ts` | Add uncertainty and hysteresis to existing classification; define insufficient evidence/transition state; bind regime version to eligibility. | Replay rapid regime changes without thrashing; uncertain regime triggers abstention where required. |

### C. FAST memecoin intelligence (17-24; research until qualified)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N17 P0-fast | Discovery - `market/flinQueue.ts` | Use authenticated/publicly authorized launch observation source when available; dedup by chain/mint/pool and maintain expiry. | Resubscription replay produces one candidate, quarantine on invalid source. |
| N18 P1 | Screening - `flinQueue`, `choice/dualResearch.ts` | Staged cheap-to-expensive safety screens, bounded candidate queue and provenance. | Burst overload stays bounded; unsafe/unverified candidates never become eligible. |
| N19 P1 | Volume velocity - `market/volumeSpike.ts` | Connect finalized source trades to existing exact-unit volume/velocity features; distinguish sparse/warmup from zero. | Replay late/duplicate trades, measured sample coverage; no false observed acceleration from missing data. |
| N20 P1 | Authenticity - `market/volumeSpike.ts` | Add only provider-supported cluster/concentration and churn features; mark unknown instead of guessing relationships. | Synthetic wash-like fixture and unlabelled wallets distinguished; no fabricated wallet attribution. |
| N21 P0-fast | Liquidity - `market/quality.ts`, `safety/safety.ts` | Verify executable buy/sell route evidence, fees, impact and quote expiry using approved provider adapters. | Missing or invalid sell route blocks eligibility; quote expiry during decision fails authorization. |
| N22 P0-fast | Token security - `safety/safety.ts` | Typed on-chain authority and token extension checks if verified RPC capability exists; unknown security fails closed. | Fixture with unsupported extension, mutable authority, unavailable data; no unsupported token execution. |
| N23 P2 | Large participant evidence - `whales/prints.ts` | Classify exchange print vs on-chain account evidence; time and cluster provenance, no fabricated identities. | Missing wallet-level source shown unavailable; prints retain accurate scope. |
| N24 P1 | Opportunity ranking - `decision/scoring.ts`, `choice/dualResearch.ts` | Extend existing research scoring with verified safety, liquidity, uncertainty and cost eligibility; do not create second decision maker. | Unsafe candidate ranks ineligible regardless of score; replay ranks reproducibly. |

### D. DEEP futures intelligence (25-32; research until qualified)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N25 P1 | Timeframes - `market/scanner.ts`, `chart/analysis.ts` | Align only finalized bars across supported timeframes and exchange instrument definitions. | Boundary and missing candle tests reject temporal leakage and mixed symbols. |
| N26 P2 | Statistics - `features/indicators.ts`, `portfolio/correlation.ts` | Robust rolling scaling, sample coverage, confidence ranges and correlation stress; no second feature store. | Known distribution fixtures; missing/short samples abstain; deterministic replay. |
| N27 P2 | Forecast - `ditas/calibration.ts`, `forecastVerifier.ts` | Version prediction horizon, probability bins, uncertainty and expiry; evaluate held-out predictions versus actual outcomes. | Brier/calibration and coverage measured on chronological holdout, no unsupported directional claim. |
| N28 P1 | Registry - `lab/strategies.ts`, `ditas/passports.ts` | Version instrument/timeframe/regime/cost and evidence scope; promotion policy binds exact passport. | Unauthorized version and expired passport rejected; existing eligible spot behavior unchanged. |
| N29 P1 | Selection - `decision/engine.ts`, `choice/arbitration.ts` | Compare compatible, qualified candidate evidence; shadow arbitration stays advisory, explicit WAIT. | No compatible qualified strategy yields WAIT; mixed market scopes rejected. |
| N30 P1 | Derivative data - `providers/binanceFuturesMarketTruth.ts`, `binanceFuturesResearch.ts`, `choice/dualResearch.ts` | Connect funding/OI/basis/mark/contract metadata to existing bounded research with freshness and provenance; verify what is already wired. | No conflation of mark, index and executable price, wrong-contract fixtures rejected. |
| N31 P0-deep | Margin/liquidation - existing `portfolio/`, `risk/` | Design separately qualified futures accounting under canonical portfolio/risk authority; verified venue semantics for margin, maintenance, fees, funding and reduce-only; never use spot sizing. | Sandbox/fixture margin invariants and liquidation stress; disabled until independent qualification. |
| N32 P2 | Scenarios - `chart/scenarios.ts`, `knowledge/cognitive/deepCycle.ts` | Verify current #146 imports; if still disconnected, wire bounded research-only cycle to canonical research lane or defer/remove with owner review. | Real invocation receipt; malformed/model hostile input and deadline fault cannot reach OMS. |

### E. Decisions and capital protection (33-40)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N33 P0 | QCI - `qci/coordinator.ts`, `committedEvidence.ts` | Preserve correlation groups, mandatory dissent, risk/execution zero predictive support; verify candle freshness and correctly classify liquidity conditions as non-predictive when appropriate. | Missing mandatory evidence, duplicate correlated packets and late receipt cannot inflate permission. |
| N34 P0 | Decision commitment - `decision/engine.ts`, `commitment.ts` | Bind exact committed receipt, instrument, strategy, policy, scope, generation and expiry; OMS verifies persisted evidence, not transient report. | Tampered digest, wrong scope, stale receipt and changed policy denied. |
| N35 P1 | Cost-aware evaluation - `decision/scoring.ts` | Research-only calibrated net expectancy and uncertainty after realistic costs, failure and liquidity; only qualified policy can use it. | Cost exceeds uncertain benefit => abstain; negative/low-coverage fixtures no promotion. |
| N36 P0 | Risk governor - `risk/gate.ts`, `risk/policy.ts` | Port same deterministic policy and scope to canonical SQL transaction; recheck latest lease, mandate, capital, exposure and protection at admission. | Concurrent attempts cannot exceed budget, risk rule parity across adapters with equivalent inputs. |
| N37 P0 | Capital allocation - `portfolio/allocation*`, `risk/quantity.ts`, `ops/tradingMandate.ts` | Exact units, available vs reserved vs allocated, account lock and session loss latch. | Concurrent allocation/retry cannot double credit or overspend; lost acknowledgment reconciliation. |
| N38 P0 | Exposure - `portfolio/correlation.ts`, `risk/gate.ts` | Aggregate open plus reserved risk and correlated exposure by account/market; stress stale marks conservatively. | Concurrent related exposure cap and stale marks deny entry, protect existing positions. |
| N39 P0 | Circuit breaker - `risk/gate.ts`, `ops/` | Persist owner halt, data/stale protection and drawdown latches; separate entry block from authorized protection. | Crash/restart does not clear halt; open positions remain visible/protected. |
| N40 P0 | Authority gate - `api/auth`, `api/routes.ts`, `security/privy.ts`, `stepUp.ts` | Verify owner identity, scopes, CSRF/origin, MFA and command-idempotency server-side. | Invalid owner, expired session and replay fail; Trader Joe cannot invoke mutations. |

### F. Heart: execution and position management (41-48)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N41 P0 | OMS - `exec/oms.ts`, `paperOrders.ts` | Complete F1 PG port with shared domain contracts, all approval/rejection/admission/settlement and existing SQLite semantics. | Paired real PG16/SQLite revenue-neutral exact replay by order, fee, ledger, positions and audit. |
| N42 P0 | Reservation - `exec/`, `portfolio/ledger.ts` | Reuse existing atomic paper and bundle contracts; durable reserve for external sandbox intent before submission; maintain uncertain remainder until verified terminal state. | Crash/lost ACK leaves reservation intact; duplicate execution/settlement impossible under tested concurrency. |
| N43 P1 | Adapter port - `exec/demoLiveParity.ts`, canonical OMS boundary | Verify current interface before extension; separate PAPER and qualified TESTNET adapters, stub LIVE denial, no hidden fallback. | Contract conformance, malformed/replay ACK, environment mismatch and no live egress. |
| N44 P1 | Quality - `ditas/execution.ts`, `exec/oms.ts` | Preserve timestamped book reference, expected vs actual/explicitly simulated fills, slippage and fees; benchmark by route and quality. | Every finalized fill carries correct provenance/cost; simulated never labeled actual venue fill. |
| N45 P0 | Bundle coordinator - existing `choice/dpbm.ts`, PAPER bundle contracts, OMS | Extend already integrated bundle lifecycle, atomic combined reservation and explicit failed/partial-leg compensation rules; no new OMS. | Second-leg failure cannot overcommit or release uncertain reservation; replay exact leg totals. |
| N46 P0 | Reconciliation - `exec/recovery.ts`, `portfolio/calendar.ts`, `postgresReconciliation.ts` | Interpret UNKNOWN correctly, verify exact per-order/currency quantities, reconcile externally only with authorized sandbox read access. | Lost ACK, partial fill, cancel race and missing history remain uncertain until authenticated proof. |
| N47 P0 | Supervisor - `exec/oms.monitorPositions`, `ops/protectionHealth.ts` | Independent durable REFLEX invocation, current lease/epoch, recent executable depth, risk-reducing-only scope; alert when protection unavailable. | Kill scan/QCI worker; independent protection still evaluates or blocks entries and alerts; no invented close. |
| N48 P1 | Exit engine - `lab/exits.ts`, existing OMS | Version exit policy and deterministic priority, partial exits/breakeven only if qualified; prevent competing closes, never force sale from stale price. | Simultaneous triggers, partial fill and stale policy have one legal transition and correct remainder. |

### G. Memory and learning (49-56)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N49 P1 | Working memory - `knowledge/cognitive/internalProcesses.ts`, `market/store.ts` | Bounded, snapshot-scoped context, expiry and invalidation; separate derivation from authority. | Restart rebuild from same persisted truth; stale context not reused. |
| N50 P1 | Episodic memory - `ditas/memory.ts`, `journal/journal.ts` | Link decision, evidence, order, recorded incident and verified settlement once per lifecycle; avoid unbounded summaries. | Duplicate event updates one episode; no missing or altered financial truth. |
| N51 P0 | Semantic memory - `knowledge/`, cognitive `books.ts` | Treat documents/retrieved snippets as untrusted data; isolate instructions, typed evidence plus citations, no tools/secrets/order authority. | Prompt injection and malicious retrieval fail safely; unsupported claims remain hypotheses. |
| N52 P1 | Procedural memory - `risk/policy.ts`, `lab/strategies.ts` | Store versioned strategy and policy decisions with immutable provenance and rollback; recommendations cannot mutate authority. | Replay versions deterministically; model cannot alter live policy. |
| N53 P0 | REFLEX - `internalProcesses.assessAutonomicProtection`, protection lane | Observational cognition consumes protection proof; only existing OMS risk-reducing path acts. | Cognitive timeout cannot block independent protection; no parallel exit writer. |
| N54 P1 | REFLECT - `internalProcesses.summarizeLearningEvidence`, `choice/dpbm.ts` | Verify importer after #146; connect bounded post-close review using settled evidence, not elapsed open position. | Duplicate outcome once-only; simulated/unverified data clearly distinguished. |
| N55 P0 | Learning linker - `ditas/tradeOutcomes.ts`, `exec/fillEvents.ts` | Join original decision/QCI to reconciled actual or explicitly paper fill and settled outcome; verify exact identity. | Opposite-signed offset or tampered per-order quantities fails even if aggregate matches. |
| N56 P2 | Challenger - `lab/lab.ts`, `qa/gates.ts`, `knowledge/cognitive/coldLane.ts`, `genomes.ts` | Bound experiments, compare held-out baselines, version candidate passports and allow promotion only through approved eligibility. | Cold research cannot self-promote, leak future data or generate an order. |

### H. Reliability and operational infrastructure (57-64)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N57 P1 | Historical streaming - `lab/tape-reader.ts` | Backpressure, bounded batch size, checksum/manifest and record ordering across large datasets. | Corrupt/reordered tape rejected; memory bounded as history grows. |
| N58 P0 | Replay - `lab/eventReplay.ts` | Pin source data, code, schema, strategy/policy versions and clock; feed same canonical pipeline; compare hashes and financial outputs. | Same fixture repeated on clean state gives identical business result, divergence explained. |
| N59 P1 | Evaluation - `lab/backtest.ts`, `lab/lab.ts` | Add realistic venue-specific costs, spread, partial fills, failed exit assumptions and holdout evaluation as research evidence. | No look-ahead; costs and stress reported; test alone never qualifies live operation. |
| N60 P1 | Telemetry - `core/latency.ts`, `qhef/qhef.ts` | Correlate queue wait, source ingestion, feature compute, worker, QCI, risk, DB lock, OMS and dispatch distributions. | p50/p95/p99 by stage and scope, missing samples visible; report benchmark revision and environment. |
| N61 P0 | Recovery - `ops/lease.ts`, `ops/shutdown.ts`, `exec/recovery.ts` | Crash-point and watchdog-triggered investigation; fence stale writes; reconcile on restart; do not auto-clear owner halt. | Kill at each prepare/commit/dispatch/ACK point; tested no duplicate effects/lost proof. |
| N62 P0 | Audit - `core/audit.ts`, `ops/leaseWitness.ts` | Transaction-compatible audit append with serialized chain, version and scope; wire witness only if justified after current import audit. | Mutation/deletion, wrong scope or concurrent append detected; no uncommitted audit success. |
| N63 P0 | Runtime - `bot/bot.ts`, `ops/postgresLease.ts`, `postgresLaneCheckpoint.ts` | Replace dependence on long-lived web process with qualified bounded invocation transport; stable runner identity after F1/F2; measure plan capacity and independently schedule protection. | Real hosted restart, duplicated schedule, bounded tick and no browser dependence. If plan inadequate, keep gate. |
| N64 P0 | Certification - `qa/gates.ts`, `qa/`, parity contracts | Exact SHA, schema, environment, real PG checks, independent supervision, prospective PAPER, sandbox-specific evidence; independent review. | No green preview/mock/skipped gate can unlock trading. LIVE locked until separately authorized. |

### I. Financial foundation and data engineering (65-76)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N65 P0 | F1 writer inventory - `db/db.ts`, `exec/`, `portfolio/`, `risk/policy.ts` | Enumerate all writers including entry/exit, approval/reject, bundle, marks, fees, recovery, audit; port omitted writes with pinned PG connection. | Every runtime mutation in authority scan accounted for; actual PG transactions match SQLite. |
| N66 P0 | Exact money - `portfolio/money.ts`, ledger contracts | Keep bigint/fixed unit precision through DB/JSON boundaries; explicit units/scale and conservative rounding at documented boundaries. | Extremely small/large/edge values and fees yield exact expected balances; no unsafe Number conversion. |
| N67 P0 | Locks and fencing - `ops/postgresLease.ts`, financial repos | Use existing permanent epoch and canonical deterministic lock order; database-time lease and CAS. Bound retries, never carry lock over network. | Independent PG connections race/expire/take over; stale writer fails, deadlocks do not double mutate. |
| N68 P0 | F2 active writer - `ops/storage.ts`, `db/` | Explicit persistent backend mode and single financial authority switch after parity, backup and owner approval. No dual writes. | Split-brain configuration fails closed; deterministic transition with compatible rollback. |
| N69 P0 | Env/account identity - `portfolio/accountIdentity.ts`, `core/mode.ts`, DB | Enforce server-derived environment, account, venue and instrument on durable keys and repository queries; separate credentials and scoped roles. | Cross-account/environment ID guessing and collisions fail. |
| N70 P0 | Idempotency - financial repos, session commands | Persist command/intent identity + scope + payload hash and result atomically; reuse key on ambiguous commit. | Retry same identity gets original result; mismatched payload conflicts; no duplicate debit. |
| N71 P0 | Durable dispatch - `ops/laneCheckpoint*`, PG repositories | Transactional outbox/claim, attempts, deadlines, fence, cursor and disposition using canonical events. | Crash before/after commit and dispatch, duplicate wakeup preserve one effect; failed delivery observable. |
| N72 P1 | Query performance - `portfolio/calendar.ts`, `db/migrations.ts` | Use existing reconciliation indexes, `EXPLAIN` with realistic sizes; maintain transactionally updated incremental projection plus independent full reconciliation. | Per-order entry work bounded with growing history; full replay matches projection. |
| N73 P1 | Persistence lifecycle - `ops/storagePaths.ts`, `backup.ts`, evidence store | Classify raw, normalized, derived, operational and financial data; bounded retention for replaceable data, durable financial/audit evidence preserved. | Storage growth measured, replay/restore still meets evidence requirements; no destructive deletion by default. |
| N74 P0 | Migrations - `db/migrations.ts`, `ops/postgresMigration*`, `migrationInventory.ts` | Claim append-only migration versions; use staged dry run, schema/row/digest manifest, validate exact semantic balance and audit. | Restore source snapshot to isolated test DB and reconcile; migration retry/rollback test. |
| N75 P0 | Backup/recovery - `ops/backup.ts`, existing CLI | Encrypted consistent source snapshot, secure key configuration, protected backup manifest, recovery drill retaining all post-snapshot financial evidence. | Verify actual restore RPO/RTO and subsequent ledger; no restore that discards authoritative fills. |
| N76 P0 | DB access and pooling - config, PG repos | Use approved TLS, least privilege migrator/writer/read roles, bounded pool/transaction timeout and environment separation suited to hosting. | Exhaust pool/lose connection; safe retry and protection/entry isolation; no production test credentials. |

### J. Performance, connection and interface (77-88)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N77 P1 | Provider backpressure - `providers/http.ts`, runtime | Allocate provider rate budget by lane, cooldown with jitter, coalesce equivalent market reads, abort deadline-bound requests. | 429/reconnect storms neither overwhelm memory/network nor starve protection. |
| N78 P1 | Task execution - `workers/runtime.ts`, `taskPolicy.ts`, `laneScheduler.ts` | Preserve existing 16-slot/6-HOT reservation unless measured safe change; dedup by context hash, bounded deadline, isolate expensive computation. | Saturated WARM/COLD workload cannot occupy reserved capacity; distinguish actual CPU isolation from scheduling priority. |
| N79 P1 | Worker result quality - `workers/reliability.ts`, `effectiveness.ts`, `qci/supportDiscount.ts` | Measure coverage, useful contribution and failure classes, calibrate reliability only with verified outcomes; treat capacity and transient deadline distinctly. | Missing/unavailable/late roles not counted as prediction; no quarantine from capacity-only event. |
| N80 P1 | Data retrieval - `market/store.ts`, `features/`, `api/routes.ts` | Share immutable snapshot/cache by scope and version, paginate large history, avoid repeated calculations and N+1 database reads. | Same snapshot reused; cache invalidation tested; no cross-scope data leak or stale entry proof. |
| N81 P1 | Isolation/cognitive budget - `knowledge/cognitive/`, runtime | Bound retrieval tokens, tool calls/model latency, fallback deterministic evidence/WAIT, run noncritical deep work outside hot path. | Model outage, long response or malicious input cannot block protection or grant authority. |
| N82 P0 | Shared API contracts - `server/src/api/routes.ts`, `web/src/api.ts` | Reuse existing route families, version DTO/validation, stable error codes, authoritative stale/blocked state; no duplicate Express server. | Contract test every critical query/command; bad scope rejected and client displays real error. |
| N83 P0 | Streaming view - existing `api/stream`, `core/bus.ts`, `web/src/api.ts` | Persist scoped event cursor/projection, support resume and snapshot fallback; bounded streaming or polling under host capabilities. | Browser reconnect and server restart reproduce latest view without duplicate presentation or leaked data. |
| N84 P0 | Atelier V29 migration - `web/` | Import exact owner-approved version 44 export; keep V4 bear, wordmark, brand, artwork and routes; reconcile styles/assets in existing workspace. | Golden screenshots/responsive/accessibility tests and functioning controls; source provenance known. |
| N85 P0 | Autopilot - `web/src/pages/AutopilotSession.tsx`, session routes | Run/Close only as routine session controls; render pending/active/draining/suspended via server authority. Idempotent retry, no browser timer. | Reload/tab close, lost ACK and double click maintain same session; blocked runtime visibly unavailable. |
| N86 P1 | BrainOS Explorer - existing intelligence pages | Show 100 registry roles (not 100 processes), real task receipt timings, support/dissent/abstain, unavailable dependency and component connection status. | Unregistered/disconnected/provider-blocked role never displayed as active; evidence links are valid. |
| N87 P0 | Smart Portfolio - existing account/trading pages, `portfolio/` | Render exact units, reserved/available cash, positions and reconciled P&L from canonical ledger; minimize financial state in sessionStorage. | Partial/rejected settlements and reload match server truth exactly; no sensitive/local authority. |
| N88 P1 | Trader Joe & motion/performance - `joe/`, existing web pages/styles | Read-only scoped assistant, evidence citations, bounded conversation; preserve V29 motion with reduced-motion, lazy heavy views and responsive rendering. | Prompt injection cannot mutate; keyboard, mobile, reduced motion and API outage usable. |

### K. Security, qualification, supervision, release (89-100)

| ID / priority | Responsibility and canonical owner | Implementation / connection | Acceptance test |
|---|---|---|---|
| N89 P0 | Privy identity - existing `security/privy.ts`, `web/src/privy/` | Migrate owner DID binding from verified source backup; exact allowed origin, secure session cookies and existing 2FA/step-up; no credential exposure. | Owner/non-owner, expired token, origin and revoked session tests; actual staging identity flow verified. |
| N90 P0 | Permission segmentation - `security/`, `exec/authorization.ts` | Least privilege: read-only assistant, market provider, runtime, protection-only worker, watchdog, migrator; negative route/secret access. | Unauthorized actor cannot submit, widen scope, move funds or change release policy. |
| N91 P0 | Input and supply-chain security - API, knowledge, CI | Strict schemas, payload limits, output handling, CSRF/CSP, prompt injection tests, dependency/secret scan; fix material review threads. | Malicious source/retrieval/request cannot exercise privilege, no critical/high review blockers. |
| N92 P0 | Independent watchdog - `ops/watchdogProtocol.ts`, `watchdogHealth.ts`, infra sentinel | External qualified scheduler verifies signed health/nonce/time/epoch, separate operational reachability, bounded probe. | Simulate main backend loss, replay and stale generation; watchdog correctly observes incident. |
| N93 P0 | Incident/delivery - `ops/watchdogIncident.ts`, `notify/` | Atomic incident transition, dedup, delivery retry/backoff, receipt and verified recovery; use appropriate durable state (not eventually consistent financial truth). | Duplicate probe/alert failure and restart create one incident lifecycle; verified actual authorized alert receipt. |
| N94 P0 | Operational fault matrix - `qa/`, domain tests | Kill runner, data gap, provider/network loss, lost ACK, cancel/partial race, DB loss, protection delay and account mismatch. | Real PG fault tests, scoped recovery receipts, no duplicate effects, explicit unresolved incidents. |
| N95 P0 | Engineering evidence - CI and `qa/` | Bind actual head/base/merge SHA, artifacts, schema and test inventory; real PostgreSQL, three P0 seeds, browser, security and authority checks. | Mandatory skipped/stale/canceled/missing checks do not pass; logs/artifacts linked to exact revision. |
| N96 P0 | Prospective PAPER - `ops/paperSoak.ts`, telemetry, verifier | Unattended genuine eligible market sessions on qualified hosted runtime; preserve sampled evidence and separate missed deadlines/incidents. | Applicable real elapsed window, measured protection/reconciliation/uplift and no fabricated time/trade counts; no forced trades. |
| N97 P0 | TESTNET qualification - adapter port, exec/risk/qa | Isolate sandbox credentials/state and verify actual sandbox ACK/fill/terminal states; apply same core policy, no fallback to real venue. | Sandbox conformance and parity, actual recovery evidence. LIVE remains denied. |
| N98 P0 | Vercel hosting - `web/vercel.json`, `web/api/runtime-gate.mjs`, config | Keep gate until canonical persistent API, bounded execution and independent protection qualified under approved quotas/SLO; verify actual current platform capabilities. | Exact preview/production revision, real auth/API/browser and runtime checks; build READY alone not certification. |
| N99 P0 | Cloudflare cutover and legacy recovery - deployment runbook | Approved provider, verified migration and rollback, production Privy origin, DNS/TLS and deployment promotion; preserve Railway data and old resources until explicit retirement. | Public HTTPS and canonical redirect, no split writer, verified backup/restore and production smoke. |
| N100 P0 | GitHub consolidation - `AGENTS.md`, shared register, CI | Refresh all PRs, trace patch equivalence, assign one owner per file, isolated worktrees, stack relevant work into #140, independently review and merge only complete authorized scopes. | Exact-head/base checks green, relevant review threads resolved, all migration versions unique; no force push or duplicate authority. |

## 4. Critical connection contracts and failure semantics

| Boundary | Required connection | Failure disposition |
|---|---|---|
| Provider -> market | Authentic scoped normalized source, continuity and quality | Quarantine, resnapshot, invalidate dependent evidence; no invented quotes |
| Market -> features | Valid immutable snapshot and finalized watermark | Mark unavailable; no use of stale/future data |
| Features -> 100 roles | Task ID + context hash + deadline, bounded queue | Abstain or fail with explicit category; no silent substituted inputs |
| Roles -> QCI | Verified packet scope/tag, mandatory dissent, correlation | Missing required role or bad receipt denies eligibility |
| QCI -> decision | Durable receipt and qualification | WAIT/REJECT on mismatch/expiry |
| Decision -> OMS | Latest risk and lease, mandate, exact receipt | Deny entry on stale/invalid authority; independent protection stays eligible |
| OMS -> settlement | Idempotent durable intent, verified terminal or partial event | UNKNOWN retains reservation pending reconciliation; no blind resubmit |
| Settlement -> memory | Reconciled exact outcome and original decision IDs | Forensic-only incomplete evidence; excluded from learning |
| Runtime -> watchdog | Current generation, monotonic checkpoint, signed health | Incident with independent alerts; no entry from watchdog |
| API -> UI | Authorized snapshot + cursor, reason/error and freshness | Explicit offline/degraded state; never fake finance or healthy status |

## 5. Optimization plan: benchmark before modifying

Treat target metrics as initial proposals, not observed performance or trading promises. Pin baseline SHA/runtime/fixture/PG version, data volume, test seed and workload. Measure warm/cold, typical/burst/failed-provider conditions; include p50/p95/p99, queue age, deadline misses, allocations, RSS, DB lock duration, transaction latency, network calls, error counts and cost. Use QHEF and existing benchmark scripts. Optimize the highest measured bottleneck first. Never shorten safety checks to improve average latency.

| Metric | Proposed engineering target / invariant | How to measure |
|---|---|---|
| Duplicate financial effects | 0 under repeat, lost ACK and crash cases | Independent PG connections, per-intent exact ledger/order/fill diff |
| Unexplained reconciliation discrepancy | 0 for every verified settled account/order/currency | Paired replay and full independent reconciliation |
| Authorization coverage | 100% committed executable intents checked by canonical gate | Authority scan plus audit receipt lineage |
| Deterministic replay | 100% matching business hashes on equivalent fixed source/code/config | Repeat frozen tape fixtures; seeded fault matrix |
| Hot-lane protection | Meet current configured checkpoint deadline; no entry when missed | Continuous measured current-generation gap/max, p99, separate hosted failure drill |
| FAST cheap research screen | Aspirational p95 under 100 ms for in-memory warmed prefilter only, excluding network/queue | Reproducible local benchmark of eligible input fixtures; not end-to-end execution |
| Decision processing | Aspirational p95 under 500 ms for bounded warmed CPU+evidence stage, without skipping inputs; honor tighter existing deadlines | Instrument stage and end-to-end separately including queue/DB/provider time |
| Resource bounds | No unbounded queue/cache, memory plateau under pinned sustained workload | Soak with increasing candidate/history sizes, RSS and queue depth |
| Source quality | Every candidate has provenance, freshness and quality verdict; 0 stale accepted | Malformed/late/gap replay plus runtime observation |
| Frontend | 0 broken critical route/owner control/loading/error tests; no leaked financial data | Playwright desktop/mobile/keyboard and production-like isolated preview |
| Continuous operation | Genuine configured prospective PAPER window (use existing gate definitions) | Actual elapsed schedule, independent health, incident and protection receipts; not synthetic |
| Recovery | No hidden unresolved order or unprotected exposure; RPO/RTO measured before claiming | Kill/restart, restore and independent reconciliation drills |

High-value algorithms: incremental feature computation, immutable snapshot keyed memoization, cheap-to-expensive research screens, bounded priority queues with reserved HOT resources (not CPU-preemption), deadline-aware batch/abort, shared provider requests, indexed SQL and measured query plans, compact materialized read projections with verified replay, paginated UI, lazy optional rendering, retention only for replaceable data. Auto-scaling or quotas must be measured and approved; never spend or add services by default. Do not enable unqualified strategy to satisfy throughput.

## 6. 100 specialist roles: orchestration without 100 independent bots

Use the existing registry taxonomy of 32 chart, 16 statistical, 20 microstructure, 8 fundamental, 6 FAST on-chain, 10 risk and 8 execution roles (100). Reconfirm exact counts/blocked statuses from latest source. The registry is not a guarantee of active providers, a claim of 100 threads or 100 independently executing agents. Existing task lanes and capability policies must remain canonical.

- HOT: risk/execution-critical checks and protection, current-generation proof, mandatory data quality; reserve resources. No LLM dependency at protective boundary.
- WARM: candidate-scoped chart/statistical/microstructure/fundamental/FAST research using shared FeatureSnapshot. Execute only roles with valid scope, input and task budget. QCI combines correlated evidence without multiplying support.
- COLD: DITAS outcome verification, hypothesis experiments, calibration, document retrieval and replay. Never block HOT; no direct trade or policy mutation.
- Each role registration: role ID, division, task schema/version, provenance requirements, output type, resource cost, scope, missing-input behavior, freshness/timeout, reliability evidence, mandatory veto capability, downstream consumer and test. Preserve current deterministic required-worker policy. Never fabricate output for blocked roles.
- Scheduler flow: classify candidate -> resolve capability graph -> share feature snapshot -> bounded tasks -> typed evidence -> commit QCI -> decision/abstention -> risk boundary. Capacity, deadline, invalid evidence, provider-blocked, dissent and success are separate outcomes. Trace task latency and queue time independently. Coding agents are entirely separate from runtime roles.

## 7. Implementation sequence and authority

| Wave | Work | Owner / dependency | Gate |
|---|---|---|---|
| W0 | Refresh current exact #140 source, inventory every N-ID, compare PRs, map Phase 11 IDs to existing work | Integration lead; no overlap | Reuse/extend/wire/verify/defer classification and owner + acceptance test |
| W1 | F1/F2 PG financial contracts (N36-42, N45-46, N65-76) | Claude per current register; Codex V1 review | All writer paths, actual PG16 pair replay, single-writer design; SQLite default until approved switch |
| W2 | R1/R2 durable runner, dispatch, state and REFLEX (N01-08, N47, 53, 61, 63, 71) | Claude after W1; independent Codex | Fenced restart-safe bounded ticks, actual independent protection; gated entry otherwise |
| W3 | Market, task/feature/QCI lineage and intelligence (N09-35, 44, 49-56, 77-81) | Assigned non-overlap owners | Deterministic replay, scope and freshness; required veto; research-only until specific qualification |
| W4 | Frontend actual V29 export, API and projection (N82-89) | Claude coordinates design specialist, API owner; safe isolated preview can begin with W0 | Browser contracts, truthful states, Privy staging, no fabricated data |
| W5 | Immune system, data migration and hosted staging (N89-94, 98-99) | Security, SRE, DB owners; external prerequisites approval | Verified independent alert and recovery, isolated approved PG, measured hosting feasibility |
| W6 | Prospective PAPER, sandbox, final CI & release (N64, N95-100) | QA/release + independent reviewer after earlier gates | Real qualification and protected merges; canonical production website only when ready; LIVE separate locked |

Read `AGENTS.md`, `CLAUDE.md`, applicable rules and section 7a handoff before edits. Claude owns F1/F2/R1/R2 in the current register; Codex adversarial verification V1, not duplicate writer implementation. Assign specialists only after claiming non-overlap work; agree interfaces and migration version first. Record exact revision, scope and independent test results. Refresh review status and required checks; preserve #140 as integrated branch; stack focused relevant PRs and consolidate only after full gate. Use a new focused PR only where truly independent. No force push, no admin bypass, no silent permission escalation, no wholesale obsolete branches. Do not merge an incomplete #140 to ship isolated UI.

## 8. Definition of done for every enhancement

For N-ID, write one traceability record in the existing `BRAINOS_V2_COMPONENT_INVENTORY.md` / `BRAINOS_SPEC_TRACEABILITY.md` and handoff, not a new competing master: current observed status, exact code owner and imports, upstream inputs, persisted output/consumer, safety and environment scope, dependencies, unit/integration/negative/replay test, measured baseline/after, exact SHA, PR, independent review, remaining blockers. State changes in this format: REGISTERED -> IMPLEMENTED -> WIRED -> VERIFIED -> QUALIFIED -> DEPLOYED. A blocked capability is not finished merely by implementing code. Evidence labels explicit: design / local test / actual PG test / hosted rehearsal / prospective operation / release authorization. No fabricated evidence, metrics or deployment status.

Run existing scripts after confirming current names: npm ci; npm run typecheck; npm run build; npm test; npm run test:e2e; npm run scan:secrets; npm run verify:infrastructure; npm audit --audit-level=high; npm run qa:authority -w server; bash scripts/verify-brainos-phases.sh --full; guarded real PG16 test suite and engineering evidence join. Tests run on disposable data, not real accounts. Bind GitHub CI to actual tested head/merge candidate and final main SHA. Require real release evidence, not just green checks. Website deployment and financial activation are distinct. No paid plans, destructive migration/retirement or real-money activation without applicable approvals.

## 9. Immediate sprint recommendations

1. Claim and finish F1 risk admission/reservation, approvals/rejects, bundle policy and marks; paired-replay proof F2, independent Codex V1. No financial writer switch until approved and verified.
2. Implement stable durable R1 identity and R2 PG dispatch with current-generation protection after F1/F2. Then verify independent protection availability under realistic contention.
3. Re-audit six reported low items in Project ONE (order-flow expiry/poll and cell cap, liquidity classification, candle freshness, late protection block, transient DEADLINE). Fix actual defects, not safety latches.
4. Obtain actual Atelier V29 version 44 export. Keep interface preview isolated and gated; connect typed backend projections after the storage contracts are stable.
5. Resolve material security review concerns, confirm actual hosting and PostgreSQL capacity; do not promise uninterrupted runtime on an unqualified plan. Verify independent watchdog delivery before genuine prospective PAPER observation. Test sandbox separately; keep LIVE locked.

**Outcome:** One coherent MIA BrainOS which processes verified information, abstains when uncertain, preserves capital authority, protects positions independently, reconciles state, learns from confirmed outcomes and can recover without a browser or routine human clicks. No performance or profitability guarantee, no architecture fragmentation.
