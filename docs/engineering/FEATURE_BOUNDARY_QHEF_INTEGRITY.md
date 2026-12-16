# Feature boundary and QHEF observation integrity

## Scope and architecture decision

This increment starts at `2446c37c0f462499b90199e75a5d2c40ee452256` on
`codex/quantum-nexus-p0` (PR #161), with a separate branch
`codex/feature-bus-qhef-integrity`. It implements verified defects in the existing
market admission path and QHEF observation path. Review this package against #161;
its prerequisites must pass before integration into #140.

The proposed complementary layers are useful: invalid market observations must
not reach entry logic, and infrastructure observations must not be presented as
current when their evidence has expired. The proposed implementation names do
not describe this branch. There is no `FeatureBusReader`, `FeatureBusWriter`,
`MiaTradingBot`, `Cp12HealthGatedLearningCoordinator`, or executable
`qhefHealthScore >= 0.85` policy here. The current feed is REST polling with the
canonical `FeatureEngine`, immutable worker snapshots, QCI, risk and OMS.

Historical 97-slot projections also have incompatible meanings: PR #123's
`mia.hp97.projection.v1` uses slot 96 for risk-budget utilization; the research
projection at `8f9d4a4` uses it for oracle disagreement. Slot 96 cannot become a
quality score without a new versioned contract and real producers. See
[MIA8 reconciliation](MIA8_P0_P3_RECONCILIATION.md) and the
[BrainOS traceability register](BRAINOS_SPEC_TRACEABILITY.md). This package does
not install a second feature engine, shared-memory bus, scheduler or health
authority, and makes no zero-allocation or hardware-performance claim.

| Concern | Canonical owner and this increment |
|---|---|
| Market observations | Binance decoder -> `market/fabric.ts`; validate closed overlaps and detach admitted candle records here. |
| Feature calculation | `features/indicators.ts`; the existing engine remains the sole calculator. |
| Cognitive evidence | Scanner snapshots -> worker interpretation -> committed QCI -> decision; no added exchange/key access. |
| Entry authority | Existing quality/risk gate -> transactional OMS -> ledger; a candle integrity issue reaches the existing veto, including the final entry recheck. |
| Protective exits | Existing OMS/protection path, with fresh executable depth; a candle quarantine does not create an exit veto or an alternate exit writer. |
| Infrastructure observations | Existing bounded `core/latency.ts` sampler -> QHEF API -> existing dashboard panels. |
| Learning and release | Existing DITAS, PAPER verification and canonical release controls; no learning mutation or release permission added. |

Claude retains F1/F2 financial-writer and R1/R2 runtime ownership. #156/#157
retain their ingress, invalid-book and PostgreSQL dispatch work. This package
does not import the archived #123 projection or duplicate #127's QHEF cockpit.

## Closed-candle admission and recovery

Before an engine advances, every incoming closed candle that overlaps retained
history must agree on `o`, `h`, `l`, `c`, and `v`. Optional `qv`, `n`, and `tbv`
are compared when both records contain them. An absent optional observation
does not create evidence or rewrite an already-derived feature.

A disagreement produces a `conflicting closed candle` integrity issue and
admits no new candles. Disputed timestamp/field values are retained in a
`WeakMap` belonging to the existing engine. Unresolved conflicts stop that
engine advancing, so the actual retained history bounds the metadata. Empty,
malformed, unrelated, or optional-field-omitting responses cannot erase the
contradiction. Other intervals keep their own integrity state.

An independently valid finalized overlap still records its contradiction when
a different row makes the surrounding batch malformed or future-dated. The
invalid row itself cannot create a sticky dispute. Recovery always requires
the entire batch to pass validation.

Recovery requires a valid source batch that explicitly re-observes every
disputed value matching the retained baseline. The existing poller expands its
request to reach the oldest dispute, bounded at 1,000 candles, which the existing
Binance historical adapter already supports. A response unable to reach that
history leaves quarantine in place. The existing alternative recovery policy
also remains: at least 300 valid, contiguous, wholly newer closed candles may
replace an engine after an unbridgeable gap. Replacement makes the previous
engine's conflict metadata collectible.

Normal admission, full-window recovery and the retained forming candle copy
the incoming primitive candle records. A provider response mutated later by
its caller therefore cannot alter the accepted feature history. Feature
formulas, risk limits, execution prices and ledger rules are unchanged.

## QHEF observation contract

The single existing 2,000-observation ring per stage now records duration,
recording timestamp and whether the local observation clock regressed. There
is no additional sampler or timer on the trading path. `latencyReport()` keeps
its legacy retained-history numeric shape. QHEF reads a separate projection of
that same ring using only the most recent 60 seconds.

**The 60-second window describes a telemetry cohort. It is not a market-data
freshness limit, a new trading risk threshold, a health score, or a release
certificate.**

Both `/api/qhef` budget rows and `/api/telemetry/latency` stage rows expose:

| Field | Meaning |
|---|---|
| `observationState` | `CURRENT`, `NO_DATA`, `STALE`, `FUTURE`, or `INVALID`. |
| `observedAtEpochMs` | Newest retained actual observation; reading the API never refreshes it. |
| `oldestObservedAtEpochMs` | Oldest contributor to the current percentile cohort, or null. |
| `ageMs` | Age of the newest retained observation when its chronology is interpretable. |
| `observationWindowMs` | 60,000 ms for this projection. |
| `validForMs` | Time until the first current contributor expires; zero is the inclusive boundary. |
| `currentSamples` | Number of observations contributing to the displayed percentiles. |
| `retainedSamples` | Total observations retained in the bounded ring. |

Budget `samples` and telemetry `count` equal `currentSamples`. Expired or
unverifiable cohorts expose null percentiles. Invalid recording clocks and
durations do not replace or refresh valid history. Retained future observations
or clock regressions prevent a current pass; their effect ends through ordinary
ring eviction or reset, rather than an unbounded auxiliary latch.

A backwards report clock makes the cohort invalid. Once a retained sample has
expired, later reads cannot restore it. A genuinely new recorded measurement
can reset the read-clock watermark; if its timestamp is below the prior read,
the prior cohort expires first. This permits recovery without making the old
samples appear younger or allowing an extreme read time to latch forever.

Overall budget status is false if any current stage breaches its budget, true
only if every required stage has a current passing cohort, and otherwise null.
Reset therefore returns unknown/no data. Event-loop histogram and read-delta
utilization remain diagnostics without an attested last-sample timestamp;
an empty histogram reports unknown overload status. These are not health
certification inputs.

The existing web poller supplies monotonic request-send metadata. The UI ages a
received cohort from that request time, conservatively including response
latency. It expires the displayed percentiles when the oldest contributor
expires, including while polling is paused. A failed refresh or telemetry
reset cannot leave old rows green. A fresh successful response is required
before current status returns. Browser wall-clock changes do not extend the
server's cohort validity.

## Acceptance evidence

All fixtures are synthetic, offline and isolated from trading accounts. They
establish software behavior, not prospective venue performance.

| Acceptance requirement | Regression coverage |
|---|---|
| Contradictory retained OHLCV cannot advance features | `candle-overlap-integrity.test.ts`: contradiction, repeated overlap, optional fields, unrelated/invalid batches, bounded metadata, recovery and request coverage. |
| Source-object mutation cannot alter admitted history | Normal, forming and full-window rebuild alias regressions in the same suite. |
| Late integrity failure blocks final entry settlement | `oms.test.ts`: inject a contradiction at `entry.preTx`; no fill, position or cash change, reconciliation remains valid. |
| Existing protection remains available | `oms.test.ts`: conflict blocks entries, stale depth cannot execute a stop, fresh executable depth closes once, repeated monitoring is idempotent and the ledger/audit reconcile. |
| Old fast measurements cannot conceal a new slowdown | `qhef-health.test.ts` and authenticated API tests: 1,999 expired fast observations plus one current slow observation yield one current sample and an over-budget result. |
| Reads/reset cannot manufacture current health | Backend tests cover repeated reads, expiry, future/regressing/invalid clocks, bounded eviction, empty histogram and reset. Owner authentication/CSRF checks remain covered. |
| Paused, delayed, failed or invalid observations cannot remain green | `qhefObservation.test.ts` checks the presentation contract; `e2e/qhef-observation.spec.ts` exercises the mounted panel with actual owner authentication and explicitly synthetic telemetry. |
| Existing architecture, PAPER and release controls remain enforced | Full repository typecheck/build/tests, infrastructure/secret checks and the existing exact-revision P0/CI gates. Results and exact commits belong in the PR, not inferred from focused tests. |

The initial overlap, provider-alias, mixed-cohort, paused-dashboard and
failed-refresh regressions failed against the unchanged implementation before
their fixes. Independent review additionally found and closed the mixed-invalid
batch quarantine gap and required both dashboard summaries to share reset
invalidation. The read-clock rollback case is covered explicitly so an expired
cohort cannot become current merely because the wall clock moves backwards.
The browser fixture preserves the application authentication boundary; only
telemetry responses are synthetic. Focused results, independent reviews and
the final full-gate outcome are recorded with this package in handoff section
7a and the PR. Integration remains on hold until the exact combined revision
and its prerequisite stack pass the required gates.

## Follow-on requirements before a health score can authorize anything

1. Specify trusted signal producers, per-signal age/coverage and failure
   semantics for actual RPC/WebSocket/hosted protection observations. A numeric
   score must not turn missing evidence into a healthy default.
2. Separate entry admission signals from post-entry diagnostics. Requiring an
   `oms.submit` observation before the first entry would deadlock startup.
   Do not import the QHEF report into risk; the report currently reads bot state
   and would create a risk/OMS/bot dependency cycle.
3. Capture health with immutable decision, holding-period and settled-outcome
   evidence before using it in learning. Preserve all financial outcomes;
   discarding losses because infrastructure was poor would bias calibration.
   Any exclusion policy needs an explicit cohort and independent review.
4. Validate and approve scalar thresholds such as 0.85/0.50 against a defined
   signal contract. A low score alone must not route around executable-depth,
   lease/fence, idempotency, risk or single-writer requirements to liquidate.
5. Complete F1/F2, R1/R2, independently observed hosted protection, prospective
   PAPER evidence, and the existing independent release certification. This
   implementation supplies none of those missing operating certificates.

## Rollback

Revert this package's commit through the normal review flow. There are no schema
migrations, dependency changes or destructive data operations. Immutable QCI,
DITAS, order/fill and ledger history remains intact. LIVE stays locked under
the existing release controls throughout rollout and rollback.
