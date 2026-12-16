# MIA runtime trace: what actually runs (origin/main vs PR #157)

Read-only investigation, 2026-12-05. No files in either worktree were modified.

| Tree | Path | HEAD | Notes |
|---|---|---|---|
| main | `<main tree>` | `a39ddaa` (merge of PR #115) | 100 server `.ts` files, about 8.4k lines, SQLite schema v5 |
| PR #157 | `<PR #157 tree>` | `4545a85` (`naokiri/elegant-cray-xfgwde`) | 348 commits ahead of main (merge-base = main HEAD), 244 server `.ts` files, about 28k lines, SQLite schema v18 |

How I worked: I read `main.ts`, `index.ts`, `bot/bot.ts`, `config.ts`, `web/vercel.json` and `web/api/*` in full. I built a static import-reachability graph from `server/src/main.ts`, from the CLI entry files and from `server/test/**` (script and JSON output in `scratchpad/wave1/tools/`). I loaded `workers/registry.ts` and `db/migrations.ts` with tsx to read the real counts. "RUNTIME" in the graph means only that a module is loaded by the server process. Whether it is actually invoked, and by what trigger, was traced by hand for every engine in section 2.

---

## 0. Headline findings

1. **No production path in either tree runs the trading engine.**
   - **main:** has no Vercel configuration and no `web/api` at all. The only runtime is a self-hosted, persistent `node server/dist/main.js` (Fastify + SQLite). There is no ADR-INFRA-001, no `verify:infrastructure` script, no serverless refusal and no Railway reference anywhere: main predates the directive.
   - **PR #157:** Vercel serves only the static SPA. Every `/api/*` request is rewritten to `web/api/runtime-gate.mjs`, which returns `503 runtime_not_certified` (PAPER, LIVE LOCKED, `INERT_503`). `server/src/config.ts:80` throws at import time whenever `VERCEL=1`, `VERCEL_REGION` or `AWS_LAMBDA_FUNCTION_NAME` is set. Railway is banned by policy. So PR #157 has **no approved place where BrainOS can run**. It runs only on a developer machine or other self-hosted persistent Node.
2. **The scheduler is in-process `setInterval`.** PR #157 adds an in-process `runBoundedTick()` and a PostgreSQL durable lane-tick driver (`ops/postgresLaneTick.ts`), but **nothing invokes either outside tests**:
   - `runBoundedTick` and `attachBoundedRuntime` have zero non-test callers.
   - All 13 `postgres*` runtime modules are test-only or migration-CLI-only.
   - There is no cron, no Vercel Workflow, no queue consumer and no route that triggers a tick.
3. **The "100 workers" are real, but they are deterministic functions, not LLM agents.**
   - There are exactly 100 (the count is asserted at module load, `taskPolicy.ts:125`) plus 48 indicator specialists. In both trees: 86 DATA_DRIVEN, 11 PROVIDER_BLOCKED and 3 CONSTANT_RULE.
   - They run in a bounded pool: concurrency 16, 250 ms deadline per worker.
   - Their output is HMAC-signed evidence aggregated by the QCI coordinator. QCI is evidence only. `decision/engine.ts` calls the canonical `risk/gate.ts evaluateRisk`, and the OMS calls it again inside its transaction. The deterministic gate is final; no LLM is in the trading path (Trader Joe uses Claude and has no trading authority).
   - "BrainOS" is not a separate aggregator module. It is the name for the lease-fenced lanes in `bot/bot.ts`. "Synapse" does not exist in code. "REFLEX" is an observer in `knowledge/cognitive/internalProcesses.ts`.
4. **SQLite (`node:sqlite`, WAL) is the only authoritative financial store in both trees.** The PostgreSQL ports in PR #157 are rehearsal-only: schema-locked to `mia_rehearsal_*`, each with a header saying "Nothing in the runtime imports it".
5. **TODO/FIXME debt is almost nil.** Nearly every match is a false positive (news regex `hack`, gate status enum, the input `placeholder=` attribute). The real gaps are architectural, listed in section 8.

---

## 1. Runtime entry points

### 1.1 main (`<main tree>`)

**Server startup** (`server/src/main.ts`):
1. Node ≥ 22.13 check.
2. `buildApp()` in `index.ts`:
   - `openDb()` runs SQLite migrations (to schema v5).
   - Seeds: `seedStrategies()`, `seedCatalog()`, `seedConcepts()`, `resumeIngestion()` (knowledge ingestion resume).
   - Side-effect imports of providers: binance, coinbase, kraken, coingecko, dexscreener, frankfurter, googlenews, pending.
   - Registers `routes` (102 HTTP routes) and the static `web/dist`.
3. `app.listen`.
4. `startBot()`. This returns immediately if `config.offline`.
5. SIGINT/SIGTERM: `drainBot(20s)`, close the app, close the DB.

**Timers started at boot** (`bot/bot.ts:134`), every lane gated on the SQLite `engine` lease (`ops/lease.ts`):

| Lane | Interval | Work |
|---|---|---|
| `hotLane` | `config.tickerIntervalMs` | `ensureRules`, `refreshTickers`, `refreshBooks(open positions)`, `monitorPositions` (exits), `expireApprovals`, `checkScanStall` |
| `scanLane` | `config.scanIntervalMs` | `refreshDeep`, then `scanOnce(onDecision)`, which runs workers → QCI → decision → risk → `submitEntry` / `queueForApproval` |
| `backgroundLane` | 60 s | `refreshBackground`, `scanPrints`, `refreshNews` (5 min), `maybeScheduledBackup`, `checkStrategyHealth` |

Other timers: the SSE keep-alive in `api/routes.ts:220`.

**Vercel:** none. There is no `vercel.json`, no `web/api`, no ADR-INFRA-001 in main's `CLAUDE.md` and no `verify:infrastructure` script. If the `miaai` project built main with root directory `web`, it would serve the SPA and `/api/*` would 404. I could not verify the Vercel project settings from source.

**Durable scheduler, outbox or workflow:** none. Leases exist on SQLite only (single host).

### 1.2 PR #157 (`<PR #157 tree>`)

**Server startup** (`main.ts`): signal handlers are installed before `buildApp`. `buildApp` adds the following on top of main's:
- An `onRequest` drain hook (503 while shutting down, except readiness and health).
- An unknown-`MIA_*` environment-variable warning.
- HSTS when cookies are secure.
- 137 HTTP routes (`api`, `ditas`, `knowledge`).

After `listen`, `startBot()`. Shutdown drains in this order: close ingress, `drainBot`, wait for knowledge-ingest idle, `wal_checkpoint(PASSIVE)`, close the DB.

**Import-time gate:** `config.ts:80` refuses Vercel/Lambda before creating any data directory or evidence key.

**Timers started at boot** (`bot/bot.ts:616-634`). Every lane goes through `runLane()`, which provides:
- an epoch-fenced lease (`acquireOrRenewLease`);
- a durable SQLite lane checkpoint (`brainos_lane_checkpoints`; `claimLaneCheckpoint` / `finishLaneCheckpoint`);
- a protection-freshness deadline.

| Lane | Interval | Priority | Work |
|---|---|---|---|
| `protectionLane` | `protectionIntervalMs()` (default 15 s) | protective | `monitorPositions` (exits), `drainExpiredMandate`, `finishDurableClose`, `checkScanStall`, `wakeScanForSettlement`, `checkpointPortfolioMarks` |
| `booksLane` | `protectionIntervalMs()` | protective | `refreshBooks(open positions)` |
| `hotLane` | `tickerIntervalMs` | entry | `expireApprovals`, `ensureRules`, `refreshTickers` |
| `scanLane` | `scanIntervalMs`, plus settlement wake | entry | `refreshDeep`; `scanOnce`, which runs workers → QCI → decision → `onDecision`. `onDecision` refuses unless the protection heartbeat is current. Then `submitEntry` / `queueForApproval`. Shadow choice arbitration is recorded via `recordShadowChoice` (evidence only). |
| `backgroundLane` | `CAPABILITY_REFRESH_INTERVAL_MS` | background | Providers, prints, news; `refreshBrainSnapshot`; `refreshSettingsCapabilitySnapshot`; `compactConsensusEvidence`; backup; `linkClosedTrades`; `refreshOutcomeHashCheck`; `runtimeIntegrityPass` (+ `recordPaperSoakObservation`); `refreshSupportDiscounts`; `checkStrategyHealth`; `verifyDueForecasts` (REFLECT learning cycle) |
| `researchLane` | 60 s | background | Gated by `recordAutonomicObservation`. `runDualResearchPass` (FAST/DEEP research, Binance futures klines, Solana/DEX evidence), then `registerDirectionForecast` / `registerFirstTouchForecast` (DITAS) |

Other timers: SSE keep-alive (`routes.ts:338`) and a lease check inside `providers/binanceFuturesMarketTruth.ts:267` (250 ms while a market-truth probe runs).

**Entries also require a durable owner session.** `ops/paperSpotEntry.ts:28 paperSpotEntryDenial` returns `PAPER_SPOT_SESSION_REQUIRED` when online with no session. The owner starts one with `POST /api/session/paper-spot/run` (step-up auth + `activeEngineFence()`). The session's mandate has an expiry and a capital ceiling. Also required: reconciliation OK, current protection and runtime integrity.

**Vercel serverless entry:**
- `web/vercel.json`: root directory `web`. `installCommand` = `cd .. && npm ci`. `buildCommand` = `cd .. && npm run build` (web plus the compiled server). Output: `dist`.
- Rewrites: `/api/:path*` → `/api/runtime-gate`; every non-API, non-asset path → `/index.html`.
- `ignoreCommand` runs `scripts/vercel-ignore-build.sh`:
  - skips every build of non-canonical projects (`VERCEL_PROJECT_ID` ≠ `miaai`);
  - always builds production;
  - skips only verified preview diffs that are docs-only.
- There are no functions into `server/`, no crons, no Workflows and no environment variables.
- `web/api/runtime-gate.mjs` is self-contained (no `server/src` import). It returns 503 for every method and path, with body `{status:'runtime_not_certified', executionMode:'PAPER', live:'LOCKED', gateState:'INERT_503', liveLocked:true, commit}` and headers `no-store` and `retry-after: 3600`.
- **Served:** the static SPA. **Refused:** everything under `/api`, including auth, SSE and the trading endpoints. Sign-in, portfolio and Autopilot cannot work on Vercel.

**Schedulers, lanes, tick drivers and whether production invokes them:**

| Mechanism | File | Invoked in production? |
|---|---|---|
| `setInterval` lanes | `bot/bot.ts startBot` | Only in a self-hosted persistent process. Not on Vercel (config refusal). No approved host exists. |
| In-process bounded tick | `bot/bot.ts attachBoundedRuntime` / `runBoundedTick(budgetMs≤300s)` | **No.** Only `server/test/bounded-tick.test.ts`. No route, cron or function. |
| SQLite durable lane checkpoints | `ops/laneCheckpoint.ts` (schema 16) | Yes, inside `runLane` in a persistent process. The SQLite `brainos_lane_dispatches` table (schema 17) is created but **never used** by the SQLite runtime. |
| PG lane checkpoints, dispatch intents ("outbox"), `scheduleDueGroup`, `transportHealth` | `ops/postgresLaneCheckpoint.ts` | **No.** Tests only. |
| PG durable lane tick driver | `ops/postgresLaneTick.ts runDurableLaneTick` ("an external scheduler may call it"; executors are injected) | **No.** No source importer at all; 2 tests. |
| PG fenced lease | `ops/postgresLease.ts` | No (tests and PG rehearsal modules) |
| PG durable session | `ops/postgresDurableSession.ts` | No |
| External watchdog | `infra/sentinel-worker/index.mts` (Cloudflare Durable Object + `scheduled`), calling `ops/watchdogIncident.ts` → the `/api` watchdog route | Source only, with no deployment config. On Vercel it could only reach the 503 gate. It is also a second hosting target (Cloudflare Workers) that ADR-INFRA-001 does not name. |
| Event delivery | `core/bus.ts` (in-process `EventEmitter`), SSE `/api/stream` | Process memory only. No persistent cursor or replay. |

---

## 2. Engine and worker registry

Status legend:
- **RUN**: registered and running on a boot timer.
- **RUN-HTTP**: runs only when an HTTP route is called.
- **GATED**: runs, but its output is blocked or shadow-only (no authority).
- **DISC**: exported but never invoked by runtime code.
- **TEST**: test-only.
- **CLI**: offline CLI only.

### 2.1 PR #157 engine table

| Domain / module | Caller (trace) | Trigger | Output consumed? | Status |
|---|---|---|---|---|
| `market/fabric.ts` (+ `providers/binance, coinbase, kraken, coingecko, dexscreener, frankfurter, http`) | bot hot / books / scan / background lanes | interval | Yes (MarketStore → scanner, OMS, gate) | RUN |
| `providers/googlenews.ts`, `news/news.ts` | backgroundLane every 5 min; `POST /api/news/refresh` | interval / HTTP | Yes (news workers, scanner) | RUN |
| `providers/pending.ts` (Solana/EVM RPC) | import side effect only | – | Marks providers BLOCKED | GATED |
| `whales/prints.ts` | backgroundLane | interval | Yes (flow workers) | RUN |
| `features/indicators.ts` (FeatureEngine) | `market/store`, scanner, chart, lab, ditas | interval (via scan) | Yes | RUN |
| `market/scanner.ts scanOnce` | scanLane; `/api/analyze` (`analyzeInstrument`) | interval / HTTP | Yes → decision | RUN |
| `workers/registry.ts` (100 workers), `workers/runtime.ts` (pool), `workers/taskPolicy.ts`, `workers/laneScheduler.ts` | `qci/coordinator.runConsensus` ← scanner | interval | Yes (signed packets → QCI) | RUN |
| `workers/indicators.ts` (48 specialists) | scanner, decision engine (`readIndicators`) | interval | Display / evidence in DecisionReport | RUN |
| `qci/coordinator.ts`, `challenge.ts`, `schemas.ts`, `committedEvidence.ts`, `supportDiscount.ts` | scanner → decision | interval | Yes, as evidence (state STRONG_CONSENSUS is required before the gate is even consulted) | RUN (evidence only) |
| `qci/retention.ts` | backgroundLane | interval | DB retention | RUN |
| `workers/reliability.ts refreshSupportDiscounts` | backgroundLane | interval | Yes (QCI support discount) | RUN |
| `workers/effectiveness.ts` | routes, dashboard | HTTP | UI | RUN-HTTP |
| `decision/engine.ts decide`, `scoring.ts`, `commitment.ts` | scanner | interval | Yes → `onDecision` | RUN |
| `decision/think-router.ts` | decision engine | interval | Routing label only; FAST/DEEP execution BLOCKED | GATED |
| **`risk/gate.ts evaluateRisk`** (+ `exposure.ts`, `quantity.ts`, `policy.ts`) | decision engine; OMS inside its transaction (`oms.ts:176, 410`) | interval / HTTP | **Final authority** (ALLOW / DENY / NEEDS_REVIEW, fail-closed) | RUN |
| `risk/exitProtection.ts`, `exec/exitMonitor.ts` (FAST/DEEP exit-risk contract, PAPER/LIVE monitor port) | none | – | – | TEST (DISC) |
| **`exec/oms.ts`** (`submitEntry`, `queueForApproval`, `monitorPositions`, `expireApprovals`, manual close) + `settlementContract`, `fillEvents`, `paperOrders`, `authorization`, `recovery`, `incidents`, `crashpoint` | bot lanes; routes (approve, reject, close, emergency); `joe` (risk-reducing only) | interval / HTTP | Yes | RUN (paper venue `binance-paper`) |
| `choice/bundlePlanner.ts` | OMS | – | Bundle sizing | RUN |
| `exec/demoLiveParity.ts` | none | – | – | TEST (DISC) |
| `exec/postgresSettlement.ts`, `postgresIncidents.ts`, `postgresUnit.ts` | none | – | – | TEST (PG rehearsal) |
| `portfolio/ledger.ts`, `calendar.ts reconcile`, `sqliteReconciliation.ts`, `money.ts`, `marksContract.ts`, `sessionCapital.ts`, `allocation.ts`, `correlation.ts` | OMS, protectionLane (`checkpointPortfolioMarks`), routes, gate, `paperSpotEntry` | interval / HTTP | Yes | RUN |
| `portfolio/postgresAllocation.ts`, `postgresMarks.ts`, `postgresReconciliation.ts` | none | – | – | TEST |
| `ops/lease.ts` (SQLite epoch lease), `laneCheckpoint.ts`, `protectionHealth.ts`, `readiness.ts`, `integrity.ts`, `runtimeIntegrity.ts`, `storage.ts`, `shutdown.ts`, `backup.ts`, `durableSession.ts`, `tradingMandate.ts`, `paperSpotEntry.ts`, `sessionPreflight.ts`, `paperSoak.ts` | bot lanes, routes | interval / HTTP | Yes | RUN |
| `ops/watchdogProtocol.ts`, `watchdogHealth.ts` | routes (signed watchdog endpoint) | HTTP | External observer | RUN-HTTP |
| `ops/watchdogIncident.ts`, `ops/leaseWitness.ts`, `ops/featureIdentification.ts` | none (sentinel source only) | – | – | TEST |
| `ops/postgresLaneTick.ts`, `postgresLaneCheckpoint.ts`, `postgresLease.ts`, `postgresDurableSession.ts`, `postgresRehearsalSession.ts`, `risk/postgresPolicy.ts`, `security/postgresPrivySessions.ts` | none | – | – | TEST |
| `ops/postgresMigration.ts`, `migrationInventory.ts`, `backup-cli.ts` | `npm run backup -- stage / inventory / import-postgres` | CLI | Rehearsal receipt (`productionReady:false`) | CLI |
| `choice/dualRuntime.ts`, `choice/dualResearch.ts`, `chart/scenarios.ts`, `market/flinQueue.ts`, `market/orderFlowEvidence.ts`, `market/orderFlow.ts`, `market/tradeBars.ts`, `providers/binanceFuturesResearch.ts`, `binanceFuturesMarketTruth.ts`, `solanaRpc.ts`, `solanaPumpSwaps.ts`, `raydiumQuote.ts`, `solanaQuoteEvidence.ts`, `safety/flinProof.ts`, `regime/shock.ts`, `regime/fallingKnife.ts`, `ditas/adaptiveEvidence.ts` | researchLane; routes; `sessionPreflight` | interval / HTTP | Feeds DITAS forecasts only. FAST/DEEP execution lanes BLOCKED; FLIN candidates only QUARANTINED/REJECTED | GATED (research / shadow) |
| `choice/arbitration.ts` | scanLane (`evaluateShadowChoices`) | interval | `recordShadowChoice` (DITAS memory), no authority | GATED (shadow) |
| `choice/dpbm.ts`, `lab/deepBundleRehearsal.ts`, `safety/fastBundleRehearsal.ts`, `lab/eventReplay.ts`, `market/volumeSpike.ts` | none | – | – | TEST (volumeSpike and tradeBars have no live trade feed) |
| `ditas/service.ts` (forecast registration), `forecastVerifier.ts`, `tradeOutcomes.ts`, `evidenceIntegrity.ts`, `calibration.ts`, `directionForecast.ts`, `firstTouchForecast.ts`, `memory.ts`, `fingerprint.ts`, `passports.ts`, `twin.ts` | research / background / scan lanes; decision engine (memory snapshot); `ditas/routes` | interval / HTTP | `evidenceIntegrity` IS consumed by `risk/gate.ts` (it pauses entries on an unacknowledged hash failure). The others are evidence and UI. | RUN (evidence) |
| `ditas/evaluation.ts`, `evidenceChain.ts`, `evidenceCoverage.ts`, `reflect.ts`, `execution.ts`, `routes.ts` | `/api/ditas/*` | HTTP | UI | RUN-HTTP |
| `knowledge/brain.ts`, `capabilityGraph.ts`, `settingsCapabilities.ts`, `cognitive/registry.ts`, `cognitive/internalProcesses.ts` (REFLEX/REFLECT observer), `cognitive/books.ts` | backgroundLane, researchLane, protection observation, joe, preflight | interval | Diagnostics; REFLEX defers research, it does not protect | RUN |
| `knowledge/cognitive/deepCycle.ts`, `coldLane.ts`, `genomes.ts`, `claims.ts`, `readiness.ts` | none | – | – | TEST (DISC) |
| `knowledge/cognitive/contracts.ts` | none | – | – | ORPHAN |
| `knowledge/store, chunk, extract, concepts, taxonomy, search, retrieval, research, integration, memory, providers, routes` (Quant Academy) | boot seeding + `resumeIngestion`; `/api/academy/*`; `decision/engine` (`strategyKnowledge`) | boot / HTTP | Knowledge annotations in reports | RUN / RUN-HTTP |
| `lab/lab.ts` (`seedStrategies`, `checkStrategyHealth`), `strategies.ts`, `backtest.ts`, `evidence.ts`, `qualification.ts`, `overfitting.ts`, `exits.ts` | boot, backgroundLane, `/api/lab/*`, gate (`lab/evidence`), OMS (exits) | boot / interval / HTTP | Yes (strategy suspension; gate evidence) | RUN |
| `lab/sessionSimulation.ts`, `simulate-cli.ts`, `tape-reader.ts` | CLI | CLI | – | CLI |
| `chart/analysis.ts`, `chart/replay.ts` | fabric / quality / ditas; `POST /api/chart/replay` | interval / HTTP | Explanatory only, no vote | RUN (no authority) |
| `regime/regime.ts`, `transition.ts` | scanner, lab, ditas | interval | Yes | RUN |
| `qhef/qhef.ts` (latency harness) | routes | HTTP | Telemetry | RUN-HTTP |
| `sequence/projection.ts`, `fabric/catalog.ts`, `fabric/contracts.ts` | routes; `fillEvents` | HTTP / interval | Fabric envelope validates fill events only; it is not on the bus path | RUN-HTTP |
| `joe/joe.ts` (Claude API, Trader Joe) | `POST /api/joe` | HTTP | Read-only tools + pause / pause-new-orders | RUN-HTTP (only LLM; no authority) |
| `security/*` (Privy, stepUp, totp, origins), `api/auth.ts`, `wallet/*` | routes | HTTP | Yes; wallet has no signer, withdrawals preview-only | RUN-HTTP |
| `qa/gates.ts` (G01–G14), `qa/paperSoakEvidence.ts` | routes, dashboard, preflight | HTTP | `liveAllowed` is always false (G07 / G12 NOT_IMPLEMENTED) | RUN-HTTP |
| `qa/verify-*.ts`, `p0Evidence`, `pg16Evidence`, `postDeployEvidence`, `engineeringEvidence`, `paperSoakCohort / Snapshot` | CLI / CI | CLI | `postDeployEvidence` always returns `deploymentQualified:false` | CLI |
| `workers/types.ts` | type-only | – | – | ORPHAN (types) |

**Import-graph totals.**
- PR #157: 244 modules. 194 runtime-loaded, 29 test-only, 19 CLI-only, 2 orphan.
- main: 100 modules. 96 runtime-loaded, 2 test-only (`exec/demoLiveParity.ts`, `ops/featureIdentification.ts`), 1 CLI (`ops/backup-cli.ts`), 1 orphan (`workers/types.ts`).

### 2.2 main engine table (deltas from PR #157)

main has the same core chain: fabric → scanner → 100 workers → QCI → decision → `risk/gate` → OMS → ledger. Three lanes: hot, scan, background.

| Module | main status |
|---|---|
| `ditas/service, memory, calibration, passports, twin, fingerprint, execution` | RUN-HTTP only (`/api/ditas/*`); `ditas/memory` is also used by decision/scanner for snapshots. No bot-driven forecasting, verification or outcome linking. |
| `chart/analysis`, `chart/replay` | RUN (explanatory) / RUN-HTTP |
| `knowledge/*` | boot + HTTP |
| `ops/lease.ts` | SQLite lease, with no epoch fence; `stillLeader` is re-checked before writes |
| `ops/integrity.ts` | takeover gate |
| Not present in main | durable session or mandate, lane checkpoints, protection lane separate from hot lane, research lane, choice/arbitration, any PG code, runtime-gate, `config` serverless refusal |
| Entry admission | `onDecision` submits whenever `mode === 'PAPER'` (no owner session or mandate). APPROVAL mode → queue. |

---

## 3. The "100 workers / agents"

- **Definition:** `server/src/workers/registry.ts`. The `add(...)` calls build `W[]`, and `assertRegistryPolicyInvariants` (`taskPolicy.ts:122-125`) fails module load unless there are exactly 100.
- **Count**, loaded at runtime with tsx, identical in both trees:
  - By domain: trend 12, momentum 10, volatility 8, flow 10, liquidity 10, structure 10, regime 8, news 8, onchain 6, risk 10, execution 8.
  - By capability: 86 DATA_DRIVEN, 11 PROVIDER_BLOCKED (sources `evm_rpc`, `x_api`, `pending`) and 3 CONSTANT_RULE (for example "Stop executable (spot stop)" always SUPPORTs and "Fee tier" is a policy constant).
  - 6 mandatory, 4 can veto.
  - Separately, `workers/indicators.ts` holds 48 `INDICATOR_SPECIALISTS` (plus extras in `INDICATOR_COUNT`) that map FeatureSnapshot to readings.
- **Execution:** each worker is a pure deterministic `evaluate(ctx)` closure over the frozen `WorkerContext`. `workers/runtime.ts` runs them in a pool: concurrency 16, 250 ms deadline. A failure becomes ABSTAIN; quarantine after 5 DEADLINE/EXCEPTION failures (non-mandatory only). Each result is wrapped in a signed packet (`core/signing.sign`, `confidence:'NOT_CALIBRATED'`). **No LLM is involved.**
- **Aggregation and authority:**
  - `qci/coordinator.runConsensus` validates packets (Zod + HMAC + replay), applies domain weights, dependency-group caps, quorum and veto, the challenge panel (deterministic bull/bear/contrarian), and commits the evidence. The resulting `ConsensusRecord` is evidence only.
  - `decision/engine.decide` proceeds only when QCI is STRONG_CONSENSUS, unexpired and context-verified, and mode is PAPER or APPROVAL. It then calls `evaluateRisk`. DENY gives REJECTED. NEEDS_REVIEW, or APPROVAL mode, gives APPROVED_FOR_USER_CONFIRMATION. Otherwise PAPER_TRADE.
  - The OMS re-runs `evaluateRisk` and `paperSpotEntryDenial` inside its write transaction.
  - So the deterministic risk gate and OMS have final authority. "BrainOS" (the bot lanes) only schedules this chain; it does not override the gate. The "110 specialists" and "15 QA roles" are role definitions, not processes (`docs/ARCHITECTURE.md`).

---

## 4. Financial core

| Concern | Canonical location (both trees unless noted) | Store at runtime |
|---|---|---|
| Risk gate | `server/src/risk/gate.ts evaluateRisk` (fail-closed: exception, missing policy or invalid policy → DENY). PR #157 adds checks for storage level, runtime integrity, DITAS evidence-integrity, protection verification and incidents. | SQLite |
| Risk policy | `risk/policy.ts` (append-only versions, owner + step-up, audited) | SQLite |
| Paper OMS | `exec/oms.ts` (`VENUE='binance-paper'`; fills require fresh BOOK depth). PR #157 moves the pure settlement into `exec/settlementContract.ts` (refuses non-BOOK fills). | SQLite |
| Ledger | `portfolio/ledger.ts` (`ledger_entries`; PR #157 adds integer units via `portfolio/money.ts` and `marksContract.ts`) | SQLite |
| Positions | `positions` table, managed by `exec/oms.ts` (`monitorPositions`, `applyExit`) | SQLite |
| Reconciliation | `portfolio/calendar.ts reconcile` (+ `sqliteReconciliation.ts`, `reconciliationContract.ts` in PR #157). Checked in `paperSpotEntryDenial`, at takeover (`ops/integrity.ts`), in `runtimeIntegrity` and on readiness polls. | SQLite |
| Idempotency | Deterministic client order ids (`entry-<candidate>`, `exit-<position>-<seq>`); `orders.client_order_id` dedupe (DUPLICATE); SQL compare-and-set on position quantity; allocation `requestId` UUID replay (PR #157); risk `idempotencyKey`. Main has 9 matches in exec/portfolio/risk, PR #157 has 32. | SQLite |
| Unresolved orders | `exec/recovery.ts` (quarantine; PR #157) | SQLite |
| Audit | `core/audit.ts` hash chain | SQLite |
| Lease / fencing | main: `ops/lease.ts` TTL lease. PR #157: epoch + `acquired_at` fence and `LeaseLostError`, propagated into every financial write. | SQLite (single host only) |
| Owner session / mandate | PR #157 only: `ops/durableSession.ts`, `tradingMandate.ts`, `paperSpotEntry.ts` | SQLite |
| PostgreSQL ports | PR #157 only: `postgresSettlement` (entry, exit, approvals), `postgresMarks`, `postgresAllocation`, `postgresReconciliation`, `postgresPolicy`, `postgresIncidents`, `postgresLease`, `postgresLaneCheckpoint`, `postgresDurableSession`, `postgresPrivySessions`. All are **test / rehearsal only, never imported by runtime**. Driver `pg@8.23.1`, embedded PGlite in tests, plus a CI `postgres-rehearsal` job on PG16. | Not used |
| DB layer | `db/db.ts` `node:sqlite` `DatabaseSync`, WAL, synchronous `tx()`. main: schema v5. PR #157: schema v18 (append-only `MIGRATIONS[]`, checksums). | SQLite |

### Missing for ADR-INFRA-001's unlock conditions (PR #157 state)

| Unlock condition | What exists | What is missing |
|---|---|---|
| Shared transactional storage | PG schema importer (dry run + isolated commit, `productionReady:false`); paired SQLite/PG settlement for exit, entry, approvals, marks, policy, allocation and read-only reconciliation | **P0:** the risk gate is still evaluated on SQLite state by the caller. Not ported: reconciliation, protection checkpoint, runtime integrity, decision evidence, audit append, decision memory, journal, DITAS, knowledge, sessions. No async repository layer and no single-writer switch. No `lock_timeout`. No two-connection concurrency proof for settlement. |
| Durable workflows | PG dispatch intents (outbox-like), `scheduleDueGroup`, `runDurableLaneTick` with injected executors, in-process `runBoundedTick` | No transport (Vercel Workflow, Queue, Cron or Daemon) is wired. No durable cross-process invocation identity bound to the owner session: a new process per tick starts a new lease generation, which suspends the session. No executors are bound to the real lanes. Hobby-plan quota analysis says Workflow events alone would exceed the quota by about 17x. |
| Position protection | The `protectionLane` (15 s), independent of entries; protection heartbeat; `hasCurrentProtection` gates entries; REFLEX observer | It is in-process only; nothing protects when the process is down. `exitMonitor` / `exitProtection` (an independent PAPER/LIVE monitor port) is test-only. The sentinel watchdog is source-only and undeployed, and on Vercel it can only see the 503 gate. No `max_session_loss` latch (inventory W12). |
| Data reconciliation | SQLite reconcile in the entry path; PG read-only ledger reconcile; inventory digests | No reconciliation of the owner's actual backup / evidence key against PG. No semantic order/position/audit/memory parity on real data. No external venue reconciliation (paper only). |
| Exact-commit deployment tests | CI pins `EXPECTED_SHA` (checks, e2e, engineering-evidence); `verify:post-deploy --inert` checks the 503 gate's declared SHA | `postDeployEvidence` hardcodes `deploymentQualified:false` and `EXACT_DEPLOYMENT_REVISION_UNVERIFIED`. There is no runtime deployment to test. |

---

## 5. TODO / FIXME / stub / placeholder / "not implemented" counts

| Tree | Directory | TODO/FIXME/XXX/HACK | stub / placeholder / not-implemented / UNIMPLEMENTED |
|---|---|---|---|
| main | `server/src` | 6 (all false positives: `news.ts` regex `hack`, `qa/gates.ts` test status `'todo'`) | 4 (gate status enum and G07/G12 values, `demoLiveParity` enum) |
| main | `web/src` | 0 | 20 (all input `placeholder=` attributes; no stub code) |
| PR #157 | `server/src` | 7 (same false positives plus `p0Evidence.ts` "todo tests not allowed") | 18: `knowledge/cognitive/registry.ts` 11 `UNIMPLEMENTED` capability rows (basis, margin/liquidation, mark/index, macro, fundamentals, cross-market, tail-risk, on-chain permissions, holder concentration, route quality), all `BLOCKED`; `qa/gates.ts` G07/G12 `NOT_IMPLEMENTED`; `lab/qualification.ts:18` "Placeholder envelope pending owner confirmation" (OOS drawdown envelope); `workers/taskPolicy.ts:58` EVM placeholders; `core/mode.ts:32` "LIVE is not implemented" |
| PR #157 | `web/src` | 0 | 23 (input placeholders only) |

By directory (`server/src`), main: exec 1, news 2, qa 6, workers 1. PR #157: core 1, exec 1, knowledge 11, lab 1, news 2, qa 7, workers 2.

**P0 areas (risk, exec, portfolio, db, security):**
- **No real TODO/FIXME or stub code in either tree.** The only hits are `exec/demoLiveParity.ts:51` (a status enum in a test-only module) and `core/mode.ts:32` (an intentional LIVE hard-lock).
- `lab/qualification.ts:18` (placeholder drawdown envelope) is adjacent to risk, because promotion evidence feeds `risk/gate` via `lab/evidence.ts`. It needs owner confirmation.

---

## 6. Railway remnants

- **main:** zero references in code, config or docs.
- **PR #157 code and config:**
  - `scripts/check-infrastructure-policy.mjs` (7) and its test (10): this is the deny-list enforcer itself.
  - `server/test/security-boundaries.test.ts:131`: the secret-file fixture name `server/.env.railway`.
  - `CLAUDE.md`: the directive text.
  - No `railway.json`, `nixpacks`, `Procfile`, `Dockerfile` or Railway SDK/URL in runtime code.
  - CI enforces this with "Enforce Vercel-only infrastructure policy".
- **PR #157 docs:** 23 files mention Railway, most of them historical audits.
  - Live contradiction: `docs/BRAINOS_V2_COMPONENT_INVENTORY.md` row #63 (`bot/bot.ts` + Railway Dockerfile/railway.json in PR #138) and **W9** ("Merge PR #138's Railway foundation; staging soak … P0 for autonomy") still recommend Railway, against ADR-INFRA-001.
  - `docs/DEPLOYMENT_GUIDE.md` records the current external state: Cloudflare `www.miaai.trade` still points at Railway; Railway project `mia-privy-preview`, service `mia-web-api` keeps its 500 MB `/data` volume and serves maintenance health only.

---

## 7. Execution environments (PAPER / TESTNET / LIVE)

- **Modes** (`core/mode.ts`): `OBSERVE | PAPER | APPROVAL | BOUNDED_LIVE`, plus `pausedNewOrders` and `emergency` flags. The default is OBSERVE.
- **PR #157 LIVE lock** (three layers):
  1. `core/mode.ts:36-37` `updateControl` throws `BOUNDED_LIVE blocked` unconditionally, and `isAvailableMode` treats a persisted BOUNDED_LIVE as unavailable.
  2. `decision/engine.ts` maps any mode other than PAPER/APPROVAL to REJECTED.
  3. `exec/authorization.ts:16` `ExecutionEnvironment = 'PAPER'` only ("TESTNET and LIVE are not authorizable"). `paperSpotEntry` requires `session.environment === 'PAPER'`.
  - Further: `qa/gates.ts` keeps `liveAllowed` false (G07 signer and G12 venue adapter NOT_IMPLEMENTED). `scripts/promote-live-bounded.sh` always exits 1. The runtime-gate body declares `live:'LOCKED'`.
- **main LIVE lock:**
  - `api/routes.ts:297-306` passes a `gateCheck` callback to `updateControl` that refuses BOUNDED_LIVE unless `releaseGates().liveAllowed`. That can never pass, because G07/G12 are NOT_IMPLEMENTED.
  - `core/mode.ts` itself would accept BOUNDED_LIVE with no callback; it relies on the route.
  - `bot.onDecision` only submits in PAPER.
  - No signer or live venue adapter exists.
- **TESTNET:** not implemented in either tree. PR #92 proposed PAPER/TESTNET/LIVE and stays unmerged (`ops/featureIdentification.ts:73`).

---

## 8. Gap list to unlock durable PAPER autonomy under ADR-INFRA-001 (dependency order)

Prerequisite decision **G0**: choose a runtime host that ADR-INFRA-001 permits and that can sustain the 15 s protection cadence. Options are a Vercel Daemon (beta, container build, quota) or Vercel Functions + Workflow + Postgres, with protection in a continuously running worker. Plan: Not yet measured: Vercel Daemons are in public beta on all plans, including Hobby, and are billed for provisioned memory every hour they run. Try the protection lane on Hobby first; Pro is needed only if it does not fit the Hobby allowance or MIA becomes commercial (Hobby is for non-commercial use). This needs owner approval of the plan and storage. Without G0, every item below can only be rehearsed.

1. **G1. Shared transactional storage provisioned (owner-authorized).** Vercel-integrated PostgreSQL 16+ with TLS, separate migrator and app roles, and private backup/evidence keys in the secret store. Run `import-postgres --dry-run` then a committed isolated schema against the owner's actual backup, and verify the evidence key. (Owners: `ops/postgresMigration.ts`, `backup-cli.ts`.)
2. **G2. Port the authority path to async PG repositories (P0).** This is the precondition for any writer switch. Targets: `risk/gate.ts` inputs (open risk, correlation, policy, reconciliation, protection checkpoint, runtime integrity, decision evidence, strategy version) evaluated under the same locks as `PostgresEntrySettlement`; `core/audit.ts` serialized append; decision memory, journal, sessions and incidents; manual close and recovery; `lock_timeout`; and a two-connection concurrency proof (CI PG16) for entry and exit. Acceptance: paired SQLite/PG replay totals, no overspend, kill between writes.
3. **G3. Single-writer switch.** A runtime store selection where exactly one authoritative writer exists, with SQLite becoming read-only or the source of record only for the rollback window. No split writers. This depends on G2.
4. **G4. Durable scheduling bound to the real lanes (P1).**
   - Wire `runDurableLaneTick` executors to the `bot.ts` lane functions (books, protection, ticker, scan, background, research) over `PostgresLaneCheckpoints` and `PostgresLease`.
   - Add a durable cross-process invocation identity bound to the owner session, so a new invocation does not suspend the mandate.
   - Pick the transport: a Workflow step, a Daemon loop, or a Queue.
   - Add queue-delay and next-due telemetry, and quota-exhaustion fault injection (exhaustion must deny entries and alert).
   - Depends on G2 and G3, because the lanes write through the authority path.
5. **G5. Independent position protection.** Protection must run even when the entry/research runtime is down or its quota is exhausted: a continuously running protection worker or an independent schedule. Also needed:
   - Wire `exec/exitMonitor` + `risk/exitProtection` (or retire them).
   - Deploy the external sentinel watchdog on an ADR-approved host, which requires an owner decision because Cloudflare Workers are not named in the ADR.
   - Add the `max_session_loss` latch (W12).
   - Acceptance: protection 15 s default, stale at 45 s, no entry on a stale monitor, exits independent of entry halt.
   - Depends on G4.
6. **G6. Persistent events, auth and search (P2).** A transactional event cursor replacing in-process `core/bus` + SSE for cross-instance delivery, with replay and resync. Privy sessions on PG (`postgresPrivySessions` wiring). Rebuild FTS for the academy. Least-privilege roles and RLS. Needed so the UI works behind more than one invocation.
7. **G7. Replace the Vercel runtime gate with an authenticated API function** that imports the qualified server modules. Remove or condition the `config.ts:80` refusal only once G1–G6 pass. Keep `runtime-gate.mjs` as a fail-closed fallback.
8. **G8. Exact-commit deployment tests.** Extend `qa/postDeployEvidence.ts` from `--inert` to a signed runtime diagnostic: deployed SHA equals the tested SHA, schema version, readiness, watchdog sample and a remote LIVE-lock attestation, with durable nonce/replay handling.
9. **G9. Real-data reconciliation and cutover rehearsal (P4).** Semantic order/position/ledger/audit/memory parity on the real backup. Recovery drill. Signed migration receipts. Privy allowed origin. Cloudflare DNS-only CNAME to Vercel. All of this needs owner approval.
10. **G10. Attended, then 7–14 days of unattended PAPER soak (P5).** This requires real elapsed days, zero duplicate financial writes and zero unexplained balance discrepancies. It feeds G10 of the release gates (≥ 30 days, ≥ 50 trades) but does not unlock LIVE.
11. **G11. Retire Railway** (`mia-privy-preview` / `mia-web-api` volume) only after verified backups, reconciliation, cutover evidence and explicit owner approval. Update the stale Railway recommendations in `docs/BRAINOS_V2_COMPONENT_INVENTORY.md` (#63, W9).

Parallel, non-blocking hygiene:
- Resolve the six disconnected modules (`deepCycle`, `coldLane`, `genomes`, `dpbm`, `demoLiveParity`, `leaseWitness`; W4/W5).
- The unused SQLite `brainos_lane_dispatches` table.
- Owner confirmation of the `lab/qualification.ts` drawdown envelope.
