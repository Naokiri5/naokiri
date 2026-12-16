# DITAS implementation status and handoff

This foundation increment extends the prior unmerged chart PR #5 on feat/ditas-foundation. Six supporting agents worked on audits, isolated modules/tests, UI and review; there were not100 developers or100 model trading agents. The audit justified parallel helper development, with integration ordered by dependencies. No extra risk/OMS/scanner/financial ledger was created.

| Phase | Delivered | Remaining / status |
|---|---|---|
| 0 audit | Architecture inventory, dependency/data maps and acceptance plan | COMPLETE for this baseline |
| 1 truth | Source/receipt clocks, quote/book validation, raw/cached candle integrity + recovery | PARTIAL: crypto polling; no WS/session/sequence envelope certification |
| 2 memory | Immutable snapshots/events, versions, no-signal/rejection/proposal/decision hooks, corrections, hash chain and atomic writes | PARTIAL: new evaluations only; actual OMS histories reused, full immutable lifecycle and risk-time snapshots pending |
| 3 DNA | Normalization, missingness, point-in-time fingerprints, bounded prior similarity and automatic verified prior PAPER outcome recall in new proposal snapshots (CORTEX-03) | PARTIAL: same-version/instrument/timeframe/regime evidence only; similarity is not calibrated strategy relevance or win probability. Macro/fundamentals unavailable. |
| 4 passports | Rules/dependencies/weaknesses, current-version OOS filter, recent version-matched paper health + uncertainty | PARTIAL: existing states mapped; full historical registry/walk-forward pending |
| 5 Twin | Frozen shadow/delayed/WAIT scenarios, costs/depth caps/partial entry, open/no-fill, isolated immutable results | PARTIAL: uploaded provenance unverified, no exit-depth/queue modeling or alternative-strategy arena |
| 6 calibration | Immutable explicit forecasts/outcomes, chronology/deduplication, exact cohorts, Brier/log loss/ECE/bins/intervals | PARTIAL: no trained/calibrated production forecaster; source verification/prospective sample pending |
| 7 portfolio | Existing independent risk, exposure/correlation/sizing reused | PARTIAL: sector/shared event/asset-class budgets pending |
| 8 execution | Existing paper orders/fills/PnL/fees projected | PARTIAL: detailed acknowledgement/fill quality telemetry pending |
| 9 AI reliability | Existing worker signing/dependency caps/latency/quarantine and evidence reused | PARTIAL: LLM prompt/token/cost registry + evaluation dataset pending |
| 10 safety | Existing kill switch, pause/cancel, owner recovery and live lock preserved | PARTIAL: unified autonomous incident/recovery service pending |
| 11 arena | Existing backtester remains available | MISSING common-window arena |
| 12 stress | New adversarial truth/memory/Twin/API tests + existing risk/OMS failure tests | MISSING operational stress runner/correlation shocks |
| 13 dashboard | DITAS nav, actual paper vs hypothetical results, memory drilldowns, DNA/passports/calibration cohorts/coverage | PARTIAL: only available data/services displayed; no fake performance |
| 14 certification | Offline code/browser acceptance evidence | NOT CERTIFIED for live or profitability; see certification report |

## APEX 17D increment: adaptive shadow evidence (MAHORAGA)

Added inside the existing DITAS/THINK research path. Nothing new reaches the decision engine, QCI, risk gate or OMS.

| Capability | Module | Status |
|---|---|---|
| Market shock / change point | `server/src/regime/shock.ts` | Robust (median/MAD) return z-score, or range-to-prior-ATR with a volume z-score. Pure; the signal bar never enters its own baseline. |
| Falling-knife state machine | `server/src/regime/fallingKnife.ts` | NORMAL, SHOCK_DETECTED, COLLAPSE_CONTINUING, STABILIZATION_CANDIDATE, REVERSAL_CANDIDATE, RECOVERY_CONFIRMED, INVALIDATED. Replayed from closed bars. The entry restriction is advisory and is not wired to DEFEND. |
| First-touch (triple-barrier) forecast | `server/src/ditas/firstTouchForecast.ts` | Probabilities for upside first, downside first or neither, over 4 bars at +/-1 prior ATR. Empirical and Laplace-smoothed. Expanding-prefix Brier/log-loss against a uniform baseline. Status is SHADOW or ABSTAIN (model not better than uniform, ambiguous paths, high uncertainty, or a shock on the reference bar). |
| Commit and settlement | `ditas/service.ts` `registerFirstTouchForecast`; `ditas/forecastVerifier.ts` | The engine research lane commits SHADOW claims only, under the engine lease, and only within `FIRST_TOUCH_REGISTRATION_GRACE_MS` (60 s) of the reference bar closing, so no part of the path is observable when the claim is written. Later passes still show the forecast but make no claim. The existing verifier settles claims from the venue's full closed path with provenance `BINANCE_USDM_CLOSED_PATH`. An AMBIGUOUS path is recorded (outcome 0) but excluded from every calibration report, because the stored P(UPSIDE_FIRST) is conditional on an unambiguous path. A stored claim this build can never settle is counted as `unsettleable`, not deferred, so it cannot hold the learning cycle open. Cohorts carry the target, instrument, model, timeframe, horizon and barrier. |
| Display | `web/src/pages/ResearchPanel.tsx` | Per-horizon shock, knife state (restriction labelled advisory, not enforced) and first-touch probabilities or the abstention reasons. |

No new table or migration. Trading-risk review applied: prospective registration window, settlement liveness, ambiguous-path calibration bias, separate provenance, and knife expiry restarting on a fresh shock. Known limits: the research pass is not aligned to bar closes, so claims are sparse until a bar-aligned trigger exists (17B); historical evaluation uses overlapping 4-bar paths, so its effective sample is smaller than its count; the knife only sees shocks inside its 48-bar replay window. Not done: probability calibration from a prospective sample, a promotion gate from SHADOW to QUALIFIED, and a DEFEND interlock that consumes the knife restriction. An interlock could only ever restrict and needs a trading-risk review before it is wired in. Order-flow-conditioned models remain follow-on work.

## Review and next work

Start with DITAS_ARCHITECTURE_AUDIT.md, test/certification reports and DECISION_LEDGER_SPEC.md. Migrations are append-only; fresh migration2 must ship atomically with code. Snapshot retention/storage load needs measurement before long-running operation. Preserve original snapshot reference across asynchronous review and distinguish decision time from later outcome evaluation.

Next increment: authenticated sourced historical-data ingestion and automatic observed outcome linkage; immutable actual execution lifecycle/provenance; common-window arena + rolling OOS; safety incident/recovery workflow and operational stress evaluation. Do not turn operator-reported probabilities or hypothetical fills into production approvals. Keep main unmerged and live trading disabled until explicit owner authorization.

### CORTEX-03 follow-on (2026-12-05)

New proposal snapshots automatically freeze bounded, verified prior PAPER outcome
references before QCI. Existing closed-trade linkage supplies the corpus; both
close and link availability must precede capture. The decision and owner-only
perception view reuse the original bytes, including across restart. No new
database, execution authority, model promotion or runtime is introduced. Legacy
unproved memory remains excluded. See the existing
[traceability register](../engineering/BRAINOS_SPEC_TRACEABILITY.md#cortex-03--automatic-outcome-linked-memory)
for the ten source briefs, acceptance, limitations and rollback. The older phase
table is a foundation record, not proof of current production qualification.
