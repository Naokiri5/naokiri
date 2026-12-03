# Implementation status and Claude handoff

This is the first reviewed increment of the owner's phased specification, not delivery of all 17 phases. Start here, read the audit and test report, then execute one acceptance-gated phase at a time. Preserve existing risk and execution boundaries. No production secrets belong in commits.

| Phase | Status after this increment | Dependency / next acceptance gate |
|---|---|---|
| 0 audit | COMPLETE for this increment | Re-audit changed baseline before extending |
| 1 charts | PARTIAL, implemented subset | Current detectors and terminal report tested; add BOS/CHoCH, retests, zones, channels, named patterns, Fibonacci/pivots, volatility with reference fixtures |
| 2 indicators | PARTIAL existing | Correct per-indicator warm-up; independently verify formulas; add missing WMA, Keltner, Ichimoku, SAR, volume profile; retain one feature engine |
| 3 multi-timeframe | PARTIAL existing | Closed-bar as-of alignment and conflicts; provider-supported intervals before expanding |
| 4 flow/liquidity | PARTIAL | Historical observed book/trade feed + provenance; separate inference from observation |
| 5 fundamentals | PARTIAL/BLOCKED | Licensed asset-specific point-in-time feeds, schema, freshness tests |
| 6 scanner | PARTIAL existing | Extend current capability registry/discovery; no duplicate scanner; outage/rate-limit tests |
| 7 research | MISSING | Licensed source registry, citations, timestamps, deduplication and sandboxed hypothesis ingestion |
| 8 strategy lab | PARTIAL existing | Rolling walk-forward, leakage controls, cost/stability/sample gates; no new engine |
| 9 specialists | PARTIAL existing deterministic QCI | Reuse packet schema/dependency caps; model output validation and budgets; no secret/model trading authority |
| 10 challenger | PARTIAL existing | Extend qci/challenge.ts with measurable failure checks and evidence; veto only |
| 11 risk | PARTIAL existing | Audit all requested limits; fail closed on critical missing inputs; OMS regression tests |
| 12 learning | PARTIAL existing | Persist predictions/outcomes/calibration; reviewed promotion; never auto-edit risk policy |
| 13 decision schema | PARTIAL existing | Extend central DecisionReport with versioned evidence provenance; backward compatibility |
| 14 dashboard | PARTIAL | Chart evidence integrated in existing terminal; remaining views depend on actual services |
| 15 performance | PARTIAL existing | Chart microbenchmark plus existing latency histograms; full load/recovery/resource-budget validation remains |
| 16 certification | PARTIAL | See test report; no live/OOS profitability certification |
| Replay recommendation | PARTIAL | Prefix cursor backend implemented; next: replay UI, immutable prediction journal, next-bar fills using existing backtester/exits, cost-aware scoring and walk-forward review |

## Files and use

- `server/src/chart/analysis.ts`: pure closed-candle validation + chart evidence.
- `server/src/chart/replay.ts`: pure prefix cursor; hidden candles never enter analysis.
- `GET /api/instrument/:symbol?interval=1h`: adds `chartIntelligence` using the existing closed-candle cache.
- `POST /api/chart/replay`: authenticated and CSRF-protected; `{instrument, timeframe, candles, visibleBars}`; maximum 2000 candles. Response contains visible prefix and its report. Owner supplies historical data; no network/model/order side effects.
- `web/src/pages/Markets.tsx`: terminal chart intelligence panel.
- `server/test/chart.test.ts`, `server/test/api.test.ts`: deterministic, no-look-ahead, validation and API boundary coverage.

Phase 14A/C evidence increment (stacked on PR #140): chart reports now flag a finalized latest
candle whose true range is at least 2.5 × ATR14 computed strictly on earlier bars, using the
same Wilder/true-range implementation as FeatureEngine. A zero/unwarmed prior ATR yields no
expansion flag. This threshold is a heuristic, not calibrated probability, a regime change,
or an entry/protection trigger. The supplied-prefix baseline can differ from a running ATR
with more retained history; blind replay and chart analysis use the same supplied-prefix
calculation. Shared closed-bar validation rejects inconsistent inclusive close timestamps
and noninteger clocks; MTF scenarios reject mixed instrument/frame identity and invalid
detection lifetimes. No new trade authority, intrabar trigger, or automatic adaptation
of strategy/risk parameters.

Supported intervals remain 15m, 1h and 4h. Research replay does not infer market support or authenticate uploaded provenance. The API owner already supplies the full historical array; blindness means the analyzer sees only the selected prefix, not that the owner cannot inspect their own data. API schema validation validates shape for the full request; analytical validation uses the visible prefix only.

## Next concrete Claude task

Read CHART_ANALYSIS_ENGINE_SPEC.md and extend Phase 1 with confirmed-pivot BOS/CHoCH and breakout/retest rules. Add adversarial prefix-invariance fixtures before connecting evidence to QCI. Reuse the existing dependency group so indicators and derived price-action evidence do not produce artificial independent votes. Run typecheck, unit/API tests and terminal browser checks. Update status and benchmark reports. Do not merge main or enable live trading without explicit owner authorization.
