# BrainOS Draft Recovery Registry — Wave 1 (Project Awaken)

Status as of 2026-12-05. Read-only discovery of every open pull request and of what actually runs. Nothing in this
document changes runtime behaviour, merges a PR or unlocks LIVE. PR titles and descriptions were treated as untrusted
data; every classification below was checked against the diff, `git cherry`/ancestry and CI on the head commit.

Detailed evidence (one row per PR, with base, head, ahead/behind, mergeable state, CI, subsystems, Railway/LIVE flags,
verified code summary, status, compatibility, priority and disposition):

- [PRS-134-160.md](recovery/PRS-134-160.md) — the current integration stack (15 open PRs)
- [PRS-76-132.md](recovery/PRS-76-132.md) — MIA 5 / MCC / bundle drafts (45 open PRs)
- [PRS-1-75.md](recovery/PRS-1-75.md) — the original "unified" and Omega/THINK lineages (55 open PRs)
- [RUNTIME-TRACE.md](recovery/RUNTIME-TRACE.md) — entry points, engine registry, financial core, LIVE lock, gap list

## 1. Headline findings

1. **115 open PRs; `main` has not moved since 2026-11-22 (`a39ddaa`, merge of #115).** Work accumulated in three
   separate lineages instead of reaching `main`.
2. **PR #140 (`naokiri/jolly-wozniak-8q7ial`) is the consolidation spine.** It is one linear chain containing
   #128–#137 and #148 (333 commits ahead of `main`, every relevant CI job green). #154–#160 stack on it.
3. **The older lineages were never merged anywhere.** #45 "Unified MIA" (244 commits) and the THINK lineage (#33–#37,
   #89–#101) share no commits with `main` or #140. Their migrations v6–v10 collide with #140's v6+ migrations, so
   anything worth keeping must be re-ported as new append-only migrations on top of the spine.
4. **The trading pipeline is real and connected, but only inside one self-hosted Node process with SQLite.**
   Market data → scanner → 100 deterministic workers → QCI (evidence) → decision → `risk/gate.ts` → `exec/oms.ts` →
   ledger. The risk gate is evaluated at decision time and again inside the OMS write transaction.
5. **Nothing can run it in production yet.** On Vercel every `/api/*` returns `503 runtime_not_certified` by design;
   `config.ts` refuses serverless import. The PostgreSQL stores, the durable lane-tick driver and the watchdog exist
   but are only exercised by tests. No approved continuous host exists (gap G0).
6. **LIVE stays locked in every tree** (`core/mode.ts`, `exec/authorization.ts`, release gates G07/G12). No open PR
   adds a live order path except #92 (signed Binance TESTNET path — rejected while LIVE is locked). TESTNET does not
   exist yet.
7. **Real stub debt is near zero.** One owner item: the placeholder drawdown envelope at `lab/qualification.ts:18`
   feeds risk-gate evidence.

## 2. Disposition of all 115 open PRs

No PR is merged, closed or edited by this registry; closing and merging remain owner decisions.

| Disposition | PRs |
|---|---|
| **Spine — merge first (owner approval)** | #140 |
| **Complete on top of the spine, in order** | #157 (invalid-book price guard; durable lane-tick driver not yet wired), #158 (Privy owner auth + MFA; folds in #154, #155), #156 (ticker ingress), #160 (SMC evidence — rebase first: conflicts with #156 `e2e/app.spec.ts` and #157 `ResearchPanel.tsx`), #159 (code splitting, any time after #140) |
| **Already contained in #140 — close as superseded** | #134, #135, #136, #137, #148, #128, #129, #130, #131, #132, #88, #111, #127, and re-implemented: #76, #112, #116, #117, #118, #119, #121, #125, #126 |
| **Superseded by a newer PR — close** | #79, #81, #85, #87, #91, #106 (keep only the DPI adapter idea), #123, #154 and #155 (inside #158), #114 (inside #156), #41 (ported to #140), #74, #53, #29, #45, #40, #63, #64 |
| **Already on `main` — close** | #6 (and the API core of #8) |
| **Conflicts with ADR-INFRA-001 — close** | #138 (Railway config; re-cut its landing page on #140 if wanted), #141 (manual Railway deploy), #116's Dockerfile/compose, #25 (Google sign-in outside Privy), #46's Cloudflare deployment plan |
| **Duplicate PR on the same head branch — close** | #83, #86, #90, #93, #94, #98, #100, #22, #47, #57, #65, #70, #73 |
| **Rejected** | #92 (signed exchange path while LIVE is locked) |
| **Low value / docs only / stale — archive** | #80, #95, #97, #101, #120, #124, #21, #55, and the P2/P3 integrations listed under §3.3 if no longer wanted |
| **Recover by re-porting onto #140** | see §3 |

## 3. Recovery list (unique, valuable work not on `main` or in the spine)

### 3.1 P0 — capital protection and financial integrity

| ID | Source | What to recover | Notes |
|---|---|---|---|
| R-01 | #113 | 30-minute re-entry cooldown after STOP/TRAIL_STOP exits, plus DITAS no-trade guard | **Mechanism already in the spine** (`stopLossCooldownMs` / `postExitCooldownMs` in `risk/gate.ts`, tested in `risk.test.ts`), but it defaults to off. Turning on a 30-minute default changes the owner-accepted risk policy, so it is an owner decision (§6). The DITAS no-trade guard stays unported |
| R-02 | #110 | Regression test: stop with fresh ticker but stale depth must preserve the position | **Done in Wave 2** (`server/test/oms.test.ts`) |
| R-03 | #14 | Ledger reconciliation inside backup verify | |
| R-04 | #72 (replaces #64) | Read-only, account-scoped venue reconciliation evidence | |
| R-05 | #34, #37, #27 | Authority-boundary, worker fault-injection and risk-gate sizing tests | Tests only |
| R-06 | #18 | Master-repair fixes: exits survive a bad stored policy, single evaluation clock, QCI adverse evidence never masked, orphan-cash reconcile, mode transitions fail closed | Verify each against #117/#119 first |
| R-07 | #62 | Fail-closed lease takeover | Check against #140's epoch-fenced lease |
| R-08 | #67 | Macro veto in the risk gate | Changes the canonical gate — trading-risk review required |
| R-09 | #43 | Durable transactional outbox | Only if G6 adopts it as the event cursor |

### 3.2 P1 — intelligence and learning

| ID | Source | What to recover |
|---|---|---|
| R-10 | #59 | Indicators stay empty until their windows are complete — **done in Wave 2** (`features/indicators.ts`, `features.test.ts`) |
| R-11 | #28 | DITAS similarity no longer looks ahead in time — **done in Wave 2** (`ditas/service.ts`, `ditas-market.test.ts`); #28's twin-ladder edit was malformed and is not ported |
| R-12 | #109 | WIN whale intelligence (evidence registry, FIFO profiler, learn only from complete exits); renumber migration |
| R-13 | #26, #66, #69 | Multi-timeframe chart analysis, paper stress and tail-risk estimate |
| R-14 | #58 | Backtests labelled with the real instrument |
| R-15 | #75 (contains #63) | Guardian prompt-injection screening for untrusted text |
| R-16 | #89, #101, #33, #35, #36, #56/#61 | THINK FAST/DEEP diagnostics, decision replay, timeframe conflict, B-MIND — rewrite onto #140 |

### 3.3 P2 — execution evidence and integrations

R-17 #82 opt-in ATR Chandelier exit · R-18 #84 / #71 T+5s markout evidence · R-19 #97 deterministic account-scoped
client-order IDs (idea, for future certification) · R-20 #95 read-only multi-market adapters (deferred) · Optional,
owner to confirm still wanted: Telegram (#23/#24), Solana/Pump.fun (#46/#50/#52), CCXT (#30), DeFi (#31), Python labs
(#32), prediction markets (#39), notification centre (#15), privacy mask (#48), Titan ranker (#19).

## 4. Runtime truth (PR #157 tree)

| Component | Status |
|---|---|
| Lane scheduler (`bot/bot.ts`: protection 15 s, books, hot, scan, background, research) | Running in a self-hosted process, epoch-fenced lease, SQLite checkpoints |
| 100 workers (`workers/registry.ts`) | Running; deterministic, 86 data-driven, 11 explicitly blocked on missing providers, 3 constant rules |
| QCI consensus → decision → risk gate → OMS → ledger | Running; risk gate authoritative and re-checked in the write transaction |
| Research, choice, Solana/futures, DITAS forecasts | Running as shadow evidence only |
| PostgreSQL ports (13), exit monitor/protection contract, watchdog, `runBoundedTick`, `ops/postgresLaneTick.ts` | **Test-only — not wired** |
| `deepCycle`, `coldLane`, `genomes`, `dpbm`, `demoLiveParity`, `leaseWitness` | Disconnected |
| Vercel `/api/*` | `503 runtime_not_certified` by design |
| Event bus | In-process + SSE; no durable cursor or replay |
| TESTNET environment | Missing |

## 5. Ordered gaps to durable PAPER autonomy (ADR-INFRA-001)

| Gap | Requirement | Depends on | Owner action |
|---|---|---|---|
| **G0** | Approved continuous host able to run the 15 s protection lane (candidates: Vercel Daemon, or Vercel Functions + Workflows with protection in a continuously running worker) | — | **Yes: choose the host.** Not yet measured: Vercel Daemons are in public beta on all plans, including Hobby, and are billed for provisioned memory every hour they run. Try the protection lane on Hobby first; Pro is needed only if it does not fit the Hobby allowance or MIA becomes commercial (Hobby is for non-commercial use) |
| G1 | Provision shared PostgreSQL; import the real backup in an isolated schema | G0 | Yes (storage, backup) |
| G2 | Port the risk-gate inputs, audit, memory, sessions and recovery to async PostgreSQL under shared locks; two-connection concurrency proof. In progress: policy, entry throttle, strategy admission, account protection (owner control, unreconciled orders, open incidents, unprotected positions), account state (cash, equity, open and stress risk, daily/weekly/drawdown marks, loss streak, missing marks, crossed stops), runtime integrity, evidence integrity and strategy qualification have shared contracts with paired SQLite/PostgreSQL tests; their PostgreSQL reads fail closed on a 2 s statement timeout (PostgreSQL 16 test). Correlation and executable marks are in-memory market inputs, passed in rather than read from a database. Storage health measures the SQLite volume; the PostgreSQL gate can instead measure the database itself (`ops/postgresStorage.ts`: `pg_database_size` against the plan quota stated in `MIA_POSTGRES_STORAGE_QUOTA_MB`, same CRITICAL/LOW thresholds; an unset quota or failed read is UNKNOWN and denies new entries; `postgres-storage.test.ts`). The canonical gate now reads every input through one `RiskReads` interface (`evaluateRiskWith`); `risk/postgresGate.ts` evaluates it over one read-only PostgreSQL snapshot and reaches the same decisions as the SQLite gate in paired tests (the PostgreSQL ledger check is stricter: rows missing exact units are refused). The PostgreSQL entry booking unit (`exec/postgresSettlement.ts`, required `riskGate`; a request without it is refused and recorded) re-runs that gate under its fence and financial locks, as SQLite does under its write lock, and books with the gate's own sizing, refusing an authorization wider than the gate now issues (bundle legs too, with their equal-share reduction); under READ COMMITTED the gate accepts the held ledger lock in place of a snapshot, because every PostgreSQL position writer takes it first (guarded by a test). Every PostgreSQL rehearsal transaction sets a 5 s `lock_timeout` (`POSTGRES_LOCK_TIMEOUT_MS`), so a unit stuck behind a lock fails and rolls back (PostgreSQL 16 test). The entry unit also re-verifies the stored decision and its committed consensus evidence (`decision/postgresCommitment.ts`, the same `decisionEvidenceDenialWith` contract as SQLite, refused with nothing written) and writes its FILL and recorded-refusal journal rows inside the unit (`journal/postgresJournal.ts`; paired tests match SQLite's kind, reference and summary; the PostgreSQL FILL detail records the policy version rather than the full gate result). The owner's manual close (one position, or all) has a PostgreSQL port (`exec/postgresManualClose.ts`): owner-only, audited first, protected MANUAL_CLOSE exits that open the incident in the same transaction when no executable book exists, and the same EXIT, AUTOPSY and INTERVENTION journal rows as SQLite (the autopsy can never block an exit); the recovery reads (order quarantine, missing protective stops) have PostgreSQL versions (`exec/postgresRecovery.ts`); paired tests in `close-recovery-paired.test.ts`. Owner session controls have PostgreSQL versions (`ops/postgresDurableSession.ts`): halts, the close request (emergency engages the kill switch) and the drain close, which refuses while positions, pending approvals or unreconciled orders/ledger/fill evidence remain (`session-paired.test.ts`); opening a session stays with runtime wiring because it depends on in-process engine preflight. Decision memory has a PostgreSQL writer (`decision/postgresDecisionMemory.ts`): the decision row and its hash-chained DITAS event are written together under an exclusive chain lock, deduplicated per key, snapshot-checked per instrument, and the chain still verifies (`decision-memory-paired.test.ts`). Not wired to the runtime. Remaining: set the quota for the chosen plan when wiring | G1 | — |
| G3 | Single authoritative writer switch. In progress: `ops/financialWriter.ts` names exactly one writer (SQLite; PostgreSQL is still refused, per the owner decision of 2026-12-11). `MIA_SQLITE_ROLE=rollback-read-only` opens an existing, fully migrated SQLite file as the rollback window's frozen source of record: read-only at the engine level, never created or migrated, every write transaction refused, and the server and engine refuse to start because no writer is named (`sqlite-rollback-store.test.ts`). The owner's spot paper session open has a PostgreSQL version (`PostgresDurableSessions.openSpotSession`, `requirePaperSpot`): under the engine fence and the ledger lock it builds the mandate from this store's newest policy and exact paper cash (`buildMandateWith`), checks this store's own owner controls, cancels unfilled approvals, and commits the session, its event and the owner audit row together (`session-open-paired.test.ts`); the engine preflight passed in still reads the incumbent store and must move with the runtime wiring. The stop monitor has a PostgreSQL version (`exec/postgresStopMonitor.ts`) that plans every pass with the same pure protection plan as `monitorPositions` (`exec/protectionPlan.ts`: direction, quote age, exit metadata, targets, trail and TIME exit). Each pass runs under the engine fence, locks the position and then the ledger (the risk gate's position reads rely on that lock), re-checks the plan's quote age on the database clock after the lock waits, refuses when the database and market clocks differ by more than 1 s, compare-and-sets the plan's snapshot, and sells only through the exit unit's book-priced fills; every refusal opens or refreshes the protection incident and a verified pass recovers it (`stop-monitor-paired.test.ts`). It is not wired to the engine. The engine's protection lane has a PostgreSQL version (`exec/postgresProtectionLane.ts`): the stop monitor, mandate expiry, the drain close and the marks checkpoint in the incumbent order and containment, so a failed monitor or marks checkpoint denies entries and a lost lease always propagates (`protection-lane-paired.test.ts`). The paper spot preflight is now one pure projection of store facts (`paperSpotPreflightFrom`) and the entry authority one rule over injectable reads (`entryDenialFrom`), and `ops/postgresSessionPreflight.ts` gathers the same facts from PostgreSQL; the session open can run it on its own unit, and both stores reach the same checks before and after an open (`session-open-paired.test.ts`). The engine's entry lane has a PostgreSQL version (`exec/postgresEntryLane.ts`): the bot's decision feed into the gated entry unit and the approval queue. It refuses unless the in-process monitor heartbeat is current and belongs to this store's protection checkpoint; an existing order answers DUPLICATE first; the entry authority (`ops/postgresEntryAuthority.ts`) and the mode are judged on the later of app and database time; an expired consensus or a gate or authorization refusal is recorded as a REJECTED entry order, in the SQLite order, while missing decision evidence, an authority conflict or a lost lease write nothing; the booking unit and the approval queue re-run the authority and the decision-evidence check under their locks and price only against a fresh executable book (`entry-lane-paired.test.ts`). Every piece of decision evidence now has a PostgreSQL writer: the QCI consensus commit (`qci/postgresCommittedEvidence.ts`, the same row bytes as SQLite from the shared `consensusCommitRow`, its own transaction under a 250 ms statement timeout, the receipt returned only after an on-time commit), and the decision row, memory snapshot and DECISION event (`decision/postgresDecisionMemory.ts`); a decision whose evidence exists only on PostgreSQL books through the entry lane, and a forged receipt writes nothing (`consensus-commit-paired.test.ts`, `entry-lane-paired.test.ts`, and a blocked commit cancelled at its budget on PostgreSQL 16 in `postgres-distributed.test.ts`). The lanes are bound to an engine driver over the durable lane tick (`exec/postgresEngine.ts`, not constructed by any runtime path): it holds the engine lease on PostgreSQL; a new generation runs the takeover integrity checks on PostgreSQL (`ops/postgresIntegrity.ts`, the same verdicts as `takeoverIntegrity`, `integrity-paired.test.ts`) and stores the record under the fence; a check that cannot run or a failed approval expiry refuses the takeover and releases the lease, an entries-only failure keeps protection and denies entries, a failed store or session recovery keeps protection while online entries stay denied without the generation's proof, and a lost lease returns to standby. Each tick runs protection, then the scan's decisions only after protection completed, then the background integrity refresh when due (`postgres-engine.test.ts`). The scan's decision evidence now has a PostgreSQL path (`decision/postgresDecision.ts`): the proposal snapshot captured at the database clock with PostgreSQL owner controls and prior-outcome recall (`ditas/postgresRecall.ts`, the same reader core as SQLite), the consensus assembled by the same coordinator and committed on PostgreSQL, and the decision made by the same pure core as `decide()` from PostgreSQL facts, with the risk gate on PostgreSQL and the decision row and DECISION event written together; tested in `scan-evidence-paired.test.ts` and `ditas-recall.test.ts`. The scan's store reads also have PostgreSQL readers sharing the SQLite rules (`decision/postgresScanInputs.ts`): the context inputs (policy, account, out-of-sample strategy stats), correlated open positions, the scan ledger's settlement cursor and stored decision history, and the NO_SIGNAL/REJECTED records; tested in `scan-inputs-paired.test.ts`. Every PostgreSQL entry, bundle leg and approval now must judge the full entry authority on PostgreSQL inside its unit (`storeAuthority` is required; a request without it is refused with `STORE_AUTHORITY_REQUIRED` before anything is written). The PostgreSQL scan loop `decision/postgresScan.ts` drives these, sharing the pure scan steps with the SQLite `scanOnce` (`scan-loop-paired.test.ts`). Manual analysis has a PostgreSQL version (`postgresAnalyzeInstrument`, same shared steps as `analyzeInstrument`). The scan loop refuses a key another scanner already decided and re-checks the paper session at the decision write. `exec/postgresRuntime.ts` is the PostgreSQL runtime the composition root would start (engine plus scan loop on a timer), not reachable while the writer switch refuses. Remaining: moving the HTTP API (144 routes; step 1, the store seam and fail-closed route guard, is done) to PostgreSQL; selecting the PostgreSQL driver at the composition root. The cutover and rollback runbook (`docs/brainos/CUTOVER_RUNBOOK.md`) has rehearsal commands for an imported schema: `integrity-postgres`, `compare-postgres` (every canonical table by typed content digest, plus a readable summary from one query set; `--final` also fails on any cutover blocker) and `rehearse-engine` (one offline tick that books nothing and releases its lease), tested in `rehearsal-tools.test.ts`. Still missing: the PostgreSQL → SQLite reverse export, or the owner's written acceptance of its absence; and the owner's switch decision | G2 | — |
| G4 | Bind the durable lane tick to the real lanes with a session-bound invocation identity and a transport | G3 | — |
| G5 | Independent position protection (exit monitor, watchdog, session-loss latch) | G4 | Watchdog host |
| G6 | Persistent events, Privy sessions and search on PostgreSQL | G2 | — |
| G7 | Replace the 503 gate with an authenticated API function; lift the `config.ts` refusal | G1–G6 | — |
| G8 | Signed exact-commit post-deploy checks | G7 | — |
| G9 | Real-data reconciliation and cutover rehearsal | G8 | Yes |
| G10 | Attended, then 7–14 days unattended PAPER soak | G9 | Real elapsed time |
| G11 | Retire Railway after verified backups and reconciliation | G10 | Yes |

## 6. Owner decisions required

1. **G0 runtime host and plan.** Everything from G1 on can only be rehearsed until this is chosen.
2. **Merge #140** (large; review in slices) and close the PRs listed as superseded, duplicate or conflicting.
3. Confirm the `lab/qualification.ts:18` drawdown envelope, and whether the accepted risk policy should set
   `stopLossCooldownMs` (for example 30 minutes, as PR #113 proposed). It is currently off unless you set it.
4. Disconnect legacy deploy checks that fail on older PRs: Cloudflare "Workers Builds: naokiri" and the old Vercel
   projects `naokiri` / `naokiri-server`.
5. Decide which optional P2/P3 integrations in §3.3 are still wanted.

## 7. Next work (Wave 2, no owner decision needed)

Done: R-02, R-10, R-11, and the SYNAPSE V2 foundation (`SYNAPSE_V2.md`). Next: R-03 (ledger reconciliation inside
backup verify), R-05 (authority-boundary, worker fault-injection and sizing tests), then R-06 item by item. G1–G6
rehearsal work continues against the CI PostgreSQL 16 service until the Vercel Daemon host (G0) is provisioned.

## Integration rehearsal (2026-12-06)

Nine drafts (#140, #170, #168, #156, #159, #161, #169 with #157, #160, #162 with the Privy chain) merge into one
tree that passes the full offline gate. The order and each resolution are in [INTEGRATION_ORDER.md](INTEGRATION_ORDER.md).
#166 and #167 wait for the owner's choice of sign-in base.
