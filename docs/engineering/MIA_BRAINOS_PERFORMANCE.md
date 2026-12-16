# MIA and BrainOS performance measurements

The baseline is the combined integration draft #177 at `9916fb6ac91d111d6bb71a522704de78b28d0e99`. The candidate changes that same checkout. The code paths are MIA's own, with seeded offline inputs. No production traces, exchange calls, wallet credentials or live orders were used.

## Main result

The seven workloads finished **2.47× faster** in the main experiment. All seven result hashes agreed. This measures a fixed mix of work in a fresh process, including imports, fixture construction and hashing. It does not estimate production trading latency.

Linux x86-64, 9 logical CPUs available, Node 24.24.0, en-US, UTC. Each column uses seven fresh processes after one warmup. The spread is median absolute deviation (MAD).

| Process metric | Before | After | Change |
| --- | ---: | ---: | ---: |
| Elapsed, ms | 5,377.53 ± 230.92 | 2,176.18 ± 157.31 | 59.5% less |
| CPU, ms | 6,459.50 ± 264.85 | 2,801.16 ± 114.70 | 56.6% less |
| Peak resident memory, MiB | 243.92 ± 27.88 | 166.52 ± 1.88 | 31.7% less |

A second experiment alternated which revision ran first over five pairs after one warmup pair. Elapsed medians were 5,422.74 ± 423.08 ms and 1,996.09 ± 65.71 ms (2.72×). Both experiments produced the same result digest. Small timings vary with runtime and host load.

## Where the time went

Five additional processes per revision recorded each operation separately. Each process discards two warmups per row. The table gives the median and MAD of the five p50s and the median of the five p95s. Measurements are milliseconds per row's full workload. Result hashing sits outside these operation timers.

| Operation | Samples per process | Before p50 | After p50 | Speedup | p95 before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| closed candles ×1200 | 36 | 19.265 ± 2.595 | 6.247 ± 0.210 | 3.08× | 33.411 → 11.814 |
| single strategy ×2400 bars | 20 | 23.962 ± 0.525 | 13.181 ± 0.232 | 1.82× | 40.363 → 15.427 |
| FAST ×5000 events | 24 | 22.595 ± 0.695 | 9.935 ± 0.285 | 2.27× | 34.003 → 14.343 |
| discovery ×750 tickers | 200 | 2.545 ± 0.138 | 0.905 ± 0.082 | 2.81× | 3.917 → 1.689 |
| Bootstrap, 250 trades × 1,000 resamples | 40 | 17.043 ± 0.569 | 4.232 ± 0.403 | 4.03× | 25.599 → 6.967 |
| gate review ×2600 assertions | 25 | 23.645 ± 0.931 | 2.232 ± 0.298 | 10.59× | 37.501 → 4.364 |
| market formatting ×300 rows | 45 | 8.035 ± 0.114 | 0.209 ± 0.003 | 38.48× | 13.959 → 0.398 |

- The feature engine scans bounded windows in chronological order. Breakouts and relative volume still exclude the current candle. The strategy row exercises the existing backtester.
- FAST skips intervals that cannot close, transfers completed base accumulators and reuses one participant ordering for coarser intervals. The volume detector walks only the contiguous clean suffix and merges the ordered deviations around the median. No thresholds or eligibility criteria changed.
- Discovery enriches each ticker once per request and sorts independent copies. Research sums seeded draws in the original order, retaining all 1,000 resamples.
- Release gates index a parsed synthetic Vitest report once per evaluation. The benchmark uses an empty in-memory database. It excludes report file reads and JSON parsing. It cannot predict full shell endpoint latency. The index is discarded on return.
- The formatting row measures 300 pairs of USD and price conversions. It excludes React and paint. The cache holds locale formatters only and clears on language changes.

The post-change CPU profile still spends time calculating indicator snapshots and resampling trades. Changing signal definitions, evidence freshness, precision or sample counts to accelerate those paths would undermine the comparison.

## FAST stress test

The existing trade benchmark warms 1,000 instruments with 660,000 events, then measures 300,000 events over 30 simulated seconds. Three runs per revision produced exactly 30,177 assessments apiece, with 25,181 NO_SPIKE and 4,996 AUTHENTIC_SPIKE. These are research labels with no trading authority.

| Metric, median ± MAD | Before | After |
| --- | ---: | ---: |
| Events/s | 33,358 ± 371 | 46,686 ± 4,577 |
| Ingest p50, µs | 11.03 ± 0.06 | 6.54 ± 0.60 |
| Ingest p95, µs | 63.42 ± 6.26 | 48.32 ± 3.74 |
| Ingest p99, µs | 108.65 ± 12.36 | 99.08 ± 13.62 |
| Assessment p95, µs | 140.10 ± 9.25 | 111.44 ± 7.38 |
| Assessment p99, µs | 246.21 ± 25.95 | 232.46 ± 0.23 |
| End-of-run RSS, MB | 948 ± 6 | 890 ± 0 |
| End-of-run JS heap, MB | 530 ± 13 | 751 ± 2 |

