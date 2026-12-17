# MIA BrainOS — specification traceability (2026-11-25)

This document maps the owner's **MIA BrainOS — Autonomous Intelligence Workflow** brief to the code that already
fulfills each responsibility, so new work repairs integration instead of adding a second engine. It was produced by
reading the code on this branch, which is the open draft stack `main ← #128 ← #129 ← #130 ← #132 ← #135 ← #137`
(head `b2005c1`) plus the session-boundary increment described in §5.

**Status legend.** *Implemented*: code and tests exist on this branch. *Partial*: the responsibility exists but part of
the brief is missing. *Research-only*: evidence is produced but has no execution authority. *Open*: not implemented.
Nothing here is on `main` until the stack is reviewed and merged. Paper trading only; LIVE stays locked.

## 1. Why no new "brain" service was added

The brief's own rule is "audit whether an existing engine already performs its responsibility; repair its integration
before creating a replacement." The stack already has one leader-fenced engine (`server/src/bot/bot.ts`), one risk
authority (`server/src/risk/gate.ts`), one OMS (`server/src/exec/oms.ts`), one ledger (`server/src/portfolio/ledger.ts`),
one durable session state machine (`server/src/ops/durableSession.ts`) and one memory/evidence store family (DITAS,
knowledge A–F, audit log). A separate "BrainOS orchestrator" would duplicate the engine's scheduling and lease fencing.

## 2. Operating phases (brief §2)

| # | Phase | Canonical owner on this branch | Status |
|---|---|---|---|
| 01 | Initialization | `bot/bot.ts` `holdEngine` + `ops/lease.ts` (engine lease), `ops/integrity.ts` `takeoverIntegrity` (quick_check, schema, audit chain, decision-memory chain, ledger reconcile, protective stops) | Implemented |
| 02 | Awakening | `recoverDurableSessionAfterTakeover` (suspends any prior session), `exec/recovery.ts` `unreconciledPaperOrders` | Implemented |
| 03 | Perception | `market/fabric.ts`, `market/quality.ts`, `providers/*` | Implemented (spot); derivatives/on-chain research-only |
| 04 | Understanding | `market/scanner.ts`, `regime/regime.ts`, `chart/analysis.ts` | Implemented |
| 05 | Cognition | `workers/*`, `qci/coordinator.ts`, `qci/challenge.ts`, `decision/think-router.ts` | Implemented |
| 06 | Decision | `decision/engine.ts` (NO_TRADE is a first-class result); `choice/arbitration.ts` shadow comparison | Implemented; Choice is shadow-only |
| 07 | Validation | `risk/gate.ts` re-run inside the OMS write transaction; `ops/paperSpotEntry.ts` session gate | Implemented |
| 08 | Execution | `exec/oms.ts` `submitEntry` (depth-walk fill, idempotent client order IDs, fenced writes) | Implemented (paper) |
| 09 | Supervision | Independent protection lane in `bot/bot.ts` → `oms.monitorPositions`; `exec/incidents.ts` | Implemented |
| 10 | Adaptation | Trailing stop and partial targets in `lab/exits.ts` via the OMS | Partial (see §4) |
| 11 | Exit | Stop, trailing stop, targets, time exit in `oms.monitorPositions` | Implemented |
| 12 | Reflection | `ditas/*` decision ledger, `oms.autopsy`, `journal/*` | Partial |
| 13 | Learning | `lab/lab.ts` strategy health/suspension, `ditas/calibration.ts`, `ditas/forecastVerifier.ts` | Research-only; no automatic promotion |
| 14 | Continuation | Scan lane cadence in `bot/bot.ts` | Implemented |

## 3. Awakening checks (brief §3) → Run Session preflight

`GET /api/session/paper-spot` (`ops/sessionPreflight.ts` `paperSpotSessionPreflight`) gates **Run Session**:

| Brief step | Check id(s) | Status |
|---|---|---|
| System initialization | `execution-lane` (current leader holds the engine lease) | Implemented |
| Memory restoration | Takeover integrity + boot recovery (§2, 01–02) | Implemented |
| Security verification | `owner-verification` (step-up available), `owner-control`, owner step-up on POST `/run` | Implemented. Exchange credentials: not applicable to paper |
| Portfolio reconciliation | `paper-account`, `paper-recovery`, `position-protection` | Implemented |
| Market synchronization | `position-protection`: the protection lane ran recently and every open position has a fresh executable price and book | Partial: no market-wide ticker freshness check before Run; each entry still requires fresh quotes and books in the risk gate and OMS |
| Capital and risk boundaries | Trading mandate capital ceiling (`ops/tradingMandate.ts`); the proposed `session-boundaries` check was removed (see the supersession note) | Partial: session-loss limit pending (W12) |
| Restricted / recovery state | `ENTRY_SUSPENDED_RISK_HALT`, `RECOVERING_ON_BOOT`, `EMERGENCY_KILL_SWITCH` | Implemented |

## 4. Position monitoring (brief §8)

