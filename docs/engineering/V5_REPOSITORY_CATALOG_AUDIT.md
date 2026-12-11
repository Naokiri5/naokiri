# MIA x BrainOS V5.0 - Repository catalog audit (Stage 1)

Status: discovery only. Nothing in this document is installed, integrated or certified.
Branch audited: `naokiri/jolly-wozniak-8q7ial` at `94dd29e` (PR #140). Date: 2026-12-11.

The V5.0 brief proposes 100 upstream repositories. Its own Phase 1 requires reconciling canonical owners
"before adding dependencies". This audit does that: it maps every proposal to the existing owner in this
repository and classifies it. No dependency was added.

## 1. Constraints that decide most classifications

1. **One TypeScript runtime on Vercel (ADR-INFRA-001).** About 40 of the 100 entries are Python libraries.
   Using them at runtime would need a second application service, which ADR-INFRA-001 and the "no duplicate
   application deployments" rule forbid. They can only be used for offline research that produces evidence files,
   never on the decision, risk, order or protection paths.
2. **One authority per concern.** Decision: `server/src/decision/engine.ts`. Risk veto: `server/src/risk/gate.ts`.
   Orders: `server/src/exec/oms.ts`. Ledger: `server/src/portfolio/ledger.ts`. Protection: `server/src/exec/exitMonitor.ts`.
   Any repository that is itself a trading engine (NautilusTrader, LEAN, Hummingbot) is reference only.
3. **PAPER default, LIVE locked.** Venue-execution SDKs (Jito, Hyperliquid, QuickFIX, IB) cannot add an order path.
4. **No new dependency without owner approval** (CLAUDE.md). "Candidate" below means "worth approving", not "added".

## 2. Canonical ownership matrix (existing code)

| Concern | Canonical owner (file) | Notes |
| --- | --- | --- |
| Feature engine | `server/src/features/indicators.ts` | Workers map its snapshot; not a second engine |
| Market data fabric | `server/src/fabric/catalog.ts`, `server/src/providers/` | Binance, Coinbase, Kraken, CoinGecko, DEX Screener, Frankfurter, Google News, Solana RPC |
| Feed health and latency | `server/src/qhef/qhef.ts` | Already has p95/p99 stage budgets |
| QCI evidence | `server/src/qci/coordinator.ts` | Evidence only, no authority |
| Decision | `server/src/decision/engine.ts` | Single decision or abstain |
| Risk veto | `server/src/risk/gate.ts`, `server/src/risk/exposure.ts` | Fails closed |
| OMS and bundles | `server/src/exec/oms.ts` | Paper only |
| Exact money | `server/src/portfolio/money.ts` | BigInt fixed point, 1e-8 USDT |
| Ledger | `server/src/portfolio/ledger.ts` | Single SQLite writer; PG ports are rehearsal only |
| Protection | `server/src/exec/exitMonitor.ts`, `server/src/risk/exitProtection.ts` | |
| Session state machine | `server/src/ops/sessionContract.ts` | Explicit transition table |
| Learning | `server/src/ditas/reflect.ts`, `server/src/lab/qualification.ts` | Isolated from production decisions |
| Identity | `server/src/security/privy.ts` | Privy only |
| News | `server/src/news/news.ts`, `server/src/providers/googlenews.ts` | RSS via fast-xml-parser |
| Order-flow research | `server/src/market/orderFlowEvidence.ts` | Always abstains |
| Charts (web) | `lightweight-charts` 5.3 | Already integrated |
| Secret scan | `scripts/secret-scan.mjs` (CI) | |
| Dependency audit | `npm audit --audit-level=high` (CI) | |
| Logging | Fastify logger (pino) with redaction, `server/src/index.ts` | |

## 3. Classification key

- **IMPLEMENTED**: an equivalent capability already exists; adopting the repository would duplicate it.
- **CANDIDATE**: worth adding after owner approval; fits the TypeScript runtime or CI without a new service.
- **REFERENCE**: study the design and adapt techniques inside the existing owner.
- **OFFLINE**: Python or native research tool; allowed only as offline research that emits evidence files.
- **BLOCKED**: needs a new hosted service, paid data, owner credentials, or a LIVE path that is locked.

## 4. Catalog (100 entries)

### 4.1 Financial information

| # | Repository | Class | Reason |
| - | --- | --- | --- |
| 1 | OpenBB | OFFLINE | Python. Note: the brief links `openbq-org/OpenBB`; the real repository is `OpenBB-finance/OpenBB` |
| 2 | EdgarTools | OFFLINE | Python. Equity fundamentals are a new market; no stock lane exists yet |
| 3 | fredapi | REFERENCE | FRED is a plain REST API; a small TS provider in `server/src/providers/` is enough (needs a free FRED key) |
| 4 | pandas-datareader | OFFLINE | Python, overlaps 3 |
| 5 | yfinance | OFFLINE | Unofficial scraping; research only, never execution evidence |
| 6 | wbdata | OFFLINE | Python, low trading relevance |
| 7 | GDELT Doc API | REFERENCE | REST; could become a News provider later |
| 8 | Feedparser | IMPLEMENTED | `server/src/providers/googlenews.ts` parses RSS with fast-xml-parser |
| 9 | Tiingo Python | BLOCKED | Paid key |
| 10 | Exchange Calendars | REFERENCE | Needed before any stock/forex lane; port session data to TS, do not run Python |

### 4.2 Multi-market connectivity

| # | Repository | Class | Reason |
| - | --- | --- | --- |
| 11 | CCXT | REFERENCE | Hand-written Binance/Coinbase/Kraken adapters exist; CCXT is large and would duplicate them. Revisit only for venue breadth |
| 12 | Cryptofeed | REFERENCE | Sequence-gap and receipt-timestamp handling for `binanceFuturesMarketTruth.ts` |
| 13 | Alpaca Python | BLOCKED | Listed as pending in `server/src/providers/pending.ts`; needs owner account and entitlement; use the REST API from TS, not the Python SDK |
| 14 | OANDA v20 | BLOCKED | Needs owner account; Frankfurter covers reference FX rates only |
| 15 | IB Async | BLOCKED | Needs a running TWS/Gateway process |
| 16 | Databento Python | BLOCKED | Paid data |
| 17 | Solana Kit | REFERENCE | `server/src/providers/solanaRpc.ts` already reads accounts; adopt only if RPC coverage grows |
| 18 | Helius SDK | BLOCKED | Needs Helius key; plain RPC works today |
| 19 | Jupiter Swap API Client | IMPLEMENTED | Quote evidence in `server/src/providers/solanaQuoteEvidence.ts`; swaps stay locked |
| 20 | DefiLlama Adapters | REFERENCE | TVL methodology |

### 4.3 Multithreading and streaming

| # | Repository | Class | Reason |
| - | --- | --- | --- |
| 21 | Piscina | REFERENCE | No worker threads today. Measure QHEF p99 first; bounded serverless invocations limit its value |
| 22 | ws | IMPLEMENTED | Node 22 global `WebSocket` is used in `binanceFuturesMarketTruth.ts` |
| 23 | uWebSockets.js | REFERENCE | Native binary; no measured need |
| 24 | NATS.js | BLOCKED | Needs a NATS server (new service) |
| 25 | MessagePack | REFERENCE | No measured serialization bottleneck |
| 26 | Protobuf.js | REFERENCE | zod schemas own contracts today |
| 27 | Apache Arrow | OFFLINE | Research tooling |
| 28 | DuckDB | OFFLINE | Native; good for offline backtests on exported data |
| 29 | Fastq | REFERENCE | Existing bounded loops suffice |
| 30 | HdrHistogramJS | IMPLEMENTED | `server/src/qhef/qhef.ts` computes p95/p99 per stage; adopt only if precision is shown to be insufficient |

### 4.4 Execution and position bundles

| # | Repository | Class | Reason |
| - | --- | --- | --- |
| 31 | NautilusTrader | REFERENCE | Reconciliation design for `exec/recovery.ts`; never a second engine |
| 32 | QuantConnect LEAN | REFERENCE | Same |
| 33 | Hummingbot | REFERENCE | Same |
| 34 | QuickFIX | BLOCKED | Live venue connectivity |
| 35 | XState | IMPLEMENTED | Transition tables in `ops/sessionContract.ts`, `exec/incidentContract.ts` |
| 36 | Decimal.js | IMPLEMENTED | `portfolio/money.ts` exact BigInt units; a second number type would split precision rules |
| 37 | node-postgres | IMPLEMENTED | `pg` 8.23.1 already a dependency for the PG rehearsal ports |
| 38 | Jito TS SDK | BLOCKED | Live Solana bundles; `safety/fastBundleRehearsal.ts` models tips for paper only |
| 39 | Hyperliquid Python SDK | BLOCKED | Live venue |
| 40 | Temporal TS SDK | BLOCKED | Needs a Temporal cluster; durable sessions are owned by `ops/durableSession.ts` |

### 4.5 Quantitative intelligence

| # | Repository | Class | Reason |
| - | --- | --- | --- |
| 41 | VectorBT | OFFLINE | `lab/backtest.ts` owns backtests |
| 42 | TA-Lib | OFFLINE | Useful as an independent oracle to cross-check `features/indicators.ts` in fixtures |
| 43 | QuantStats | OFFLINE | Tearsheets from exported fills |
| 44 | ARCH | OFFLINE | Volatility research |
| 45 | Statsmodels | OFFLINE | |
| 46 | Scikit-learn | OFFLINE | Calibration lives in `ditas/calibration.ts` |
| 47 | River | REFERENCE | Online learning ideas |
| 48 | Optuna | OFFLINE | Overfitting controls in `lab/overfitting.ts` must gate any result |
| 49 | Qlib | OFFLINE | |
| 50 | SHAP | OFFLINE | |

### 4.6 Cognitive intelligence

| # | Repository | Class | Reason |
| - | --- | --- | --- |
| 51 | DSPy | OFFLINE | Python |
| 52 | LangGraph | REFERENCE | QCI coordinator already bounds the workflow |
| 53 | TradingAgents | REFERENCE | Debate/critique ideas for `qci/challenge.ts` |
| 54 | Z3 | REFERENCE | WASM build is large; the deterministic risk gate is the verifier. Possible offline proof of policy constraints |
| 55 | MCP TypeScript SDK | REFERENCE | Exposing BrainOS to Claude adds an authenticated surface; needs a security review and read-only scope first |
| 56 | Ollama | BLOCKED | Needs a model host |
| 57 | Outlines | OFFLINE | |
| 58 | Pydantic AI | REFERENCE | zod already validates tool output |
| 59 | Promptfoo | CANDIDATE | Dev-only regression tests for Trader Joe prompts (`server/src/joe/joe.ts`) |
| 60 | Ragas | OFFLINE | Academy retrieval evaluation |

### 4.7 Risk and portfolio

| # | Repository | Class | Reason |
| - | --- | --- | --- |
| 61 | Riskfolio-Lib | OFFLINE | CVaR research; `risk/exposure.ts` owns live limits |
| 62 | PyPortfolioOpt | OFFLINE | |
| 63 | Skfolio | OFFLINE | |
| 64 | CVXPY | OFFLINE | |
| 65 | OR-Tools | OFFLINE | |
| 66 | SciPy | OFFLINE | |
| 67 | Alibi Detect | OFFLINE | |
| 68 | Evidently | OFFLINE | |
| 69 | MAPIE | REFERENCE | Conformal intervals could extend `ditas/calibration.ts` in TS |
| 70 | Token-2022 | REFERENCE | Extension risks (transfer fee, permanent delegate) for the Solana safety checks |

### 4.8 Cybersecurity

| # | Repository | Class | Reason |
| - | --- | --- | --- |
| 71 | Gitleaks | CANDIDATE | Second, independent secret scanner in CI next to `scripts/secret-scan.mjs` |
| 72 | TruffleHog | REFERENCE | Overlaps 71; pick one |
| 73 | Semgrep | CANDIDATE | CI static analysis |
| 74 | OSV-Scanner | CANDIDATE | CI; complements `npm audit` with the OSV database |
| 75 | Trivy | REFERENCE | No containers on Vercel |
| 76 | Cosign | REFERENCE | No published artifacts to sign |
| 77 | Syft | CANDIDATE | SBOM artifact per release commit |
| 78 | OpenBao | BLOCKED | New service; Vercel encrypted env owns secrets |
| 79 | Open Policy Agent | REFERENCE | Policy is code in `risk/policy.ts` |
| 80 | OWASP ASVS | REFERENCE | Map `docs/SECURITY.md` controls to ASVS L2 |

### 4.9 Reliability and testing

| # | Repository | Class | Reason |
| - | --- | --- | --- |
| 81 | OpenTelemetry JS | REFERENCE | Trace ids already flow through `exec/oms.ts` and `exec/fillEvents.ts`; add OTel only with an approved collector |
| 82 | Prometheus | BLOCKED | New service |
| 83 | Grafana | BLOCKED | New service |
| 84 | Pino | IMPLEMENTED | Fastify's logger is pino, with redaction in `server/src/index.ts` |
| 85 | fast-check | CANDIDATE | Highest value: property tests for `portfolio/money.ts`, ledger and fill invariants |
| 86 | Vitest | IMPLEMENTED | |
| 87 | Playwright | IMPLEMENTED | |
| 88 | Testcontainers | IMPLEMENTED | CI runs a PostgreSQL 16 service plus PGlite tests |
| 89 | Toxiproxy | REFERENCE | Needs a proxy process; `exec/crashpoint.ts` already injects faults |
| 90 | Jepsen | REFERENCE | Methodology for the T40 two-writer test still open on Codex #152 |

### 4.10 Atelier V22 interface

| # | Repository | Class | Reason |
| - | --- | --- | --- |
| 91 | Lightweight Charts | IMPLEMENTED | `lightweight-charts` 5.3 |
| 92 | TanStack Table | REFERENCE | `web/src/ui.tsx` owns table sorting |
| 93 | TanStack Virtual | CANDIDATE | Only if a measured list (scanner, orders) exceeds a render budget |
| 94 | TanStack Query | IMPLEMENTED | `web/src/api.ts` (`useApi`, `useStream`) is the canonical data layer |
| 95 | Radix Primitives | REFERENCE | Adopt per-component only for a11y gaps |
| 96 | shadcn/ui | REFERENCE | |
| 97 | Perspective | REFERENCE | |
| 98 | React Grid Layout | REFERENCE | |
| 99 | Zustand | REFERENCE | No shared-state problem measured |
| 100 | axe-core | CANDIDATE | `@axe-core/playwright` in the existing e2e suite |

## 5. Summary counts

| Class | Count |
| --- | --- |
| IMPLEMENTED | 13 |
| CANDIDATE | 8 |
| REFERENCE | 37 |
| OFFLINE | 27 |
| BLOCKED | 15 |

## 6. Recommended first increment (needs owner approval: new dev/CI dependencies)

All four are dev-time or CI-only, add no runtime service, and directly serve the brief's acceptance targets.

1. **fast-check** (dev): property tests for exact money, ledger balance and partial-fill accounting.
   Target: "zero duplicate financial commits" and replay determinism.
2. **@axe-core/playwright** (dev): accessibility assertions on the existing e2e routes.
3. **Gitleaks** and **OSV-Scanner** (CI steps, actions pinned by commit SHA like the existing workflow).
4. **Syft** SBOM uploaded as a CI artifact on the exact commit.

Next after that, without new dependencies: a FRED macro provider (needs a free key the owner must create),
and exchange-session data before any stock or forex lane.

## 7. What this audit does not claim

- No repository listed here is integrated by this change.
- License, maintenance and vulnerability checks are still required per candidate before adoption.
- Latency targets in the brief are not measured current performance; QHEF holds the measured budgets.
- LIVE remains locked.