Throughput rose 40.0%. The p99 differences are small relative to the variation. Heap usage rose at the end of the burst. These samples depend on garbage collection timing. A separate eight-minute simulation of 960,000 events with forced collection each minute ended at 186 MB before and 185 MB after. All eight collected samples were within 1 MB of the baseline. This short run does not establish long-term memory stability.

In a separate single run of 10,000 warmed candle ingests, p95 moved from 21.50 to 7.64 µs and p99 from 53.75 to 37.84 µs. The single slowest sample increased from 0.46 to 1.60 ms. Both p99s passed the repository's 1 ms limit.

## Browser and controls

Three authenticated offline reloads of Autopilot per revision in Chromium 153 gave the same counts on each run. A local passphrase owner and an empty portfolio were used. Each reload waited for the strategy buttons and another 550 ms, with browser caching disabled by routing and external requests blocked. Compressed sizes below are local gzip estimates. API sizes are decoded response bodies.

| Metric | Before | After |
| --- | ---: | ---: |
| Shell GETs per reload | 4 | 1 |
| Shell response body bytes | 8,540 | 2,135 |
| Initial JS requests | 44 | 44 |
| Initial decoded JS bytes | 2,143,713 | 1,895,431 |
| Initial gzip JS bytes | 649,371 | 573,898 |
| Default route gzip JS bytes | 114,525 | 38,818 |
| Public landing gzip JS bytes | 91,845 | 92,132 |
| Total web build bytes | 7,060,104 | 7,062,124 |

The first render defers the chart until requested. The selected palette is applied before paint to avoid a transient low-contrast transition on the landing page. Shared step-up UI no longer pulls trading pages into other routes. A first chart visit can incur an extra fetch. Public landing JS gained one request and 287 compressed bytes. Total build storage grew by 2,020 bytes. Database storage, actual wire traffic, real-user load time and production capacity were not measured.

Strategy rows now share the authenticated shell snapshot. Missing, malformed, failed or stale list reads block updates. The web client sends the optional `expectedDisabledStrategies` array with the full list in `POST /api/control`. The server rejects a changed list with HTTP 409 before step-up and rechecks inside the transaction. The client refreshes without resubmitting. Older clients keep their existing contract. Re-enabling still requires owner step-up. No financial writer, ledger, OMS, role, deployment or LIVE authorization changed.

## Reproduce

Use an isolated clone with no real credentials and the same Node version, locale, host load and dependency lock for both revisions. From the candidate root, the following uses the same script against each working directory.

```bash
set -eu
export MIA_OFFLINE=1 MIA_AUTH_MODE=passphrase TZ=UTC
candidate="$PWD"
bench="$candidate/scripts/benchmark-mia.mjs"
scratch=$(mktemp -d)
git worktree add --detach "$scratch/base" 9916fb6ac91d111d6bb71a522704de78b28d0e99
for version in base candidate
do
  dir="$candidate"
  if [ "$version" = base ]; then dir="$scratch/base"; fi
  (
    cd "$dir"
    npm ci --ignore-scripts --no-audit --no-fund
    npm run build
    node scripts/bundle-report.mjs --json > "$scratch/$version-bundle.json"
    for run in 0 1 2 3 4 5 6 7
    do
      time -p env BENCH_RESULT="$scratch/$version-$run.hashes" node --import tsx "$bench" > "$scratch/$version-$run.jsonl"
      cmp "$scratch/base-0.hashes" "$scratch/$version-$run.hashes"
    done
    node --import tsx scripts/benchmark-feature-ingest.mjs
    node --import tsx scripts/benchmark-trade-bars.mjs
    node --expose-gc --import tsx scripts/benchmark-trade-bars.mjs --soak 480
  )
done
git worktree remove "$scratch/base"
```

Discard process 0. Use a process resource monitor for peak RSS. Repeat the stress test three times per revision for medians. Use `node --cpu-prof --import tsx scripts/benchmark-mia.mjs` for profiling separately. Pass a workload name such as `features` or `research` after the script for targeted runs. The expected SHA-256 of the full result file in the measured environment is `b88c3b9f5769d06965abf401b45b8951daada1db8fa635ff13c0045144f31c28`.

Independent comparisons checked 15,000 feature snapshots, 41,600 trade transitions with gaps, retractions, participant and ID limits, 6,000 volume scenarios and 45 research windows against the original implementation. The test suite covers tied rankings, prior windows, money flow, historical gaps, duplicate evidence, precision, concurrent revocations and a missing strategy list. Run the full repository checks, including browser and isolated PostgreSQL verification, before considering integration. Keep #177 on HOLD until its existing conflicts with #140 and review requirements are resolved.