| Condition | Owner | Status |
|---|---|---|
| Profit target reached | `oms.monitorPositions` partial targets | Implemented |
| Strong trend continuation | Trailing stop after `trailAfterR` | Implemented |
| Stop-loss triggered | OMS-monitored protective stop | Implemented |
| Session closed | `requestPaperSpotClose` → drain → `finishDurableClose` | Implemented |
| Exchange connection failure | Stale/missing data ⇒ no invented fill, persistent incident, entries blocked | Implemented |
| Excessive loss in the session | Session loss REFLEX was removed with that design (see the supersession note) | Pending (W12); policy daily, weekly and drawdown breakers still apply |
| Strategy invalidation, market reversal | — | Open |
| Liquidity deterioration | Incidents only; no discretionary protective exit | Partial |
| Whale selling pressure | `whales/prints.ts` evidence only | Open (draft #111 not wired) |
| Excessive portfolio exposure | Risk gate denies new entries; no automatic reduction | Partial |

## 5. Increment delivered here: owner-set session boundaries + REFLEX

> **Superseded (2026-11-25).** PR #139 merged a canonical trading mandate (`ops/tradingMandate.ts`, migration 7) into
> #137 with its own capital ceiling. The separate boundaries table below duplicated that authority and used the same
> migration number, so it was removed from this branch. Its loss-limit ideas are tracked as W12 in
> `docs/BRAINOS_V2_COMPONENT_INVENTORY.md`, to be added to the mandate. The text below is kept as design history.

The brief makes the owner responsible for "authorizing a session and establishing capital and risk boundaries."
On #137, **Run Session** accepted only step-up; boundaries came solely from the account-wide risk policy.

- **Run Session requires** `capitalLimitUsd` and `maxSessionLossUsd` (`ops/sessionBoundaries.ts`). Validation: positive,
  finite, loss ≤ capital, capital ≤ current paper equity, every open position priced. Stored per fence epoch in
  migration **v7** `brainos_session_boundaries`, in the same transaction that opens the session; any refusal rolls back.
- **Capital boundary**: the entry notional of all open paper positions plus the executed fill notional must stay within
  the limit. Fees are not capital; they count toward the loss. Deny-only: sizing by the risk gate is unchanged.
- **Loss boundary**: session P&L is measured at liquidation value (fresh bid less the exit fee) and is
  deposit-invariant: (equity − net deposits) − the same measure at Run, so deposits and withdrawals never count.
- **Pre-trade loss headroom**: an entry is allowed only if the worst case stays within the limit: current session P&L,
  minus the loss if every open position exits at its stop (with the policy stop-fill buffer and exit fee), minus the new
  trade's planned maximum loss from the OMS depth walk. Both boundary checks run in `exec/oms.ts` `submitEntry` after
  the executed fill is simulated and before any write.
- **Fail closed**: a missing, stale (older than `maxExecQuoteAgeMs`) or future-dated quote for any open position makes
  the loss unverifiable. Entries are denied, but no breach is recorded.
- **Latched breach**: the first verified observation of loss at or beyond the limit, whether in an entry check or the
  REFLEX, records the breach. It never clears for that session generation, even if the price recovers.
- **REFLEX** (`enforceSessionLossBoundary`): latches the breach in its own transaction, then moves the session to
  `ENTRY_SUSPENDED_RISK_HALT`, cancels pending paper approvals and sends a CRITICAL notification. If that state change
  fails, the latch still blocks entries. It runs in the protection lane **after** `monitorPositions`, inside its own
  error guard, so it can never delay an exit. Resuming requires the owner to close the session and authorize a new
  one, which takes a new baseline.
- **Limits of the guarantee**: the headroom check bounds the loss at planned stop fills. A gap through a stop (the
  tests use a 40% gap) can still realize more than the limit; the REFLEX then stops new entries. Installations that
  never created a session checkpoint keep their earlier controls and have no session boundaries until the owner
  selects Paper or Approval or runs a session (existing #137 behavior).
- **Visibility**: the preflight returns a `session-boundaries` check and a `boundaries` payload; Autopilot asks for both
  limits in the Run dialog (pre-filled with 50% of equity and 2% of equity) and shows capital in use and session P&L.
- **Compatibility**: a session that was running before v7 has no boundaries row and is denied new entries
  (`SESSION_BOUNDARIES_MISSING`) until the owner closes it and runs a new one. Takeover already suspends sessions.

Tests: `server/test/session-boundaries.test.ts` covers validation and rollback, capital and headroom rejections without
ledger writes, open-position capital and stop risk, and a position carried over from before Run. It also covers the gap
REFLEX with continued stop protection, a breach that stays latched after recovery and after a failed state change,
missing, stale and future-dated quotes, deposit invariance, a legacy session, the protection-lane REFLEX and its
notification, and the v6→v7 upgrade. The `durable-session`, `brainos-paper-flow` and `api` tests were updated. An
independent trading-risk review found no critical or high issues; its three medium findings (loss headroom, stale
quotes, breach latch) are fixed as described above.

## 5a. Isolated historical session simulation (2026-11-25)

`server/src/lab/sessionSimulation.ts` connects the historical tape (`lab/tape-reader.ts`) to MIA's existing trading
logic without any financial authority. It never opens the database, the OMS, the ledger or a lease.

| Concern | Reused owner | Simulation behavior |
|---|---|---|
| Signals | `lab/strategies.ts` capsules, `regime/regime.ts`, `features/indicators.ts` | From closed candles only, once the tape clock reaches each close boundary |
| Candle validation | `lab/backtest.ts` `assertStrategyHistory` (extracted, unchanged) | Same checks as the backtester |
| Sizing | Formula of `risk/gate.ts` | `simulatedEntrySizing`; a parity test compares it with `evaluateRisk` |
| Entry checks | Same rule set as the risk gate and OMS | Spread, slippage, price through stop, notional cap at the executed price, per-trade risk, cash |
| Session limits | Same rule as `ops/tradingMandate.ts` `mandateCapitalDenial` | Open cost + realized loss + entry cost (fees included) within the authorized capital. Optional `maxSessionLossUsd` models the proposed W12 extension (headroom and latched loss limit) |
| Exits | `lab/exits.ts` `stepExit` (shared with the paper OMS) | Against the bid; an exit larger than displayed bid depth is deferred, never invented |
| Execution | Causal book replay | First matching book at or after signal + latency, within max wait; buys use ask depth |

The report gives equity at liquidation value, drawdown, trades in USD and R (via the backtester's `stats`), rejection
counts by reason, the loss-limit breach and a determinism hash. `npm run simulate -- --strategy <id> --candles <json>
--tape <ndjson.gz> --symbol <s> --cash <usd> --capital <usd> [--max-loss <usd>]` runs it offline.

Not modeled: worker/QCI consensus, the decision engine, cross-venue checks, cooldowns, correlation, adaptive sizing,
multiple instruments and funding settlement. Results are research evidence about a strategy capsule and its execution
costs. No real dataset has been supplied, so no strategy performance has been measured.

Finding from the first synthetic run (resolved, inventory W11): when the 25% notional cap sized a position (tight
stops), the risk gate sized it at the top ask while the OMS enforced the cap at the executed price, so any fill worse
than the top ask was refused with `POSITION_NOTIONAL_LIMIT`. Since `c98c8c1` the gate sizes the cap at the worst
permitted entry (top ask plus `maxSlippageBps`), so a fill within the slippage policy fits the cap. The OMS check
remains as a backstop and has its own test (`oms-notional-backstop.test.ts`). An independent trading-risk review found
no blockers; its test-coverage findings were addressed in the follow-up commit.

## 6. Remaining gaps, in recommended order

1. **Land the stack.** #128 → #129 → #130 → #132 → #135 → #137 (and this increment) are open drafts totaling roughly
   12,800 added lines. Every later BrainOS phase depends on them. Review and merge in dependency order before adding
   more surface.
2. **Discretionary exits** (§4 open rows): strategy invalidation, reversal, liquidity deterioration and exposure
   reduction need trading-risk review and replay evidence before automation. Reconcile with draft #111 rather than
   writing a parallel evaluator.
3. **FAST and DEEP execution lanes** remain research-only: FAST needs verified token safety and sell routes; DEEP needs a
   derivatives OMS adapter with margin and liquidation controls.
4. **REFLECT → learning loop**: closed-trade attribution and shadow vetoes are in drafts #112/#113; promotion must stay
   owner-reviewed.
5. **Session capital-aware sizing**: today the capital limit denies an entry that does not fit; sizing it down to the
   remaining headroom would belong in `risk/gate.ts` and needs its own risk review.
6. **LIVE**: remains locked behind G01–G14, a certified venue adapter and signer, and explicit owner authorization.


## 7. Release 1–6 attachment reconciliation (2026-11-29, PR #140)

These drafts supplement the canonical stack; they are not directly executable replacements for its schema.
Eleven substantive PDFs describe Releases 1–6; one attached PDF is blank. The proposed UUID re-key, second
capital account, alternate OMS, duplicate worker registry, and independent execution authority are explicitly
not imported. Preserve source identity, canonical PAPER_ACCOUNT, the owner-bound session and risk policy,
and a hard-locked LIVE path. See [deployment guide](../DEPLOYMENT_GUIDE.md) for the shared-storage rehearsal.

| Release | Existing authority / implemented increment | Remaining or blocked |
|---|---|---|
| R1 foundation, migration and recovery | Existing encrypted restore/inventory; exact verified PostgreSQL import and rollback-only dry run; append-only migration 17; same lease epoch, database-clock acquire/renew/release, durable bounded pending dispatch, duplicate rejection and uncertain-outcome latch; NUMERIC(38,18) string/BigInt helpers (current 8-place ledger remains authoritative). | Actual authenticated source backup + approved hosted destination; asynchronous domain repositories/financial transactions, database roles, independent position protection on shared storage, Vercel scheduler transport. |
| R2 Foundation of Truth | Canonical fabric, freshness and provenance validation, deterministic fixed-point trade bars; new consecutive-failure circuit breaker and single half-open probe, automatic denial of new entries on primary provider outage even with a fresh cache; fresh-book protection still independent. | Durable provider state, sequence-validated streaming, gap recovery and finalized Solana backfill on real feeds; end-to-end latency certification. |
| R3 certified PAPER loop | Existing SENSE–THINK–DEFEND–EXECUTE–MONITOR–REFLECT flow and canonical OMS transaction; additional owner-configurable account-wide/correlated notional headroom against conservative execution bounds and fresh position marks. | Full shared PostgreSQL financial authority, cross-market exposure/replay actual multi-venue execution, and real strategy qualification. |
| R4 FAST and DEEP | Existing Solana research and futures research adapters; canonical PAPER spot scanner persists the exact settlement cursor and candle expiry in automated decision evidence; restart resumes capacity waiting without replaying a decision absent new settled capacity. | No executable FAST/Solana or leveraged DEEP adapter until independently verified sellability, streams, contract/margin/funding/liquidation and same canonical settlement/ledger integration; no new venue authority. |
| R5 intelligence | Existing 100-worker registry, deterministic budget pool, signed evidence and calibration; mandatory workers cannot be quarantined/discounted, and missing/invalid/abstaining required evidence blocks actionable consensus; nullable Brier skill versus the observed-cohort reference is descriptive evidence only. | Shared DB evidence/certificate permission boundary, verified real-data cohorts, model improvement evidence and performance/strategy qualification. |
| R6 security and release gates | Trader Joe LLM tools read only inside query-only SQLite snapshots; advisory account marks no longer write; stored evidence explicitly historical; owner manual analysis and standalone pause separate. G10 shows historical duration/day evidence without declaring LIVE ready. | Approved independent security review, least-privilege PostgreSQL roles, trusted isolated signer, venue certification, prospective PAPER soak, owner-approved bounded LIVE; present build remains PAPER-only. |

No cutover, real funds authorization or infrastructure retirement is established by local or CI fixture tests.

## 8. Foundation of Trust V3 increment

The V3 document lists 100 recommendations and six planned releases. This increment targets the capital integrity and protective execution gaps in the existing PAPER foundation of PR #140.

| V3 item | Canonical change | Regression evidence |
|---|---|---|
| 2, 6 | Execution uses a hard 60-second order-book age ceiling. A valid positive integer override can tighten it. The Binance spot depth endpoint also enforces a bounded response body and requested per-side row count. | `quality.test.ts`, `binance-depth.test.ts` |
| 11 | DEX Screener preserves missing or malformed observations. FLIN keeps affected candidates visible in quarantine, and required liquidity and 24-hour activity evidence must exist before mint and route checks. | `dexscreener.test.ts`, `dual-runtime.test.ts` |
| 41, 42 | Portfolio equity uses available executable bid depth aggregated by instrument. Unknown depth prevents entry sizing. Account reads project values without writing. The leader checkpoints complete valuations after OMS protection and drain under the existing engine lease. Gross and correlated exposure retain their verified marks and account for the worst supported loss of equity from the new fill. | `portfolio-capital-integrity.test.ts`, `risk.test.ts`, `api.test.ts`, `ops-lease-hardening.test.ts`, `oms.test.ts` |
| 43, 45, 50 | One risk policy schema validates cross-field relationships for stored policies and owner edits. A price decline toward or through an open stop no longer reduces the reported capital at risk. An unresolved protection incident or a crossed stop blocks additional exposure across the account. | `risk-policy-trust.test.ts`, `risk.test.ts`, `portfolio-capital-integrity.test.ts`, `incidents.test.ts` |
| 53, 54 | The OMS records a protection incident for unreadable exit metadata and continues monitoring other positions. It checks the exact engine fence again immediately before committing the exit. | `incidents.test.ts`, `oms.test.ts` |

The response limits in item 6 cover the execution depth endpoint. Item 45 still needs stressed liquidation fees and gap exposure. Deposit-neutral loss-breaker episodes (44), quote/book coherence (10, 52), approval bounds (51), partial protective exits (56), and per-fill reconciliation (58, 59) remain open. The V3 document's hosting recommendation is superseded by ADR-INFRA-001. Shared financial transactions, deployed durable protection, verified recovery and prospective PAPER qualification remain necessary for the Vercel cutover. See the [deployment guide](../DEPLOYMENT_GUIDE.md).

## Capital protection foundation increment (2026-11-30, PR #140)

Audited against head `46bfc1f`. Extend the incumbent PAPER financial authority; no
second risk engine, portfolio ledger, OMS, worker, or strategy runtime is introduced.

| Roadmap responsibility | Implemented in this increment | Evidence |
|---|---|---|
| CP01 — canonical ownership | Existing risk gate, engine-fenced checkpoints and OMS remain the only execution owners | Architecture and independent read-only reviews |
| CP03 — capital budget / drawdown | Persist positive daily, weekly and HWM equity references separately from deposit-neutral PnL. Top-ups cannot dilute a recorded loss; legacy checkpoints without references conservatively use the smallest positive historical funded baseline. | `risk.test.ts`, `portfolio-capital-integrity.test.ts` |
| CP03 — thinking in lives | Clamp per-trade size by remaining daily, weekly and drawdown headroom, less the mark-to-buffered-stop downside and anticipated exit fee of existing positions. Period profits do not extend the original allocation. Expose evaluated headroom, open stress and whole risk units remaining. | `risk.test.ts`, `oms.test.ts` (write-boundary reevaluation) |
| CP04 — execution isolation | Direct exits accept only canonical PAPER LONG positions; stop mutations are scoped to the exact OMS order identity. | `oms.test.ts` |
| CP05 — protection | The same structural stop check is used by recovery, entry risk and reconciliation. Missing, duplicate or corrupt stops deny new exposure without disabling a genuine risk-reducing exit. Monitoring does not clear incidents solely on fresh quotes; age and cumulative executable depth also matter. Batch exits cannot consume the same simulated bid quantity twice within a pass. | `oms.test.ts`, `scan-capacity-reevaluation.test.ts` |

The budget is a **conservative model**, not a guaranteed loss bound: stops can gap,
liquidity can disappear, and fees/slippage can exceed assumptions. Legacy reference
reconstruction is intentionally restrictive rather than a claim of an exact historical
high-water denominator. Recovery from an exhausted budget requires fresh decisions;
the existing settlement-capacity retry path is not broadened. No changes to strategy
qualification, live authorization, wallet permissions, deployment configuration, or
PAPER ledger schema.

**Still open / HOLD:** exact session-era loss attribution (including carry-in positions
and fee/principal reconciliation); owner-approved immutable order ceilings; quote/book
coherence; fee-aware breakeven parity with Lab; durable shared PostgreSQL financial
writer/reservations; certified FAST and DEEP data/execution adapters, prospective
PAPER soak and independent security/risk certification. A unit/integration pass is
not a hosted validation or LIVE release readiness. Keep LIVE unavailable.

## 2026-11-30 — CP production-blocker increment (PR #140)

Baseline: `7686bb8`. The attached sprint, CP02–CP16 and deployment briefs are
requirements and illustrative code, not drop-in migrations. The incumbent
schema is v18, the canonical writer is the existing SQLite transaction layer,
and the isolated PostgreSQL rehearsal is **not** a second production ledger.
Keep ADR-INFRA-001 (one Vercel application target) and all LIVE locks. The
suggested legacy-host split and the proposed second SQLite/PG dispatcher,
account lock tables, independent risk engine and duplicated CI are rejected
as incompatible with the approved architecture.

| Requirement / work item | Delivered in this increment | Evidence / residual gap |
|---|---|---|
| CP02 exact debit / ledger integrity | OMS compares independently rounded BUY + FEE units to the exact cash units under its current write lock, reuses that debit for bundle caps and receipts; shared fill reconciliation verifies principal, fees, price, direction and position linkage for open as well as closed orders. The durable PAPER preflight, entry boundary and final drain include the shared fill verdict. | `oms-notional-backstop.test.ts`, `oms.test.ts`, `trading-mandate.test.ts`, `brainos-paper-flow.test.ts`; exact fill-by-fill session-era loss/carry-in attribution and full position-quantity conservation remain open. |
| CP03 / thinking in lives | Preserve existing deposit-neutral daily/weekly/HWM risk limits, stressed open risk and per-trade risk clamp. | No new risk authority; genuine loss-budget debit and durable session-specific lives still need the canonical transaction port. |
| CP04 / allocation idempotency | Existing authenticated allocation endpoint returns its canonical committed or replayed ledger receipt alongside the unchanged account projection. Tab-scoped session storage preserves only the simulated amount, direction and UUID before send; same intent on retry/reload, no conflicting action until receipt or explicit domain denial. | `paperAllocation.test.ts`, `api.test.ts`, browser lost-ACK regression in `e2e/app.spec.ts`. Closing the browser tab may lose its pending client intent; this is not a general-purpose distributed client outbox. Durable order approval/reservation and shared PostgreSQL OMS writes remain open. |
| CP05 / REFLEX | Existing readiness rejects malformed or future-dated lane timestamps and invalid startup grace; no change to exit authority. | `ops-readiness.test.ts`; hosted worker transport, measured cadence, fee-adjusted breakeven parity across Lab and OMS remain open. |
| CP06 / market perception | Preserve current feature, trade-bar, volume and FLIN evidence producers. | Streaming, continuity and complete market evidence remain open; no pretend 97-slot producer or feed data. |
| CP07 / worker evidence | Existing signed QCI packet validator rejects future/expired analysis timestamps before replay registration. Consensus and persisted expiry cannot outlive the earliest accepted packet. | `qci.test.ts`; source freshness remains separately governed by market quality. Bounded thread pool and specialized latency certification remain open. |
| CP08 / CP09 / CP10 | Preserve FAST/DEEP research, shared bundle and strategy qualification, and shadow Choice Management. | No certified FAST/DEEP execution, qualified real-data strategy passport, integrated CPCV or autonomous promotion. |
| CP11 / CP12 / CP13 | Preserve capital policy, DITAS immutable evidence, evaluation and reflection in existing owners. | Adaptive allocation and independently validated learning/promotion remain open; no authority for model or advisory workers. |
| CP14 / CP15 / CP16 | Preserve deterministic replay, durable lane contracts and independent release checks. | Real market tapes, production-equivalent hosting, genuinely elapsed PAPER soak, cryptographic release review and independent certification remain open. LIVE stays locked. |
| Build guard | `scripts/vercel-ignore-build.sh` uses a positive docs-only preview allowlist, exact head/previous ancestry and NUL-safe diff; every production, unknown, shallow or ambiguous case builds. Tested in the existing infrastructure CI step. | Dormant utility, not configured on the hosting project. No plan, domain, billing or production changes. |

The canonical client API uses `requestId`, not the alternate field names in the
illustrative PDFs. Do not rotate an ambiguous request key or interpret a
generic success response as settlement. The API verifies the matching
ledger row and audit chain on a keyed replay.

The existing three-seed P0 evidence runner now requires the new cash,
allocation, reconciliation, REFLEX timestamp and QCI freshness regressions
alongside the existing shutdown, lease and WAL tests.

**HOLD:** This is a real implementation increment, not a completion of
CP02–CP16. In particular, shared transactional PostgreSQL OMS and reservation
lifecycle, exact session losses, hosted independent REFLEX completion/heartbeat,
provider and strategy qualification, migration verification, Privy/Cloudflare
readiness and 7–14 days of unattended prospective PAPER are still prerequisites.
The requested 72-hour soak is an intermediate certification gate, not a
replacement for the stricter existing requirement. No direct LIVE exposure,
wallet signing authority, production release, plan upgrade or retired-host
changes.

## 2026-11-30 — quantitative intelligence / financial integrity increment (PR #140)

Baseline: `6891ced`, including its BrainOS 7.1 cognitive foundation. The
20 QIF, quantitative module, fault-injection and BrainOS briefs are treated
as requirements, not replacement sources. No parallel OMS, risk gate,
feature fabric, QCI coordinator, accounting write path or deployment target.

| Brief / phase | Implemented in the incumbent owner | Verification and boundary |
|---|---|---|
| CP02 / CP04 P0 | The existing OMS now compares exact separately booked BUY + FEE cash units to the owner ceiling, rounded down. The session projection reconstructs cumulative cost basis from canonical principal and fee postings, including carry-in exits and session-era fees, with exact integer cash conservation across partial and final exits. The same projection informs the UI, which reports unverified rather than zero on failure. | `trading-mandate.test.ts`; immutable quantity atoms at original booking are not yet available, so allocation uses the existing round-trip quantity and reconciliation tolerance. The shared PG financial transaction port and durable reservation lifecycle are still absent. |
| CP02 / financial reconciliation | Shared SQLite and PG read-side reconciliation now checks position quantity, entry price/cost, fee and realized PnL conservation against the filled-order evidence. Stop quantity alone cannot conceal position tampering. | `oms.test.ts`, `brainos-paper-flow.test.ts`; not external settlement reconciliation or independent production PG writer certification. |
| QIF Phase 01 / Binance market truth, CVD | Existing fenced DEEP research pass performs a bounded 5.5-second public USD-M snapshot + diff-depth/aggregate-trade sample for the same rotating approved symbol. It applies Binance's routed public/market sockets, strict snapshot bridge and previous-update continuity, bounded exact 1e9 trade-bar ingestion, expiry and lease cancellation. Uses the incumbent TradeBarBuilder; observations are distinct from the candle hypothesis and cannot become an executable book or supply order authority. | `binance-futures-market-truth.test.ts`, `dual-runtime.test.ts`, `trade-bars.test.ts`. Fake transport faults and finalized deltas are tested. Not a continuously synchronized L2 feed, session CVD, real provider connectivity certification or full hot feature fabric. |
| QIF Phase 02 / indicator and feature fabric | Preserve the existing indicator, FLIN, feature, trade-bar and volume owners rather than import a second typed-array fabric. | Per-strategy versioned feature masks, complete warm-up/source mapping, remaining indicator coverage and measured latency remain open. |
| QIF Phase 03 / domain-capped QCI | Existing coordinator v1.4 / method v3 preserves within-domain opposing evidence under the same group and domain caps. No increase in positive support or change to veto/expiry authority. | `qci.test.ts`, `qci-support-discount.test.ts`. No independent consensus or synthetic confidence. |
| QIF Phase 04 / calibrated expected edge | Existing qualification path binds its cached verdict to content of the same ordered evidence rows it evaluates, checks current-model identity/shape and denies invalid or nonfinite statistics. Retains DITAS, cost stress and conservative lower-bound gates. | `qualification.test.ts`; hash cost has not been profiled under a production-sized Lab database; no certified prospective edge, CPCV or real-data strategy promotion. |
| CP03 / CP05 futures liquidation, reservations, REFLEX and faults | Keep incumbent risk/loss limits, independent protective exit lane, durable mandate and cognitive foundation. Extending these to actual leveraged futures or ambiguous venue submissions requires an authoritative futures lifecycle and shared durable financial writer; no alternate route is introduced. | Unimplemented: venue-client-ID submission/quarantine, margin/maintenance/liquidation, funded futures simulator, production PG writer, independently hosted REFLEX, measured latency and hosted fault/soak certification. |

The existing three-seed P0 runner now requires the new conservation,
capital-boundary, evidence-integrity, stream-continuity and lease-loss tests.
The public sample uses the exchange's official current
[WebSocket routing](https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams)
and [local order book protocol](https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/How-to-manage-a-local-order-book-correctly).
No signed/private stream, order placement or deployment changes.

**HOLD:** The PAPER spot path is operational under its existing mandate and
protective authority. This increment does not certify autonomous funded
FAST/DEEP execution or a hosted always-on bot. Continuous provider truth,
strategy-specific masks and real-data qualification, durable shared PostgreSQL
OMS/reservations, independent REFLEX runtime, actual Privy/Cloudflare/Vercel
validation and prospective PAPER soak remain prerequisites. LIVE remains locked.


## Phase 05 readiness / QIF reliability follow-up

Baseline: `33155a4`. Reconcile the three readiness-handler, Vitest fault-injection
and QIF CI briefs into the existing scheduler, PAPER OMS and CI rather than adding
parallel implementations.

| Brief | Canonical implementation | Verification / limit |
|---|---|---|
| Phase 05 readiness | Shared `ops/protectionHealth.ts` evaluator binds fresh protection to the active lease and completed lane attempt. Both existing readiness routes use it, including standby and shutdown. Known integrity incidents and missing active stops fail closed. | `ops-readiness.test.ts`, `runtime-shutdown.test.ts`, `oms.test.ts`; not availability of separately deployed workers. |
| Fault injection | Monitor never publishes success before durable completion. Checkpoint failures still permit existing protective exits; online scheduler admission, approvals, preflight and the fenced PAPER entry transaction require current proof. | `ops-lease-hardening.test.ts`, `durable-session.test.ts`, `brainos-paper-flow.test.ts`: lease replacement, stale/invalid monitor data, failed completion and recovery; no simulated external acknowledgement treated as settlement. |
| QIF CI | Existing single workflow derives its shuffled P0 test file list from the canonical assertion inventory, retains JSON/JUnit and enforces a measured warmed single-candle FeatureEngine p99 budget. | Actual feature, trade-bar, QCI, forecast, risk and concurrent SQLite OMS tests; no claim of multi-stream/production hot-path latency or a separately certified futures OMS. |

**HOLD:** Existing autonomous PAPER protection and accounting remain authoritative.
The proposed independent REFLEX worker, venue ambiguity/quarantine lifecycle, futures
margin/liquidation system, and shared transactional PostgreSQL financial writer
are not present and are not fabricated by this increment. Hosted Vercel/Privy/
Cloudflare verification, prospective PAPER soak, strategy qualification and LIVE
release requirements remain open. LIVE stays locked.

## Phase 06 / Phase 07 prospective evidence and PostgreSQL rehearsal

Baseline: `b92bc92`. Reconcile the 20 certification, CLI, migration, test,
CI, release and runbook briefs into the existing implementations.

| Brief group | Canonical implementation | Boundary |
|---|---|---|
| Phase 06 unattended PAPER soak and verifier/CLI tests | `ops/paperSoak.ts` samples after the existing fenced integrity pass. `qa/paperSoakEvidence.ts` and `qa/verify-paper-soak.ts` validate audit chain, mandate, revision, timestamps and sample continuity on an isolated staged restore. | Fourteen days of prospective observations, not retrospective seed data, continuous uptime, or external certification. Existing G10 still requires at least 30 days and 50 trades. |
| PostgreSQL migration, seed, concurrency, Vitest and compose/runner briefs | Existing migrations, verified staged import, rehearsal schema and isolation guard retained. Shared `exec/recoveryContract.ts` predicates align SQLite readiness and PG reconciliation. Real PG16 tests exercise concurrent connections, unknown orders, audit integrity and lost COMMIT acknowledgement. | No second loss/reservation ledger, no generic DATABASE_URL, no fabricated seed, no production writer, no additional Docker/deployment requirement. |
| Operator CLI, integration wiring, Phase 07 release gate and promotion script | Existing owner session authority, P0 evidence verifier, hard mode lock and non-mutating promotion preflight preserved; optional staged soak verification added. | No synthetic certificate, environment flag, operator shell or unsigned digest grants LIVE or resets an emergency latch. No new venue adapter or alternate OMS. |
| QIF CI jobs, root scripts and unit/integration briefs | Extend existing CI, exact P0 assertion inventory and PG16 service job; `npm run test:pg16` and `npm run test:qif-all` use the same PG rehearsal runner with strict no-skip evidence. | PG test evidence must come from real version 16, not PGlite or an omitted service. Reports are offline evidence, not authorization. |

**HOLD:** Do not merge into the production release solely on these changes.
The canonical autonomous PAPER path is preserved, with new prospective monitoring
and stronger reconciliation. The actual observation window, external venue and
signer, authoritative shared financial writer, strategy qualification, production
fault/latency evidence, deployment validation and all LIVE release gates remain open.

### Phase 06 follow-up — certification regression suite

Baseline `969185f`; the supplied `certifyPaper14d.test.ts` draft targets a
different PostgreSQL futures ledger and certification API. Do not create that
schema or a synthetic `CERTIFIED_PASS` authority. The equivalent coverage belongs
in the existing tests under `server/test/`.

| Draft requirement | Implemented canonical regression | Limit |
|---|---|---|
| Ledger drift, duplicates, orphaned/ambiguous execution and LIVE lock | `paper-soak.test.ts` verifies actual encrypted staged SQLite snapshots, reusing the runtime ledger/fill queries and canonical recovery predicates. Existing unique order IDs, concurrent OMS/PG16 tests and mode-lock tests remain mandatory. | No hypothetical futures margin/reservation ledger or external exchange acknowledgement. |
| 100% replay parity and mismatches | `decision-mode-parity.test.ts` reruns the real decision engine on fixed ENTER/WAIT/REJECT fixtures, compares the full report excluding the generated ID and asserts no financial writes. `historical-replay.test.ts` compares the entire deterministic tape report and direct trade-bar builder digest. | Not replay of every decision or fill in a real 14-day run. |
| Warm decision p95 ≤100 ms | `latency.test.ts` exercises the real QHEF rolling-window decision-stage budget at missing, boundary and over-budget observations, using synthetic timings. | Not a measured full-run or external network latency certificate. |
| FI-01 through FI-07 | Existing P0 tests cover analogous **offline** read-only stream loss, invalid depth, incomplete flow, concurrent PAPER capital admission, unknown execution evidence, missing stop, and protection during blocked scans. The P0 verifier is regression-tested with each exact required assertion individually omitted. | The proposed real hosted futures connection, margin, ambiguous venue and independent REFLEX drills have not been executed. |
| Reproducible SHA-256 manifest | `qa/paperSoakSnapshot.ts` now emits aggregate final-snapshot integrity, mandate and raw PAPER-control verdicts, failure reasons and a reproducible canonical SHA-256 digest; exact CLI bytes and no mutation tested. | A content digest is not an authenticated certificate or an execution grant. |

The added assertions are mandatory in the existing three-seed P0 inventory.
`observationWindowComplete` describes historical samples, while `evidenceAccepted`
also requires the staged final ledger/order/position/stop reconciliation, matching
opening mandate and unpaused PAPER control. No changes to modes, admission,
execution, risk policy, scheduler, deployment, or database schema. HOLD on LIVE
and production cutover remains in force.

## 6. V4 foundation reconciliation — 2026-12-01 (PR #140)

The ten V4 follow-up briefs are reconciled against the incumbent system, not imported as parallel prototypes.
Code in this increment is intended for the canonical PAPER runtime. An implementation or local test result is not a
production qualification, a profitability claim, or permission to enable LIVE.

| Proposed responsibility | Integrated implementation / remaining dependency |
|---|---|
| Brain: Phase 0 QCI commitment and verdict handoff | `qci/committedEvidence.ts` persists the verdict and original packet payload in the existing consensus table. The decision engine accepts only matching, committed, unexpired strong consensus. A missing/failed/late commit produces no actionable verdict; the 250 ms budget bounds lock waiting and rejects over-budget results, not synchronous disk I/O cancellation. |
| Brain-to-heart: evidence-bound execution | `decision/commitment.ts` and `exec/decisionEvidence.ts` bind the existing decision record and its QCI digest, with revalidation in the incumbent OMS transaction for both automatic and approved entries. Old or altered evidence does not authorize a new entry. Exits remain independent. Hashes detect corruption, not a privileged attacker who can rewrite both records and hashes. |
| Backbone: hot feature fabric and benchmark | Retain `market/tradeBars.ts` and `features/indicators.ts` as the normalized trade-bar and indicator owners. Reject malformed bars without watermark advance; corrected replay resumes the existing engine. Numeric venue sequence orders same-millisecond trades correctly. The parity regression uses 1,200 finalized synthetic trade bars, not claimed live feed data. Existing feature-ingest latency benchmark is the canonical performance check. |
| Backbone: futures/short-interval feed | Existing sampled USD-M market truth remains research-only. No continuous finalized-stream/backfill coverage or 64-bar warm-up certificate from a 5.5-second sample; wire continuity, recovery and freshness into the existing market fabric before strategic authority. Never turn book update IDs into trade IDs. |
| Heart: Phase 1 OMS, risk and ledger | Existing `risk/gate.ts`, `exec/oms.ts`, `portfolio/ledger.ts` remain the only authorities. No duplicate RiskGateVerdictV4 or financial schema. Full PostgreSQL transactional writer migration, concurrent mutation/fencing, disaster recovery and durable venue reconciliation remain future gates; read projections alone are not a writer. Pool and replica capacity require real load evidence. |
| Reflexes: heartbeat, recovery, safety | Extend the existing runtime integrity latch with exact lease identity (holder, acquired-at, epoch); online session authorization, entry, readiness and soak now require the incumbent leader's integrity proof. A replacement leader cannot reuse a predecessor's check. Keep the protection lane independent of entry authorization. |
| External venue reconciliation and paper simulator | Keep canonical depth-walk PAPER OMS and the existing recovery/incident paths. Verified private venue snapshots, order identity and fill reconciliation, pessimistic queue/replay simulation and fault injection remain prerequisites; fabricated adapter receipts are not evidence. |
| Operational promotion | No policy bypass, branch protection edit, automatic LIVE arming, or claimed deployment. Require exact-commit CI, authentic prospective PAPER samples, recovery/venue evidence, and all existing release gates. |

### Data flow and ownership

```mermaid
flowchart TD
  P[Market providers] --> F[Market fabric & validated final bars]
  F --> I[Canonical FeatureEngine]
  I --> W[Scanner / strategy workers]
  W --> Q[QCI evidence aggregation]
  Q --> C[(Committed consensus + packets)]
  C --> D[Canonical decision engine]
  D --> E[(Committed decision report)]
  E --> O[Canonical OMS transaction]
  L[Current leader lease + integrity / protection] --> O
  R[Risk policy and current portfolio state] --> O
  O -->|Authorized PAPER entry| H[Existing paper execution and ledger]
  H --> T[Independent protection / exits]
  H --> M[DITAS / audit / journal]
  T --> M
  M --> W
  Q -->|Unverified or expired| N[Wait / no new exposure]
  O -->|Denied / stale / mismatch| N
```

**Order for the remaining implementation:** (1) exact-commit verification and prospective PAPER operation; (2)
complete canonical PostgreSQL write-path migration with atomic capital invariants, restart and lease tests;
(3) continuous normalized market truth and replay/latency evidence; (4) authentic external venue read/reconciliation
and pessimistic simulator validation; (5) research/shadow comparison of learning and FAST/DEEP routes without
self-promoting or bypassing risk; (6) independently review the existing release gates before any LIVE decision.

## 7. Phase 2–5 runtime qualification reconciliation — 2026-12-01 (PR #140)

Baseline `804173d`. The nine engineering PDFs and three interactive diagrams supplied with this increment
describe a proposed PostgreSQL-backed, continuously hosted system, not an existing production runtime.
Use existing authorities and append-only compatibility; no additional order router, money ledger,
instrument registry, release gate, signer, or hosting platform.

| Source brief | Canonical integration and explicit boundary |
|---|---|
| Phase 2 engineering specification + Market Stream & QCI visualizer | `market/fabric.ts` quarantines an inconsistent normalized Spot depth snapshot at the exchange sequence, including an older request arriving late. Neither side can execute until a strictly newer valid snapshot; identical normalized snapshots may refresh. The existing REST snapshot path is not a continuous WebSocket gap-recovery or multi-venue certificate. Full exchange instrument lifecycle, quantities, and raw Token-2022 attestation still require their own qualified integration. |
| Phase 2 QCI handoff | `qci/committedEvidence.ts` persists the hash of a cryptographically random receipt inside the immutable consensus digest before commit. Only a timely commit returns the receipt to the decision engine. Both canonical decision and OMS approval/entry require the actual matching receipt plus the existing digest, scope, freshness, lease and risk checks. A slow-but-durable row remains forensic-only, even after restart; existing pending approvals without receipts cannot authorize entry. No new exit gate. |
| Phase 3 specification + Attribution & Qualification visualizer | `ditas/tradeOutcomes.ts` checks each canonical single-fill OMS order's principal and fee against exact 8-decimal ledger units, checks REAL-to-unit agreement, rejects unexpected or offsetting rows and records exact net units. The position's existing REAL PnL is checked using the named absolute money tolerance. Summaries exclude corrupted records. `workers/reliability.ts` requires the original entry-time committed decision proof and unique known worker votes for reliability evidence, including existing optional SUPPORT discounts. Historic v1 outcomes are immutable; exact-unit certification applies prospectively (presence of ledgerNetUnits), not retrospectively to older VERIFIED rows. No newly invented calibrated probability, slippage decomposition, self-promotion, genome or training authority. |
| Advisory-locked migration runner + migration/credential Vitest suite | Add a transaction-scoped nonblocking advisory lock to the existing isolated `ops/postgresMigration.ts` rehearsal importer, before DDL. Receipt contains ordered SHA-256 hashes of the current revision's replay SQL, not proof of the bytes historically applied to SQLite. Embedded dry-run and real PG16 independent-session contention are separate regression requirements. No new destructive database reset, generic target URL, live credential, production migration or runtime activation. |
| PostgreSQL firewall repository and shutdown implementation | Existing lease fencing, runtime-integrity latch, recovery and protection scheduling remain authoritative. Transaction and shutdown certainty regressions are retained. No unqualified PostgreSQL financial writer or external signer state repository. |
| Signing firewall and readiness implementation | Existing `ops/readiness.ts`, runtime integrity, and canonical mode lock stay authoritative. No external signing implementation, private venue credential audit, or LIVE activation. Future isolated signer review would require actual reconciled venue/execution evidence and independent authorization. |
| Main entrypoint and hosting manifest | Retain existing Node server entrypoint and Vercel-only hosting policy. No alternate Railway service or parallel heartbeat/supervisor. Continuous production-grade runtime is still blocked by durable shared-write and scheduler/protection evidence. |
| Phase 4–5 engineering specification + release gate CLI + Release Gate Evaluator visualizer | Retain the existing G01–G14 release gate, three-seed P0 and prospective PAPER soak tooling. Add exact named regressions for the new safety checks to P0 and a required PG16 lock contention assertion to the real-database inventory. The mock G01–G12 evaluator and its synthetic telemetry are not a soak certificate. No automatic LIVE unlock/canary, fabricated manifest, deploy or change to owner control. |

### Canonical acceptance order

1. All exact-revision verification and real PG16 assertions pass; existing unresolved reviews and
   production/browser preview evidence must be resolved before merging.
2. Complete the PostgreSQL financial write path and atomic capital/fencing/restart recovery
   qualification; use the existing OMS, not another financial authority.
3. Qualify continuous market continuity, registry eligibility, provider health, replay and a durable
   autonomous PAPER scheduler with an independent protection path.
4. Collect actual prospective 14-day PAPER observations, reconciled final state, latency and fault drills.
5. Validate strategy versions on out-of-sample/replay evidence and real PAPER sample requirements;
   FAST/DEEP remain separate research qualification boundaries until their own risk and execution
   contracts are verified. Manual owner control and all release gates remain in force.

**Release status:** HOLD. Code and synthetic assertions are not hosted uptime, a production PostgreSQL
writer, a private-venue reconciliation certificate, strategy profitability, nor authorization to trade LIVE.

## 8. Soak evidence, boundary audit and independent monitoring — 2026-12-02 (PR #140)

The six follow-up specifications are reconciled against the actual PAPER runtime,
not a hypothetical parallel trading-core project. No production database, app
host, financial writer, or release authority is added.

| Brief | Implemented integration / qualification boundary |
|---|---|
| Soak manifest + integration test | Extend the existing read-only staged encrypted snapshot verifier: reject session closures/replacements within the sampled window even if PAPER control is restored; tie entry fill events to the opening session and fence, cross-check all fills/orders, count one lifecycle per closed position, reject duplicate or malformed evidence, and re-run the canonical exact-unit DITAS settlement. Include the resulting cohort in the existing deterministic manifest digest. The 50 verified closed lifecycle threshold is an advisory sample count, not evidence of organic trades or profitability and not a change to the existing 14-day observation acceptance contract. |
| PostgreSQL 16 production manifest | No production PostgreSQL writer or snapshot exists yet. Continue the isolated PG16 migration rehearsal; do not fabricate 30 days of uptime, an independent restore certificate, latency stats, or a passed production gate. A 30-day continuous qualification needs an approved session/mandate policy and continuity proof spanning expiry, restart and fencing. |
| AST boundary audit + CI | Extend existing AST and SEC-013 scanners against actual cognitive, retrieval and DITAS modules; reject static SQL mutation variants and unreviewed transitive global environment/loader references. The canonical CI's existing npm `qa` lifecycle runs the authority preflight before the complete suite; the exact regression names enter the three-seed P0 inventory. No duplicate workflow or new signer. |
| Dead-man Worker + tests | Add an optional, machine-only signed GET health contract and platform-independent HTTPS probe using the existing readiness, current lease, completed protection attempt, runtime integrity and PAPER control. Challenge-bound HMAC, strict schema, freshness, status-code consistency and bounded response parsing; failure is UNKNOWN or UNHEALTHY, never inferred success. No owner session, orders, notifications, credentials other than the dedicated monitoring secret, or writes. |

```mermaid
flowchart TD
  A[Current runtime lease and PAPER control] --> R[Canonical readiness plus protection and integrity]
  R --> H[Nonce-bound signed health response]
  X[Independent operator-run HTTPS probe] --> H
  H --> X
  X --> S[HEALTHY / UNHEALTHY / UNKNOWN and sampled SLA status]
  F[Staged encrypted backup] --> V[Existing read-only soak verifier]
  V --> C[Session-scoped fills and exact DITAS settlement]
  C --> M[Digest-bound sample manifest; never LIVE authorization]
```

For an approved existing host only, an operator may supply a unique independently
generated lowercase 64-hex `MIA_WATCHDOG_KEY` through each environment's secret
store (never commit it; never share the worker evidence key). The route is
disabled by default. The independent machine can run
`node --import tsx server/src/qa/verify-watchdog.ts https://<approved-host>/api/ops/watchdog-health`.
It exits nonzero on UNKNOWN, UNHEALTHY, or sampled 15-second protection / 120-second
integrity budget breaches. These sampled SLA checks do not alter the canonical
runtime safety budget. A one-minute external poll cannot prove a 15-second
continuous SLA. No Cloudflare deployment, cron, KV incident state, Telegram or
email fanout is configured or claimed. Independently hosted repeated polling,
durable incident deduplication and delivery/recovery tests are still required;
eventually consistent KV alone is not authoritative exactly-once incident state.

**Release status: HOLD.** No continuous production runtime, 30-day qualifying run,
external fault/restore or alert evidence, or LIVE permission is inferred from synthetic
tests. Keep the existing release gate, canonical economic authority and operator limits.

Verification follow-up: preserve strict P0 duplicate-name rejection by uniquely
naming every parameterized security fixture. Address the dependency audit's
transitive `ws` advisory with a scoped `viem > ws` patch override rather than
upgrading or downgrading the wallet/authentication stack wholesale; the lock
retains unrelated packages unchanged. Clean reinstall, dependency audit and all
offline verification are required on the final revision.


## V8 Phase 6–10 integration increment — public market truth

The new V8 briefs describe an Express entrypoint, numbered alternate PostgreSQL migrations, a replacement OMS/venue registry, a bounded cron runner, testnet order submission, QCI/passports and a Durable Object monitor. These are not drop-in compatible with the current Fastify and canonical SQLite PAPER runtime. Do not import a parallel financial authority, create a second QCI engine or remove the existing serverless startup lock. PostgreSQL rehearsal remains isolated. TESTNET and LIVE execution remain unavailable; a contract or a fixture is not venue qualification.

Phase 8: the existing leader-owned USD-M public research sampler now bounds depth freshness by the transaction timestamp, preserves publication-time monotonicity independently, rejects overlapping raw trade ranges despite sequential aggregate IDs, and keeps its output research-only. Gaps in raw trade IDs are not asserted to prove or disprove continuous venue coverage. The existing REST provider now uses bounded JSON responses, rejects redirects, binds candle requests to the requested cutoff, and denies current funding/open-interest evidence on an invalid or delayed exchange-clock sample. Exact stream regressions are mandatory in the existing P0 inventory. The REST parser regression runs in the existing server suite.

Remaining: F06 transactional canonical PostgreSQL write-path conversion and environment-scoped accounting, R07 durable hosted runtime and independently measured REFLEX cadence, I08 qualified end-to-end strategy/market integration, S09 external durable incident delivery/recovery, Q10 real TESTNET and prospective PAPER qualification. No alternate deployment, exchange credentials, signing, real orders or LIVE activation. This increment does not claim all 30 packages are complete.

Phase 9 source increment: the existing nonce-bound watchdog probe now has a portable atomic incident state store, schedule-slot deduplication, and recovery requiring two distinct advancing protection and integrity checkpoints after the last failure. The new external Cloudflare Durable Object adapter uses a single transaction for incident state, after the read-only probe (never performs network I/O inside a retried transaction). It retains only the current incident and last resolved summary. The existing signed endpoint remains unchanged. The adapter has no public Worker fetch handler, financial authority, credentials beyond the dedicated monitoring key, deployed cron, alert delivery or deployment configuration. Five deterministic regression cases are included in the existing P0 inventory, including the internal scheduled binding. Actual Cloudflare deployment, configuration, delivered-alert outbox/retry, separate monitor-of-monitor, and hosted evidence remain pending. No external action is authorized by the state.

## Phase 6 / F6.01 - financial writer inventory (owner map)

Source of truth: `server/test/financial-writer-inventory.test.ts`. It statically measures every `server/src` module
that writes a financial table (the shared `FINANCIAL_TABLES` set in `server/test/ast-scan.ts`), directly through
static SQL or indirectly through the canonical ledger helpers `ledger` / `appendLedgerEntry`, and compares the
result with the inventory in both directions. A new, moved or removed writer fails CI until this map is updated.
PostgreSQL rehearsal writers may only be imported by other rehearsal modules. Limits: static SQL literals and
template heads only; dynamically constructed SQL still relies on code review and runtime controls.

| Incumbent SQLite writer | Financial tables | PostgreSQL rehearsal counterpart | Open work package |
|---|---|---|---|
| `exec/oms.ts` | orders, fills, positions, paper_bundle_receipts, paper_bundle_legs; ledger via `ledger` | none as a whole; entry, exit, approvals in `exec/postgresSettlement.ts`, bundles in `exec/postgresBundle.ts` | F6.02/F6.05 risk gate and admission on PostgreSQL state, shared account lock, durable reservation, single-writer switch |
| `exec/incidents.ts` | protection_incidents | `exec/postgresIncidents.ts` (shared `exec/incidentContract.ts`), committed with the exit in `exec/postgresProtectedExit.ts` | F6.06 alert delivery via durable outbox |
| `risk/policy.ts` | risk_policy_versions | none | F6.02/F6.04 policy versions, environment/account scope |
| `portfolio/ledger.ts` | ledger_entries | `portfolio/postgresAllocation.ts` (allocation only) | F6.02 OMS BUY/SELL/FEE entries and settings-held portfolio marks unported |
| `portfolio/allocation.ts` | ledger via `appendLedgerEntry` | `portfolio/postgresAllocation.ts` | F6.02/F6.03 table locks instead of the common account-row lock |
| `ops/durableSession.ts` | brainos_sessions, brainos_session_events, orders (drain cancel) | `ops/postgresDurableSession.ts` | F6.03/F6.04 drain outside the shared account lock order; no scope |
| `ops/laneCheckpoint.ts` | brainos_lane_checkpoints | `ops/postgresLaneCheckpoint.ts` (+ brainos_lane_dispatches) | F6.06 no hosted transport consumes the outbox |
| `ops/lease.ts` | runtime_leases, runtime_lease_epochs | `ops/postgresLease.ts` | F6.08 roles, TLS/pooling, cutover |
| `db/migrations.ts` | backfills of brainos_sessions, brainos_session_events, ledger_entries | imported by `ops/postgresMigration.ts` | append-only; not a runtime writer |

Findings:
- `exec/oms.ts` is the only writer of fills and positions, and with `risk/policy.ts` it has no PostgreSQL port
  (`exec/incidents.ts` was ported in the F6.02 slice below). These, not the already-rehearsed lease/session/checkpoint
  modules, are the F6.02 critical path.
- `portfolio/ledger.ts checkpointPortfolioMarks` persists account valuation marks through `settings` under the engine
  fence. `settings` is outside `FINANCIAL_TABLES`, so the F6.02 port must carry it explicitly.
- `ops/durableSession.ts` mutates `orders` (mandate-expiry drain). It is a financial writer and must take the same
  account lock order as the OMS once F6.03 lands.

Status: F6.01 inventory verified for this revision. No runtime behaviour, schema, writer or deployment changed.
F6.02-F6.08 remain open; PostgreSQL stays an isolated rehearsal and LIVE remains locked.

## Phase 6 / F6.02 slice 1 - protection-incident latch on PostgreSQL

| Feature | Canonical owner | Status | Evidence | Disposition |
|---|---|---|---|---|
| Incident transition rules (open, refresh/re-alert, recover, owner acknowledge) | `exec/incidentContract.ts` (pure, extracted from `exec/incidents.ts`) | verified | `incidents.test.ts`, `api.test.ts` unchanged and passing | extend: one rule set for both stores |
| SQLite incident writer | `exec/incidents.ts` | verified, behaviour-preserving | same tests; public exports unchanged | reuse; acknowledgement now reads, status-guards (`RECOVERED` only) and audits in one transaction so a concurrent re-open cannot be acknowledged (pre-existing race found in review) |
| PostgreSQL incident writer | `exec/postgresIncidents.ts` on `PostgresRehearsalSession` | rehearsal-only | `postgres-migration.test.ts` "ports the protection-incident latch": SQLite/PG parity of the full transition sequence, account entry block, closed-position sweep, stale/foreign fence denial, owner 403/404/400/409, audit-chain append and rollback on audit fault, lost COMMIT acknowledgement without duplicate incident | new port; imported by no API, bot or risk module (pinned by the F6.01 inventory) |

Design: detection, recovery and sweep require the current engine fence and use the database clock (lock order lease
epoch -> lease -> incident rows); acknowledgement locks the incident row then `audit_log`, consistent with the
allocation port (`ledger_entries` -> `audit_log`). The port returns `alert` instead of notifying, so no network I/O
happens inside a transaction.

Open before this port gains runtime authority: commit the latch inside the PostgreSQL OMS exit transaction (F6.02);
deliver alerts through the durable dispatch outbox, because a lost COMMIT acknowledgement makes the retry report
`alert=false` (F6.06). Independent trading-risk and security reviews found no blockers. LIVE remains locked.

## Phase 6 / F6.02 slice 2 - bundles, protected exit and the single-writer switch point

Owner decision (2026-12-11): prepare the PostgreSQL order engine and keep SQLite as the only runtime writer. Nothing
below is wired to the runtime, routes or workers; the F6.01 inventory still pins every PostgreSQL module as
rehearsal-only. LIVE remains locked.

| Feature | Canonical owner | Status | Evidence |
|---|---|---|---|
| Bundle rules (decision eligibility, candle supersession, commit expiry, receipt and leg-evidence integrity) | `exec/bundleContract.ts`, extracted from `exec/oms.ts` | verified, behaviour-preserving | `brainos-paper-flow.test.ts` bundle suite unchanged and passing |
| Atomic PAPER bundle settlement (PH04) | `exec/postgresBundle.ts`, legs through the shared entry unit `settlePostgresEntryUnit` | rehearsal-only | `bundle-settlement-paired.test.ts`: identical legs, receipt and exact cash against the SQLite OMS; earlier leg rolled back when a later leg is refused; invalid, expired, superseded and over-budget denials; stale fence; replay integrity. Mutation check: removing the per-leg allocation cap fails the suite |
| Protection latch inside the exit transaction | `exec/postgresProtectedExit.ts` (shared incident write units in `exec/postgresIncidents.ts`) | rehearsal-only | `protected-exit-paired.test.ts`: same incident and exit end state as SQLite; latch fault rolls back a written exit; lost lease rolls back the incident; lost COMMIT ack without a duplicate. Mutation check: dropping the recovery fails the suite |
| Single-writer switch point (PH07) | `ops/financialWriter.ts`, `config.financialWriter`, `MIA_FINANCIAL_WRITER`, `MIA_SQLITE_ROLE` | SQLite only; read-only rollback source of record (G3) | `financial-replay-paired.test.ts`: `postgres` is refused at startup; `sqlite-rollback-store.test.ts`: read-only store refuses writes, creation and migration, and blocks server and engine start |
| Paired replay (F2) | `financial-replay-paired.test.ts` | verified for one lifecycle | filled entry, recorded rejection, retries, partial exit, stale exit retry and a lost-ACK close end with identical orders, fills, positions, ledger, exact cash and reconciliation |

Design: a bundle holds the engine fence, session, ledger and audit locks for all legs; each leg is capped at its equal
share of the bundle's cost and risk budgets and needs full-size exit depth; any refusal rolls every leg back and leaves
no REJECTED order. The protected exit takes the incident row after the position and before the ledger and audit
(fence, position, incident, ledger, audit), compatible with the standalone latch and owner acknowledgement.

An independent trading-risk review (project subagent) found no blockers. Its three should-fix items are closed in
this slice: the bundle scope is judged from the stored decision, the caller's risk budget is bound to the first
decision, the current policy version and a bounded evaluation age, and a stale ticker at commit refuses the bundle as
in SQLite. A protected exit that throws rolls back whole, so the caller records the incident through the standalone
fenced latch, as `oms.ts executeExit` does.

Open before the switch: the risk gate and admission evaluated on PostgreSQL state (the ports still take the incumbent
gate's authorization), the shared account-row lock (F6.03), durable reservation, durable alert delivery (F6.06), a
real PG16 two-connection race for bundles and protected exits in the exact-revision suite, the runtime wiring, a
qualified hosted database with backup and reconciliation, and an explicit owner decision.

## Phase 6 / F6.04 PostgreSQL PAPER entry admission

Component Implementation Plan slice B extends the existing `PostgresEntrySettlement` rehearsal. The financial
transaction locks the engine epoch and lease, session, ledger and audit in the existing order. It reads owner control
before sampling database time. It then rechecks current cash and mandate capital, structurally valid stops, unresolved
orders, remaining position slots and aggregate open risk. Current position values use the same fresh executable
sell depth and risk formulas as the SQLite gate. An automatic capacity denial leaves the order, fill and ledger
unchanged. The final database-time check uses the original entry and valuation books. If their freshness or entry
authority expires while settlement is staged, the entry and protective stop roll back together.

Retrying a committed entry with the matching decision and actor returns the original order, position and exact cost
after verifying the existing fill, ledger debits and audit evidence. The historical proof is read after financial
locks are released. A retry starts with the current engine fence. The
dedicated PG16 suite proves contention for a position slot and for aggregate open risk, recovery after a lost COMMIT
acknowledgment, and transactional rollback when authority or book freshness expires. Paired SQLite and PostgreSQL
tests cover receipt behavior.

| Disposition | Integration |
|---|---|
| Reuse | `exec/postgresSettlement.ts`, the existing financial locks, the canonical PAPER order/fill records, the protection predicates, account valuation and risk calculations. |
| Extend | Read current PG account capacity within the entry transaction and recover a committed receipt from existing financial evidence. |
| Open | Full PostgreSQL risk, evidence and reconciliation parity, paired bundle replay, the F2 writer transition and R1/R2 hosted recovery. #157 carries the related architecture inventory and dispatch transport. |

SQLite is the runtime writer. The rehearsed transaction is confined to the isolated PAPER store and the LIVE lock is in force.

## Phase 10 / release evidence, Autopilot telemetry and exact quantity increment

Reconciled the ten new implementation briefs against the actual PR #140 head
(`63a1923`, including the F6.01 writer inventory and F6.02 rehearsal incident latch).
The target is a single functional execution authority and an honest release evidence path,
not an alternate V8 service. The existing Fastify runtime, SQLite PAPER OMS and
isolated PostgreSQL rehearsal remain the applicable boundaries.

| Brief group | Owner / actual implementation | Disposition and reason |
|---|---|---|
| Risk-governed order-request builder (1) | `risk/quantity.ts`, existing gate `risk/gate.ts` and `exec/oms.ts` | Extend exact decimal lot/min-notional normalization, reject non-round-trippable quantities and nonfinite notionals. Do not import a second builder querying absent PG account/passport tables outside the canonical financial transaction, defaulting missing authority or deriving a stop/capital reserve from mid price. External order sizing/verified reservation remains F6.02–F6.05. |
| CI and artifact generation (2 external QA briefs + CI workflow brief) | `qa/p0Evidence.ts`, `qa/pg16Evidence.ts`, existing `ci.yml`, strict evidence CLI | Bind actual PG16 assertion report bytes to the tested revision; combine P0 + PG16 reports from the same CI run and revision using exact verifier contracts. Reject missing/changed/skipped evidence; never map synthetic assertions or caller-provided booleans to operational fault drills or TESTNET parity. No second CI workflow, certification dispatch, production DB URL or signing keys. |
| Post-deploy and qualification (3) | `qa/postDeployEvidence.ts`, `qa/verify-post-deploy.ts`, existing signed watchdog; existing staged `qa/verify-paper-soak.ts` | Implement bounded GET-only exact route, health/schema/readiness, authentication separation and nonce-bound sampled watchdog diagnostic. No fabricated PG tick/nonce tables, owner bearer credential, arbitrary external evidence override, signed synthetic certificate, or LIVE unlock. Sampled evidence always leaves hosted qualification BLOCKED. |
| Telemetry and client (2 remaining CI-title briefs) | `ops/paperSoakTelemetry.ts`, `api/routes.ts`, `web/src/api.ts`, `web/src/pages/AutopilotSession.tsx` | Bounded authenticated read-only current PAPER observation, explicitly distinguish unverified continuity, closed cohort, watchdog uptime and accounting. Connect existing Autopilot refresh/polling with abort and non-overlap semantics. Actual full qualification stays in staged snapshot verifier, not a dashboard metric. |
| Mount Autopilot (1) | Existing authenticated Autopilot route and canonical API client | Already mounted; preserve Privy, HttpOnly cookie, CSRF, owner step-up and Run/Close. Reject tab-stored owner bearer token and parallel client/authentication authority. |

The P0 and PG16 artifact receipts are integrity/coverage checks, not signed
attestations. A verifier cannot infer actual prospective time, fault response,
deployment identity or a protected real venue from synthetic fixtures. See the
existing shutdown/release runbook for commands. No alternate schema, credentials,
new execution capability, hosted deployment, environment switch or paid service
was introduced. This increment improves the safety and verification spine of
the system. **HOLD:** the production PostgreSQL financial writer, independently
qualified hosted REFLEX and continuous scheduler, actual external venue and
watchdog alert delivery, prospective PAPER qualification, and independent LIVE
certification remain open.


## Workstream 0 stabilization / P0 follow-on dependency boundary

Eleven new briefs were reconciled against `36cab2a`, the PR #140 head after
the Phase 10 integration (`dc81e5c`). The two master prompts explicitly require
Workstream 0 only until #140 is merged and Workstreams 1–3 on a fresh branch from
that merged main. The six concurrent files (deploy guide, package script,
infrastructure and CSP tests, static gate and Vercel config) did not change
DEFEND, HEART, FOUNDATION, or the preceding exact-revision engineering evidence.
The gate's no-server-import, no-secret and no-storage boundary remains intact.

| Brief(s) | Ownership and disposition |
|---|---|
| Phase 10 integration review; Workstream 0 master prompt (2) | Stabilize existing PR #140, use canonical `web/vercel.json` and root-resolving POSIX preview-only ignore helper; build on uncertainty, preserve manual redeploy and production safeguards. Exercise exact configuration from root, web and server in offline tests. Do not revive a second Vercel runtime. |
| Signed IMMUNE watchdog route (1) | Canonical Fastify machine route only: exact raw method/path, single unambiguous proof and nonce headers, cookie-free external probe and response body disposal. Credential-free inert observation through existing post-deploy verifier; declared Git SHA is not signed deployment attestation. The public inert handler must remain independent from engine/secret/storage. The v1 response nonce is not a durable request-replay registry. Shared nonce store and versioned request expiry are deferred. |
| Real PG16 fault-injection suites (2) | Tighten exact existing Vitest suite count and required assertion manifest; no invented cases. Current real PG16 suite exercises isolated allocation, lease/checkpoint fencing, migration and reconciliation rehearsals, not the complete order-fault lifecycle. T1, T4–T7 need the canonical durable OMS/intent/fill writer. T2/T3 have rehearsal analogues only. |
| P0 brief, follow-on master prompt and exact SQL migration (3) | Defer until #140 merges. Extend `ops/postgresLease.ts`, `runtime_lease_epochs`/`runtime_leases`, `ops/postgresRehearsalSession.ts`, `portfolio/postgresAllocation.ts`, `portfolio/postgresReconciliation.ts`, canonical `exec/oms.ts` and `portfolio/ledger.ts`. Use common epoch→lease→account→order→ledger/audit lock order across writers, recheck DB time after lock, preserve existing 8-decimal cash and exact NUMERIC(38,18) boundaries. No speculative `UtcfCapitalRepository`, sibling capital/lease tables, or parallel P0 OMS. |
| Binance futures TESTNET and PAPER adapter (1) | No executed venue path in this slice. Extend canonical execution/recovery contract after foundation: immutable deterministic client ID, exact venue identity, unique fills and executed quantity agreement, fee currency and precision checks, atomic idempotency, bounded authenticated absence and quarantine. Ambiguous results preserve reservations. Distinct scoped account/venue namespaces; no live-order capability. |
| OpenRouter diff audit and adversarial PR review (2) | Reuse the existing offline `scripts/create-review-snapshot.mjs`, exact-commit evidence and independent reviewers. No duplicate script, raw source transmission, credentials, model-supplied merge authority, or artificial certification. Audit concurrent drift and the actual canonical ownership before new implementation. |

**Decision:** Workstream 0 has code and regression coverage; hosted signed diagnostics,
revision-bound full qualification and PR review still gate merging. Workstreams 1–3
remain unimplemented here by explicit dependency order, not treated as complete.
The later database branch must be based on the merged main and include genuine
PG16 tests against the actual transactional writer. PAPER defaults and LIVE locks
remain unchanged.

## Order Flow & Microstructure Skill — DEEP research increment

Reference: supplied Order Flow Tracker v2.6 archive (`order-flow-screener-main`,
source revision `3815636e550e8d22d8099972f191e67717ec0ca0`, Apache-2.0).
Reviewed the README and footprint, analytics and microstructure engine
concepts. This increment independently implements compatible projections;
no upstream UI, assets, SDKs, source code, credentials, build system, or
standalone terminal are imported.

| Capability | Canonical MIA integration |
|---|---|
| Public market events | Existing bounded `providers/binanceFuturesMarketTruth.ts` stream sample; no additional feed, exchange account, scheduler or venue adapter. |
| Footprint and delta | `market/orderFlow.ts` projects exact 1e9 fixed-point accepted trades against the same finalized, fully observed nonempty seconds exported by `market/tradeBars.ts`. Per-second buy/sell volume and aggregate print count must reconcile. The sampled delta and point of control (lower price breaks ties) are not session CVD or volume accumulated continuously. |
| Depth | Nearest matched tracked bid/ask levels (up to ten each) from the same bridged book: signed base-size imbalance, spread in milli-bps, and displayed-size-weighted microprice. Finite snapshot coverage is not complete or executable venue liquidity. |
| Bounded quality | At most 256 per-second price cells; overflow suppresses the entire footprint rather than truncating volume. Missing complete bars yields null flow. Any existing invalidation, lease loss, offline or expired sample still suppresses evidence. |
| BrainOS handoff | Existing leader-owned rotating DEEP research pass and owner-authenticated `/api/choice/dual/status`, with server response clock for conservative expiry. No vote, qualified strategy, order authorization, risk mutation, ledger or new trade execution path. |
| MIA UI | Existing Autopilot DEEP / Strategy architect / Perpetual futures research displays exact decimal values, observed scope, matched depth, buy/sell/delta and an expandable price-level table. Client expiry is bounded by source age, request-send monotonic time, server observation clock and wall time. No new route, feed or polling loop. |

The existing five-minute rotating research cadence and maximum three-second
source freshness remain unchanged. This is deliberately a finite sample, not
a continuous footprint terminal; useful continuous CVD, tape/market heatmaps,
liquidation feeds, multi-venue aggregation, and absorption/iceberg heuristics
require a qualified persistent data fabric with correct venue coverage,
sequence/replay and measured latency. Existing funding, OI, VWAP, chart and
volume-spike components remain their canonical owners. Do not duplicate them.
PAPER remains the default and LIVE is locked. Stacked PR #145 was integrated into
PR #140 at `69c3add`. Continuous coverage and prospective qualification remain open.

## P0 cognitive operations — 100-worker policy, frozen evidence, grouped QCI, protection

The 100-Agent Cognitive Operations architecture, Waves 1–4, integration draft,
three adversarial reviews, real PG Pool brief, acceptance matrix, master prompt,
and companion interactive flow were reviewed against PR #140 at `4bfce4d`.
Stacked PR #146 was integrated into PR #140 at `48af7e1`.
The briefs' code examples and claimed acceptance status are not verification evidence.

| Requirement / wave | Canonical owner and implementation | Acceptance / remaining gap |
|---|---|---|
| 1. Exactly 100 workers; 7 divisions, 11 domains | `workers/registry.ts`, `workers/taskPolicy.ts`, existing cognitive role map | Boot invariant and policy tests: 86 data-driven, 11 provider-blocked, 3 constant-rule; no duplicate registry or new worker IDs. |
| 2. Explicit non-authority | Immutable per-worker metadata, literal false order/risk/key permissions | No new signer, venue executor, risk override or Trader Joe authority; existing static authority tests retained. |
| 3. Strategy applicability | Exact reviewed Binance SPOT/LONG strategy ID, version, interval and instrument scope | Existing strategy coverage preserved; optional policy bindings explicit. No invented FAST/DEEP execution strategies, futures short evaluator or blocked-provider activation. |
| 4. Missing mandatory evidence | Existing dispatch + QCI mandatory gate | Missing, malformed, late, abstaining or opposing mandatory evidence denies strong consensus; veto remains dominant. |
| 5. Immutable observation and expiry | `market/workerContext.ts`, scanner, DITAS, signed packets, decision commitment | Detach and freeze once before dispatch; exact context digest and task scope; persisted pre-QCI snapshot required for new executable results. Original nonfinite inputs remain unavailable. Clock age includes elapsed queue time; quote/book truth cannot be refreshed by computing. No duplicate indicator engine or mutable cache. |
| 6. Correlation and policy support | Existing coordinator v4, existing asymmetric support discount | Group mean and fixed minimum full-domain denominator; risk/execution positive support cap zero, adverse evidence retained; at least two globally distinct supportive predictive groups across two domains, mandatory opposition blocks. Quarantined and disabled workers cannot artificially repair quorum. No new consensus authority. |
| 7. HOT/WARM capacity | One process-wide bounded `workers/laneScheduler.ts` | 16 slots (6 reserved HOT, WARM maximum 10); bounded waiting queues, timer/I/O yield; in-flight identical tasks share work; deterministic task key and fresh signed packet per subsequent analysis. Duplicate concurrent consensus may fail closed on replay. Synchronous JS cannot be interrupted; over-budget result discarded, not claimed as preemptive cancellation. No COLD pool or durable task-cache claim. |
| 8. Durable idempotency and unknown orders | Existing canonical OMS and PG16 rehearsal schema, lane checkpoints and reconciliation | Three additional genuine-connection fault tests: lease expiry under lock contention, unique client order identity under concurrent writes with unresolved row and unchanged financial rows, lost claim COMMIT acknowledgement. No second OMS/financial writer; actual external unknown-order reconciliation and canonical PG OMS mutation path remain unqualified. |
| 9. Independent REFLEX | Existing bot protection lane, canonical OMS, `ops/protectionHealth.ts` | Late pass may safely settle existing exposure but cannot certify new entries; freshness measured from start, not just finish; timely next fenced pass recovers. No synthetic stale-price flatten or unqualified futures exits. No CPU isolation or 25 ms SLA claim. |
| 10. Outcome-linked learning | Existing DITAS, worker reliability and asymmetric support discount | Retain historical source and version; no new cohort promotion or automatic learning authority. |
| 11. Hosted scheduler, recovery and release | Existing isolated PG16 rehearsal and exact revision P0 + PG16 CI | Additional tests included in canonical manifest. Vercel inert gate and independent external monitoring stay unchanged. Hosted durable runtime/real venue settlement and prospective soak still unresolved. |
| 12. Mode parity | Existing PAPER authorization, mode and release guards | PAPER protection unchanged or tightened; TESTNET/LIVE remain locked/unqualified. No deployment or permission change. |

Flow: canonical observed feature snapshot -> detached context + DITAS commitment ->
bounded HOT/WARM execution -> signed policy/task/context identities -> existing QCI
-> persisted decision and exact snapshot verification -> canonical risk/OMS.
REFLEX continues through the existing independent timer and financial transaction,
never waiting for QCI. Exact revision engineering evidence is not trading qualification;
latency goals (80ms FAST / 25ms protection) are targets, not measured guarantees.

## SENTINEL (Phase 13) / EVOLUTION (Phase 14) — causal evidence and V1 review increment

Source baseline: PR #140 branch `naokiri/jolly-wozniak-8q7ial` initially inspected at
`b00cd46ed318b5dc05f2f0eb297b9a15a20c1191`, refreshed at
`1318d61e23970d5eea5393de3d2a0e1e0066eed8` (F1 marks rehearsal increment). The 17 PDF briefs and companion
interactive architectural illustration were extracted and mapped to existing owners.
This is a dependent draft review, **not** acceptance of Phase 13/14 as a whole.
The executable scope remains the current supported PAPER spot lane; no futures
execution, TESTNET adapter, LIVE unlock, new authority, production deployment,
provider subscription or financial migration is introduced here.

| Supplied specification | Canonical owner / disposition |
|---|---|
| BrainOS V2 — FAST & DEEP Upgrade Roadmap (1) | Existing `docs/BRAINOS_V2_COMPONENT_INVENTORY.md`, PROJECT ONE handoff, NEXUS register; preserve FAST/DEEP public research and existing paper spot. No bulk upstream repo/engine import, additional independent financial ledger or claimed 100 autonomous model processes. |
| MIA BrainOS — Phase 13 LIVE Authorization, API Integration | S1301–S1340 mapped below; exact-commit CI and four trust layers preserved. |
| MIA BrainOS — Phase 14 Adaptive Market Intelligence | 4D regime and calibration design reviewed; causal closed-bar and scenario evidence subset only. |
| Draft concrete TypeScript interfaces and single-writer pipeline (14A) | Extend `features/indicators.ts` / `chart/analysis.ts`; share canonical Wilder ATR/true-range math. Latest finalized candle expansion uses **prior-only** ATR seeded from supplied contiguous prefix, with no manufactured baseline. Existing tradeBars/fabric retain finalization and quality ownership; no second pipeline or replay journal. |
| Draft TypeScript design 14B | `regime/regime.ts`, `qci/coordinator.ts`; fix existing stale-candle adjudication, no new uncertainty governor, regime state machine, intrabar alerts or trade authority. |
| Draft TypeScript design 14C/14D | `chart/scenarios.ts`, `ditas/directionForecast.ts` and calibration; reject mismatched instrument/interval/time and expired/future detections. Existing empirical direction forecast unchanged; hierarchical challenger, liquidity and transition axes and calibration remain unqualified. |
| Draft TypeScript design 14E | `decision/think-router.ts`, strategy lab, existing REFLEX and risk/OMS; defer strategy family routing or automatic intent until foundation and validated strategy evidence qualify. |
| Draft TypeScript design 14F | Existing futures public research; defer isolated-margin/funding/liquidation/reduce-only accounting and TESTNET qualification, no spot shorting or LIVE signer. |
| Draft TypeScript design 14G | Existing `chart/replay.ts`, `lab/eventReplay.ts`, DITAS calibration and review; assert prefix invariance, no new journal or automatic model promotion/rollback without independent evidence. |
| yes (8)(3): Wave 1 DDL and prompts | F1/F2/R1/R2 Claude-owned. V1 adds adversarial paired entry-settlement tests; no migration prefix claimed. |
| yes (9)(2): Wave 1 ownership, signer & G14 API | Existing owner register honored. Isolated signer and durable G14 authorization blocked; no credentials or consent bypass. |
| yes (10)(2): shared contracts, routes, typed client | Existing Fastify auth/CSRF API and `web/src/api.ts`; new authorization DTOs, session consent/revocation parity and resumable stream deferred until durable authority exists. |
| yes (11)(2): Wave 2 and news security | Extend `providers/googlenews.ts` / `news/news.ts` in place: publication/receipt clocks, publisher metadata checks, bounded parser and untrusted links/text. Provider rights, new social feeds and global event fabric deferred. |
| yes (12)(2): Wave 3 and Wave 4 prompts | Existing risk/OMS, gate verifier, watchdog and research/news owners; signer, sandbox venue, kill drills, prospective receipts and source entitlements not complete. |
| yes (13)(2): traceability/checklist | This section and §7a of PROJECT ONE are the existing single register; no second readiness authority or self-certified gate. |
| yes (14)(2): market-scope profile and exact-HEAD workflow | Existing worker scope, `qa/gates.ts` G03 pending (94/100 CEX test coverage), `.github/workflows/ci.yml` already tests exact merge commit; don't waive six blocked roles, duplicate CI or register proposed scope as active. |
| yes (15)(2): baseline diagnostic commands | Actual repo branch, exact baseline SHA, existing migration owners and npm/CI scripts inspected. |
| interactive_visual_im_24c4581c56a65916.html | Static architectural concept only: its sample `GATE: OPEN` / qualified continuation is not a real gate or eligibility receipt. No executable UI import or Atelier V29 replacement. |

### Shared delivery gates and dependencies

| Packages | Current status / proper next owner |
|---|---|
| S1301, S1340 | Baseline and work register extended; existing CI, not a duplicated workflow. Exact source and tested-merge head must pass before integration. |
| S1302 (F1/F2), S1303 (R1/R2) | Foundation first: PostgreSQL transactional writer admission/bundles/policy (marks rehearsal now ported on parent); replay parity and durable single writer; restart identity and durable independent protection dispatch. Claude owns them, not this branch. |
| S1304 (V1) | Targeted PGlite paired rollback, lost COMMIT acknowledgment and invalid approval evidence verification; this is rehearsal, not genuine independent PG16/hosted or prospective qualification. |
| S1305–S1312 | TESTNET, signer, firewall, reconciliation drills, genuine G10 30-day/50 closed trades, release evidence: not qualified. |
| S1313–S1324, S1339 | Privy step-up, scoped durable mandate, typed mutation/stream contracts, UI, and deployment; current shared interfaces preserved, authentic V29 v44 source and provider/host owner decisions remain blockers. |
| S1325–S1338 | Existing RSS parser/news context tightened; rights, bounded transport, broader provider registry/entitlements, social integrations and corroboration remain open. Not authenticated editorial provenance. |
| 14A–14C | Narrow research-only candle motion / identity plus existing QCI freshness omission addressed; full finalized-bar contracts, continuous intrabar overlay and causal 4D regime/MTF transition certification remain open. |
| 14D–14G | Hierarchical probabilistic challenger, purged walk-forward, qualified router, separate futures risk accounting and verified rollback remain deferred until foundation/qualification gates. |

Current data flow (no new service or writer):

```text
Venue closed OHLCV -> market/fabric + quality -> canonical FeatureEngine
    -> chart/analysis (prior-only motion, no order authority)
    -> chart/scenarios (same instrument/frame/as-of, non-expired detections)
    -> existing DEEP research result / API / chart terminal
    -> DITAS empirical forecast and outcome review (no automatic promotion)
Existing Google RSS -> parser -> existing news table/context (publication + receipt clocks)
Existing frozen worker context -> QCI (quote/book + closed-bar lifetime check)
    -> existing decision -> risk -> fenced PAPER OMS -> SQLite ledger
Independent REFLEX remains on the current protection lane.
```

No prospective feed latency, prediction accuracy, performance/profitability, PostgreSQL
single-writer cutover, watchdog deployment or LIVE authorization is claimed.
`core/mode.ts` and `qa/gates.ts` are unchanged. G01 browser certification, G03
full specialist coverage, G04 factuality, G07 isolated signing, G08 review, G10
prospective PAPER, G12 venue/firewall, G13 independent sign-off and G14 explicit owner
authorization remain gated; other gate checks must be evaluated from real current
evidence, not assumed passing by this increment.

## REFORGE X stabilization

Inspection started at `4bfce4d`. PR #147 initially used `41c3d18` as its base, including the integrated DEEP, cognitive policy and bounded tick work. The stack incorporates the ownership reassignment from `664be5b`. Current file ownership and PostgreSQL dependencies are recorded in the [Project One handoff](PROJECT_ONE_UNIFIED_MIGRATION.md#7a-claude--codex-engineering-handoff).

| Task | Status and owner | Baseline and root cause | Implementation and acceptance evidence |
|---|---|---|---|
| RFX-01 | IMPLEMENTED · OMS engineer | `4bfce4d`, `exec/oms.ts`. A same-policy PAPER top-up let a queued approval grow from 5.5168 to 11.0336 units in an isolated fixture. | Validate the committed report and approval row under the OMS write lock. Bound quantity, fill price and the fee-inclusive exact cash debit. Revalidate policy and strategy versions. `oms.test.ts` and `committed-decision-evidence.test.ts` cover top-ups, changed evidence, smaller fills and legacy rows. |
| RFX-02 | IMPLEMENTED · Runtime and portfolio integration | `4bfce4d`, `ops/integrity.ts`. The same fill-price mutation that failed G05 left takeover and periodic integrity green because only aggregate ledger reconciliation ran. | Reuse the existing order and position evidence queries in one snapshot. An orphan fill or unverified open exposure prevents takeover. A price discrepancy on fully reconciled closed exposure pauses entries and allows verified protection to run. `ops-lease-hardening.test.ts` covers PAPER fills, missing rows, restart checks and the runtime latch. |
| RFX-03 | IMPLEMENTED · Test engineering | `41c3d18`, `brainos-paper-flow.test.ts`. The loaded-runner WAL fixture could hit the real QCI commit deadline. A retried receipt used a different consensus ID from the decision fixture. | Hold the test monotonic clock steady during the WAL case's synthetic decision setup. Keep the real SQLite reopen and reconciliation assertions and the persisted DITAS context. `qci.test.ts` separately verifies that an over-budget commit grants no authority. |
| RFX-04 | IMPLEMENTED · Evidence QA | `4bfce4d`, `qa/gates.ts`. Five inert-preview and watchdog tests ran in P0 without being required by the evidence manifest. | Pin those exact assertion names and the new integrity regressions in the existing inventory. `p0-evidence.test.ts` rejects matching, rehashed omissions across every seed. The verifier and same-run CI reports tie results to the tested revision. |

## TITAN Phase 15A — independent foundation and supervision verification

Baseline: `ad9c5c65471b3bf2b0be7f8471b1d4656cfd3cc7`, stacked against PR #140.
Fourteen owner-supplied briefs were reviewed against the actual repository, not
imported as replacement architecture. Existing AEGIS-100, Project ONE and
PHOENIX ownership govern. Phase 15B is deferred until the applicable foundation
and runtime gates and the canonical prospective PAPER qualification pass.

| Provided brief | Canonical integration and disposition |
|---|---|
| TITAN unified foundation audit | REUSE staged Phase 15A/15B and hard gate order. Reject a new persistent Railway host under ADR-INFRA-001; qualify durable runtime on the approved Vercel topology. |
| Master Claude/Codex Phase 15A execution | REUSE partition: Claude F1/F2/R1/R2; Codex V1. No production writer, migration or session consumer changes from this draft. |
| Gate 1/2 exact verification contract | WIRE independently faulted actual rehearsal settlement and lease behavior into existing `server/test/postgres-distributed.test.ts`; remaining capabilities require their real implementations. |
| Gate 1 PITR drill and T07/T37/T66 scaffolds | Reuse canonical PG16 tests and restore/import runbook. A canary physical backup alone cannot prove migrated MIA state; real PITR and destination reconciliation remain unverified. |
| Gate 2 T40 chaos skeleton and aggregation | WIRE actual backend termination, lost ACK/reconciliation and stale-fence verification where existing settlement ports support them. Do not generate placeholder metrics or claim all six scenarios passed. |
| GitHub Actions Gate 1/2 job YAML | REUSE `.github/workflows/ci.yml`, `scripts/verify-postgres16.sh`, exact test inventory and SHA/byte-bound report join. No duplicate workflow. |
| Gate 3 deployment boundary specification | REJECT Railway, unqualified BFF/storage authority and alternate runtime. Existing `web/api/runtime-gate.mjs` stays inert. Test the proposed routes and enforce no additional filesystem API entrypoints before qualification. |
| Migration 007 and command consumer | REJECT duplicate physical schema, unscoped INSERT/SELECT privileges, terminal-row forgery and completion-before-effects. Future authenticated command dispatch must use canonical session, lease, mandate and financial contracts after R1/R2. Do not allocate a schema version here. |
| Four thin BFF read routes | DEFER; root API is outside web-rooted Vercel project, proposed auth has unfinished wiring and caller-supplied scope. Existing routes, Privy, CSRF, readiness and `commandStatus.ts` own the interface. |
| React hook and command center | REUSE truthful queued-versus-completed principle; DEFER alternative client and view until backend is qualified and approved V29 source supplied. Keep existing Run Session / Close Session owner interface; no pause/resume/clear-halt authority or browser-stored bearer. |
| React unit test brief | REUSE state/terminal-result requirements later against actual canonical client; no new RTL/jsdom dependency or fake BFF. |
| Gate 3 Vitest security and watchdog suite | WIRE supervision verification at current signed pull protocol; BFF role isolation/consumer tests require actual qualified implementation. Reject claim that a trigger enforces immutability against a database superuser. |
| Kernel watchdog pulse sender and 72h soak | REFINE existing `watchdogIncident.ts` and `infra/sentinel-worker`; no competing push HMAC/KV protocol. Gap evidence is not consent or protection. REUSE canonical 14-day PAPER and release evidence; do not substitute a 72h or caller-adjustable receipt. |
| Phase 15B handoff and AEGIS assignments | DEFER nonessential UI/cognition, keep existing NEXUS/PHOENIX and AEGIS register; separate already-open #150 S51 order-flow research and #151 wallet presentation work. |

### T-ID ownership and release boundaries

- T01–T10 (F1/F2), T11–T20 and T66 (R1/R2): Claude retains implementation.
  V1 independent PG16 fault verification is scoped to synthetic rehearsal, not
  runtime PostgreSQL financial authority, real venue reconciliation or PITR.
- T37/T40: rehearse actual existing exit settlement under killed connection,
  lost acknowledgment after a partial position exit (fully filled exit order; the paper OMS books no partial order fills), sequential only (no concurrent writers yet), duplicate recovery and stale fence.
  No external asynchronous order lifecycle or six-scenario completeness claim.
- T85/T86/T39: independent watchdog supervision tests tighten continuity
  semantics without changing heartbeat signing, trade permissions or the runtime
  cycle. No actual external schedule/alert delivery or hosted recovery proof.
- T77/T81–T83/T91–T95: the proposed backend-for-frontend is blocked; preserve the
  production refusal and exact-revision 503 observation. No new command, wallet,
  signer or credentials.
- T99: genuine prospective qualification remains blocked. Keep existing
  `PAPER_SOAK_MS` and release gates intact; no synthetic duration/coverage.
- All other TITAN items retain their NEXUS/PHOENIX existing responsibilities;
  no new engine or worker registry. Do not infer Phase 15A/15B PASS from this code.

Rollback of this draft is a normal revert: no data/schema migration, provider,
hosting settings, deployment promotion or financial mutation is introduced.

## QUANTUM NEXUS P0 — foundation, SYNAPSE and CHRONOS/REFLEX

Baseline: `94dd29e2f9c30f2f94bb9d3afa6b4fb02ce3a017`, PR #140.
The nine owner-provided P0 foundation/design/implementation briefs (files numbered
8–16) are requirements, not replacement code. No alternate execution engine,
database, event bus, scheduler, deployment host, secret transport or LIVE unlock
is introduced. Existing one-writer and mandatory qualification gates govern.

| Requirement | Disposition in this increment | Remaining evidence / dependency |
|---|---|---|
| MIA-QN-01–04: transactional foundation, fenced settlement, reservation and reconciliation | Extend V1: exercise the actual PostgreSQL PAPER exit settlement with 12 distinct concurrent connections contending on its real fence lock; verify single partial exit, no duplicate economic effects, exact accounting and stale-fence denial after takeover. Require the named assertion in existing PG16 evidence inventory. | This is exit settlement, not a reservation race or a production single-writer proof. Claude F1/F2 owns canonical admission, reservation, reconcile, lost-ack and financial cutover. |
| MIA-QN-05–06: strictly typed signal envelope, producer/consumer ownership and validation | Harden existing `fabric/contracts.ts` and `fabric/catalog.ts` for canonical JSON, bounded structure, secret-key rejection, causal identity and active `fill.recorded.v1` payload. Keep canonical event producer and consumers; reject catalog-only topics without an implemented producer. | No claim of full engine-to-engine routing, durable per-source sequence advancement or authenticated cross-process publication. |
| MIA-QN-07: bounded routing and admission | REUSE existing fabric and bounded lanes. | Related PR #156 and Claude R1/R2/#157 address ingress/runtime sequencing. No second queue or scheduler. |
| MIA-QN-08: real-source integrity | Use the existing provider registry and shared transport cooldown/circuit in the actual market quality/entry gate. Unregistered/mismatched sources cannot corroborate; pending or explicitly disabled adapters cannot fetch; throttled primary source cannot authorize entry. Independently verify protective exits still settle. Existing Binance Spot public mirror, Kraken and Coinbase adapters remain the real source contracts; no invented feeds. | Cross-process provider health persistence, authenticated observation identity, independent live data availability and recovery measurements remain unqualified. |
| MIA-QN-09–10: durable CHRONOS and independent REFLEX | REUSE existing fenced lane state and protection path; regression verifies new source gate does not disable REFLEX. | R1/R2, continuous supervision, fault recovery and hosted independent protection are still gated. |
| MIA-QN-11–12: prospective evidence and release qualification | Harden existing PAPER soak evaluator and pinned QA assertions: bind sample identities and fences to the canonical opening owner-audit/mandate record, reject ambiguous observations and reject audited interruptions or scope drift. | No 336-hour prospective PAPER window or independent production latency/profitability certification has occurred. Do not infer readiness from synthetic tests. |

Related #140 is the integration target; #156 (market ingress / DEEP), #157
(durable lane driver), and #160 (SMC) remain separate, not wholesale imports.
ADR-INFRA-001 remains Vercel-only; Cloudflare is DNS-only. Phase 4+ quantum-inspired
optimization, MAHORAGA adaptation, LEVIATHAN whale reference signals and AEGIS
release authority are deferred under this specification's explicit gate order.
No claim of quantum hardware, unreverse-engineerable software or guaranteed returns.


### CORTEX-01 / NEXUS deterministic boundary follow-up (PR #161)

The CORTEX briefs are a responsibility map, not a second runtime. Reuse the existing PG16 rehearsal, NEXUS envelope, QCI coordinator and DITAS forecast/outcome records. PostgreSQL 18 / uuidv7, replacement schemas, a second replay ledger, and hot-path Monte Carlo are not adopted in this increment. The current F1/F2 and R1/R2 ownership and PAPER certification hold remain unchanged.

This increment hardens `server/src/fabric/contracts.ts` at the actual shared PAPER fill producer and replay reader boundary (`server/src/exec/fillEvents.ts`): reject non-JSON descriptors and inherited shapes before schema parsing; compare the canonical raw and parsed envelope; preserve legacy optional undefined envelope fields and valid JSON hashes. Regression coverage: `server/test/fabric-contracts.test.ts`. No additional execution authority or new market feed; no claim of bit-exact full-runtime replay certification. CORTEX-02 grouping remains in QCI; CORTEX-03 memory belongs to DITAS; CORTEX-04 hypothesis scoring and CORTEX-05 calibration promotion are not activated pending foundation and prospective qualification. No database or release threshold changes.

### CORTEX-02 / QCI perception evidence

The owner-authenticated `GET /api/consensus/:id` includes `perception` alongside the existing record. The versioned frame uses the original QCI cutoff, intact v4 evidence and its hash-verified pre-QCI DITAS snapshot. It lists dependency groups, shared source IDs, opposing evidence, support discounts, mandatory failures, freshness and the frozen regime. Canonical weighted support and opposition come from QCI. Group counts describe the packets and carry no voting weight. The frame hash is stable under packet reordering and later market updates.

`READY` describes the evidence at `frame.asOf`. `ABSTAIN` reports the observed blockers or unavailable evidence. Compaction, unsupported methods, inconsistent snapshot scope and malformed packets can make a frame unavailable. An unknown or high-volatility regime raises an advisory flag. An empirical out-of-distribution result is unavailable until a causal reference distribution qualifies.

| Disposition | Existing owner and integration |
|---|---|
| Reuse | NEXUS canonical fill and replay boundary, frozen worker context, QCI aggregation and commit-receipt checks, DITAS snapshot verifier, regime classification, independent REFLEX, canonical decision and OMS, and the existing offline and PG16 verification. |
| Extend | QCI's consensus detail with `mia.qci.perception.v1`. The projection validates recorded scope and times and exposes the evidence used by the original computation. `server/test/qci-perception.test.ts` runs in the existing P0 assertion inventory. |
| Follow-on | CORTEX-03 outcome-linked recall is implemented below. Knowledge retrieval, CORTEX-04 calibrated hypotheses/metacognition, and further CORTEX-05 qualification retain their separate gates. Existing forecast, outcome and reflection components remain the owners. Full-runtime replay and prospective PAPER certification require separate evidence. |
| Reject | A second consensus calculation, separate memory database, replay ledger, financial writer or scheduler. |

The frame carries no authorization receipt. The canonical QCI commitment deadline, F1/F2 and R1/R2, PAPER qualification, REFLEX and the LIVE lock retain their existing owners and gates.

### CORTEX-03 / automatic outcome-linked memory

**Scope and baseline (2026-12-05).** Extend the related CORTEX PR #164 (`5348053`),
stacked on NEXUS #161 (`ea9e9f2`). The ten uploaded `Untitled document (1–10).pdf`
briefs are design inputs, not verified implementation or qualification evidence.
The actual repository uses npm workspaces and existing Zod/Vitest versions; no
package change, parallel `src/cortex`, PG18 schema or separate CI is needed.

The existing scanner now captures bounded prior PAPER outcomes automatically in
each new candidate's canonical DITAS snapshot before QCI. It uses the captured
numerical fingerprint and only trades that had both closed **and been linked**
by that snapshot's cutoff. The original decision reuses the snapshot. There is
no per-candidate owner command, extra worker vote or new execution path.
`bot.ts` already links closed trades and runs evidence/strategy-health checks
on its background lane; eligible decisions still pass through the canonical
decision, risk and PAPER OMS owners. This increment does not deploy that runtime.

| Responsibility | Reuse / implementation | Evidence boundary |
|---|---|---|
| Observe and remember | `memory.ts` captures detached worker context; `fingerprint.ts` owns numerical comparison; `recall.ts` joins existing outcome/decision/snapshot/position rows. | Original strategy version, instrument, timeframe and regime must agree. No live market reads inside recall. |
| Verify source memory | `memoryEvidence.ts` shares the unchanged canonical event-hash contract and snapshot verifier. Outcomes reuse `storedContentHash`. | Content hashes, immediate event predecessor, exact decision/event correspondence and canonical PAPER position references; not a privileged-database threat defense or full-chain certificate. |
| Avoid hindsight | Require safe ordered capture/decision/open/close/link times and an earlier source fingerprint. | Closing before the cutoff is insufficient if linking occurred later. Legacy records without worker-context proof are excluded. |
| Bound work and storage | At most 100 recent strategy candidates, 1 MiB of source payloads and ten compact episodes; per-record limits, explicit exclusion/truncation metadata. | Exact cohort filtering occurs within that window. Incomplete boundary timestamp groups are omitted, then candidates are stably ordered before budget/deduplication. No exhaustive nearest-neighbor claim or recursive snapshot embedding. |
| Keep evidence stable | Store `mia.ditas.recall.v1` and its canonical digest inside the existing immutable snapshot. | Duplicate proposal keys, later outcomes, changed market caches and restart cannot refresh past recall. |
| Explain the decision | Existing owner-only consensus perception exposes validated captured recall and explicit unavailable reasons. | No read-time recomputation, new auth provider, receipt, or independently authorizing endpoint. |
| Interpret confidence | `READY` means at least one eligible episode; `INSUFFICIENT_EVIDENCE` and `ABSTAIN` describe unavailable memory. | Similarity is not win probability, statistical sufficiency, profitability or permission. No automatic model/strategy promotion. |

#### Disposition of all ten briefs

| Source | Useful requirement and canonical owner | Decision / remaining work |
|---|---|---|
| 1, pp.6–9,16–31 | Separate process quality from PnL; existing `ditas/reflect.ts`, calibration and `lab/overfitting.ts`. | Reuse factual immutable attribution. A one-trade Brier score does not establish calibration. The proposed sliced-return walk-forward/DSR calculation lacks frozen training/prediction manifests and independent trial evidence; do not certify it. |
| 2, pp.4–27 | Independent REFLEX, latched recovery and monotone risk reduction; existing protection, lease and governor owners. | Preserve existing protection tests. Calling REFLEX first in one synchronous analytic loop does not provide independent scheduling. A public SHA256 reset digest is not owner authorization. |
| 3, pp.1–49 | Deterministic orchestration, recall and replay. | Same implementation as brief 4 until this export truncates; no duplicate import. |
| 4, pp.14–17,24–35 | Prior outcome recall and duplicate-safe learning; existing DITAS. | Implement bounded automatic recall. Reject arbitrary caller settlement/features and duplicate forecast append. Intent counts, constant compliance flags and same-input double runs do not certify actual persisted execution. |
| 5, pp.9–17,24–55 | Exact accounting and transactional PAPER settlement; existing risk quantity, OMS, ledger and PostgreSQL rehearsal. | Reuse owners. Proposed zero-depth full exits, hardcoded authorization booleans, second `cortex.oms_*` tables and additional SHORT authority would weaken the current contract. F1/F2 are separate work. |
| 6, pp.5–25 | Durable evidence and restart replay; existing DITAS, lane checkpoints and release evidence. | Separate OMS/evidence commits and an in-memory shadow pass are insufficient for persisted reconstruction. Do not add another session runner or call mode equality LIVE-lock certification. |
| 7, pp.6–25,32–50 | Feed sequence/source-clock integrity and real-database tests. | Reuse actual Binance `U/u/pu` adapters and PG16 gate. Generic sequence+1, global heartbeat freshness and reconnect without generation ownership are unsafe substitutes. |
| 8, pp.1–10 | Repeatable CI with distinct database evidence. | Add regressions to existing P0 inventory and workflow; keep locked npm workspace conventions. No parallel pnpm/Testcontainers/Docker pipeline. |
| 9, pp.1–25 | Transitive authority audit. | Existing Oxc/ESTree audit already handles aliases/re-exports/loaders and no-authority fields. Extend existing security coverage for the new evidence module; no replacement AST framework. |
| 10, pp.1–5 | Unified responsibility map and ordered implementation. | Map responsibilities to existing owners. Literal parallel runtime/schema instructions conflict with its no-duplication goal and repository architecture. No dependency downgrade or real-money authority. |

#### Acceptance and remaining engineering backlog

| Priority | Acceptance / next work | Status |
|---|---|---|
| P0 | Automatic scanner capture from actual PAPER outcomes; immutable decision reuse; strict cutoff, scope, hash, corruption and resource-limit tests. | Implemented; verification results recorded in the PR and handoff. |
| P0 | Independent architecture/trading-risk/security review, full exact-revision gate, and compatibility with current #140. | Required before integration; old green CI does not qualify new changes. |
| P0 | Complete F1/F2 single financial writer and paired replay, R1/R2 durable dispatch and independently scheduled protection. | Separate canonical owners; this increment supplies no hosted-runtime qualification. |
| P1 | Source-verified prospective forecasts, exact cohorts, frozen training/model manifests, genuinely held-out purged/embargoed evaluation and reliable uncertainty. | Existing calibration/research owners; no calibrated production forecaster claimed. |
| P1 | Persisted full-runtime reconstruction, interruption/recovery drills, qualified hosted Privy/session/data flow and prospective PAPER soak. | Unqualified until actual evidence exists. |
| P2 | Broader semantic memory and adaptive hypothesis selection. | Extend existing knowledge/research owners only after evidence and performance review; no autonomous relaxation of risk or self-promotion. |

**Rollback:** revert the CORTEX-03 code commit through the normal PR workflow.

### CORTEX observed forecast and review evidence

**Baseline:** [#161](https://github.com/Naokiri5/naokiri/pull/161) `e888083`, stacked on #140.
Earlier CORTEX-02 perception and CORTEX-03 recall entered this branch through #164.

| Design boundary | Implementation and check | Status |
|---|---|---|
| C02/C03 original quote and working memory | The existing scanner captures one detached quote for the worker context and the optional DITAS seed. The existing QCI reader verifies the seed's scope, captured recall and quote clocks. `cortex-recall-runtime` covers late receipts, restart and subsequent market changes. | Implemented. Historical revisions, knowledge retrieval and fitted OOD references remain unavailable. |
| C04 incumbent forecast | The bot research lane registers the observed Binance USD-M closed prefix through the existing DITAS lease. Local capture time and the closed-bar cutoff are distinct. The original event holds the replay input and its hash. The owner view exposes a compact receipt. `ditas-direction-lineage` covers prefix replay, late inputs, idempotency and transactional expiry. | Implemented for shadow market research. Historical provider vintage, fitted calibration and strategy use remain unqualified. |
| C04 original claim and outcome joins | Forecast verification checks the original event and index before provider I/O and repeats the check under the settlement fence. Exact-cohort scores are recomputed from the verified claim and venue-bar evidence in batches. Reports distinguish locally observed, legacy and excluded samples. `ditas-direction-integrity` covers mismatch and pending-I/O changes. | Implemented. Legacy input lineage stays unavailable. Full-runtime replay and held-out model evaluation remain open. |
| C05 outcome-review admission | The evaluation and strategy-review rollups share the closed PAPER outcome reader. It checks stored hashes, decoded fields and canonical position scope and clocks. `ditas-evaluation` covers mismatch, corrupt rows, evidence arriving after the cutoff and intact legacy outcomes. | Implemented. Full fill/ledger and original strategy-artifact review remain separate, along with proposal deduplication and trial accountability. |

Keep #157's causal memory and target-semantics integration distinct. The evaluation reader draws on
the compatible decoder in #162. Reconcile that shared decoder once if either later branch is integrated.
For rollback, use an ordinary revert and retain stored evidence. Earlier readers can continue reading
the original forecast and snapshot fields. Operational release depends on the canonical F1/F2/R1/R2,
hosted protection timing, genuine prospective PAPER evidence and independent certification. Trader Joe
remains advisory. PAPER and its protections are the default, TESTNET stays isolated and LIVE stays locked.
No migration, dependency, provider, secret or deployment configuration changed.
Keep stored outcomes/snapshots and their hashes; older code can read the additive
snapshot field without rewriting history. Never delete memory or reconstruct
historical recall from current outcomes as a rollback technique. LIVE remains
locked, and test fixtures do not establish trading accuracy or a profit guarantee.

#### Website evidence and PAPER cohort scope

The owner `GET /api/decisions/:id` reads the linked consensus through the same
`readConsensusDetail` projection as `GET /api/consensus/:id`. Association checks keep evidence
within the recorded decision's scope. The response keeps the decision report and preserves its
availability when the link is missing or invalid. The projection leaves the recorded receipt,
snapshot and original capture cutoff intact.

The existing consensus view presents the same BrainOS evidence panel when opened from
Intelligence or the decision record. The DITAS ledger can open its linked decision in the
existing route. The panel identifies historical expiry, unavailable evidence and insufficient
PAPER recall. Similarity and prior outcomes describe the recorded examples.

The staged PAPER cohort counts a position only when its entry fill matches the verified
opening mandate's policy and authorized strategy version. The entry order must reference
the recorded decision, and both the stored outcome and the rebuilt outcome must agree on
the strategy version. Protective fills continue through exact settlement reconciliation. Fixtures
exercise projection parity, legacy and invalid associations, historical display, and the
exclusion of mismatched or missing entry provenance from the staged cohort.

**Rollback:** revert the affected source increment in #161. Keep the original decision,
consensus, audit and financial records intact. The staged soak and G10 qualification decisions
must use their existing exact-revision requirements.

#### Provider usage and candle integrity

Connections uses the existing owner-only `/api/connections` endpoint. HTTP dispatch counts include
allowed redirect hops. Model calls count each bounded, non-retried SDK dispatch. Token totals use
reported model usage where present. These figures describe the current server process. Provider
account allowances and billed costs remain unknown without verified provider evidence.

Trader Joe and Academy use the same Anthropic adapter. Configure `MIA_ANTHROPIC_DAILY_REQUEST_LIMIT`
to allow a bounded number of application requests per UTC day. Admission commits before a dispatch
and applies across processes that share the existing persistent SQLite database. Missing configuration,
offline mode, exhausted admission and storage failures use the existing deterministic paths. A failed
or uncertain request retains its reservation. The cap covers MIA's reservations through that database. A hosted
account-wide quota still requires shared durable state and verified provider limits.

The Binance spot decoder keeps valid zeros and rejects malformed volume, trade counts and timestamps
through the existing market integrity path. Historical DITAS settlement still requires the exact closed
candle. The source checks preserve book-based position protection and the existing entry gates.

Rollback the affected source commit with a normal revert. Keep the stored budget and market,
order and financial records. The provider changes leave the existing PAPER/TESTNET readiness and LIVE
release checks in place.

#### PAPER observation mandate boundary

A PAPER observation must occur at or after the authorized start and strictly before expiry.
The collector previously allowed out-of-window rows while the durable session still showed
`RUNNING`. The staged verifier correctly rejected those rows and could invalidate an earlier
complete sample window. The collector, owner telemetry and staged verifier now share the
same interval check. The collector still records unhealthy observations inside that interval.

For a 336-hour sampled window, the final eligible sample must occur at least 336 hours
after the first and before expiry. A mandate of exactly 336 hours cannot meet both conditions.
The existing 336-hour and 50-closed-trade targets still apply. A synthetic staged backup
exercises collection at and after expiry and verifies that the earlier sampled window remains
accepted. Continuous operation and independent position protection require separate evidence.

## BRAINOS-SMC-V1 — Smart Money Concepts research integration

Baseline: PR #140 at `94dd29e2f9c30f2f94bb9d3afa6b4fb02ce3a017`.
The 17 PDF briefs and six-stage illustrative HTML were reconciled against the existing
architecture. The descriptions are proposed designs, not evidence of implemented modules.
The HTML is a reference diagram, not a trusted frontend bundle: do not execute or import its
generated scripts. This is a staged research increment, not trading qualification.

| SMC IDs | Canonical placement and acceptance boundary |
|---|---|
| 01–02, 05 | Extend existing closed-candle chart analysis with causal, bounded SMC structure observations; no competing trading state machine. A sweep, reclaim or FVG is a hypothesis, not proof of institutional orders or a qualified trade. |
| 03–04, 06–07 | Deferred: do not introduce parallel liquidity-zone/order persistence or an OMS dispatcher. The proposed CTE can claim a zone even if its setup UPDATE finds no eligible row; claim, decision, risk, account/session/lease fence, reservation, OMS and settlement must be atomic in the existing financial authority before enabling single-use entry. Migrations must be allocated through the shared handoff after the financial port and single-writer switch. Real PG16 contention/restart tests must exercise the actual transactional path, not an in-memory substitute. |
| 08–09 | Extend existing DEEP S51 order-flow sample, its bounded sequence/clock checks and fixed-point market representation. A short sample is not historical tape, continuous executable liquidity, passive absorption, spoof detection or OI change. Unsupported signals must remain unavailable, never guessed from one snapshot. |
| 10–15 | Reuse authenticated DEEP research status, canonical client and existing research panel; no new BFF, polling loop, owner strategy controls, or exposed PG tables. Scope/clock and stale-result safeguards must remain intact. Persisted zones/calibration queries and corresponding tests remain deferred with the storage model. |
| 16–17 | Research-only diagnostics cannot certify a run or authorize execution. The canonical prospective audit chain/14-day PAPER qualification and verified settled-trade cohort remain authoritative. Durable SMC setup-to-position linkage and prospective counterfactual outcomes are absent. |
| 18–22 | Do not import a separate release workflow, unsigned/resealed verdict or alternative mode authority. Reuse canonical exact-revision P0/PG16 and prospective evidence; an ordinary content digest is not independent certification. Existing hard LIVE lock remains unchanged. SMC-specific certification waits for real measured evidence and independent verification. |
| 23–26 | Preserve existing readiness and non-mutating promotion refusal. No new health bypass, deployment canary or LIVE switch. Test these protections through existing regressions; new SMC-specific readiness/canary integration is blocked by qualification and hosted runtime. |
| 27 | Use existing npm workspace, Vitest, infrastructure/secret checks and CI. Do not add competing verification script that can skip mandatory gates or turn incomplete evidence into release PASS. The proposed JSON summary is not a certification. |

### Wiring and constraints

Existing fenced background research lane → `runDualResearchPass` → validated DEEP
futures candles and bounded S51 market-truth sample → SMC research observations →
existing `/api/choice/dual/status` → read-only research panel. Stale, missing,
cross-scope and unsupported evidence must abstain; no new order, reservation, fill, or
risk authority. FAST lacks the verified equivalent microstructure feed for this design;
SOLANA DEX research remains on the existing pipeline. Research must not delay REFLEX.

Future entry eligibility requires a deterministic strategy passport, prospective
out-of-sample and PAPER outcome evidence, actual execution costs, the canonical decision
and risk gate, atomic financial writer, lease/fence, independent protection, and exact
reconciliation. A wick or divergence alone must not catch a falling knife automatically.
Do not infer that the current mode is testnet-capable or that a strategy is profitable.

### Integration and rollback

Use a Codex-owned stacked draft to PR #140; do not push to the Claude-owned branch.
PR #156 overlaps the DEEP runtime and SSE ingress; PR #157 overlaps the research path
and adds adaptive prospective forecasts. Reconcile these changes without reverting
their guards when the stacks are integrated. #148 is already an ancestor of #140.
Rollback is an ordinary revert of this increment: no migration, deployment, provider
configuration, dependency, financial writer or new venue authority is introduced.

### Implemented increment and verification

- `server/src/chart/smcStructure.ts`: causal closed 15m / 1h / 4h structure,
  45–55% equilibrium, volume-confirmed sweep/reclaim, prior-ATR displacement and
  FVG research. Explicit incomplete/invalid reasons; next-bar expiry.
- `server/src/market/orderFlowEvidence.ts`: fixed-point book and finalized
  tape integrity, source age, taker imbalance, and explicit unavailable CVD
  divergence, absorption and OI flush. No live order book or anti-spoof claim.
- `server/src/choice/dualResearch.ts` and `dualRuntime.ts`: existing background
  lane generates SMC evidence automatically, instrument scoped and independently
  expired from the short S51 sample. Existing authenticated status GET remains
  no-store; its authority-boundary and no-financial-mutation tests cover SMC.
- `web/src/pages/ResearchPanel.tsx`: actual SMC and bounded tape evidence
  displayed through existing client/poller; no new owner controls or requests.
  Local expiry is conservative even under network latency and clock skew.
- `server/src/qa/smcSoakEvidence.ts`: optional preliminary diagnostics from the
  existing verified staged snapshot, not a shorter release gate. The observed
  baseline is Binance spot PAPER, not DEEP futures or SMC trade evidence.
  Run `node --import tsx server/src/qa/verify-paper-soak.ts STAGED_RESTORE_DIR REVISION SESSION_VERSION --smc-research`.
  Diagnostic JSON goes to stderr, canonical stdout and exit behavior are unchanged.

Independent specialist reviews found no outstanding HIGH or MEDIUM finding in
the research increment. Focused regression suites cover causal and malformed
candles, wrong-scope/stale/invalid sample rejection, exact fixed-point values,
automatic DEEP rotation, independent expiration, and canonical staged restore
diagnostics. #156/#157 server research changes were checked with three-way file
merges; no textual conflict was found in the four checked files, but the
combined runtime must still be tested. Browser checks require the CI browser
installation (local Chromium is unavailable). Provider samples, actual SMC
positions, prospective LIVE/TESTNET execution, real continuous hosting and
independent certification were not exercised. No claim of strategy performance
or order execution is made from offline fixtures.
