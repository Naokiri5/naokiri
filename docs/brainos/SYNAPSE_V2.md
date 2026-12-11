# SYNAPSE V2 and LEVIATHAN: status

Status as of 2026-12-05. SYNAPSE V2 extends the existing NEXUS fabric (`server/src/fabric/`). It does not add a
second bus. PAPER only. LIVE stays locked. Every engine below is evidence, except the risk gate (sole approver) and
the paper OMS (sole executor).

## Infrastructure decision

The proposal suggested Cloudflare Queues. ADR-INFRA-001 approves Vercel for application runtime, with Cloudflare for
DNS only, so the durable transport will be **Vercel Queues / Workflows on the Vercel Daemon host chosen for G0**. Until
then the dispatcher is in-process, with a pluggable dedupe store so a durable PostgreSQL implementation (G6) can be
injected without changing consumers.

## What exists in this slice

| Component | File | State |
|---|---|---|
| 12 typed signals mapped to catalogued topics | `fabric/signals.ts`, `fabric/catalog.ts` (+7 topics) | Implemented, tested |
| Engine registry (receives / action / produces / authority) with graph validation | `fabric/signals.ts` | Implemented, tested |
| One decision arbiter: only `risk:gate` produces TRADE_APPROVED; only `exec:oms` reserves, fills, changes position risk and closes | `validateEngineGraph` | Enforced in tests |
| Unique event IDs, idempotent consumers, pluggable durable dedupe store | `fabric/dispatcher.ts` | Implemented, tested; in-memory store only |
| Source sequences: duplicate / out-of-order dropped, gaps held open until a snapshot resync | `fabric/sequence.ts` | Implemented, tested |
| Causation depth and loop limits | `fabric/dispatcher.ts` | Implemented, tested |
| Bounded prioritised queue with backpressure; financial (NEVER_COALESCE) and DURABLE events never evicted | `fabric/dispatcher.ts` | Implemented, tested |
| Failing consumer: retry, dead-letter, `onWorkerFailed` hook, other consumers still served | `fabric/dispatcher.ts` | Implemented, tested |
| Source Registry: adapter, auth, observed connectivity, freshness, latency, counters, rate budget, fallbacks, provenance, sequence anomalies | `fabric/sourceRegistry.ts` | Implemented, tested |
| Fail closed: an unresolved sequence gap on a venue denies new entries on that venue | `risk/gate.ts` → `entrySourceBlockers` | Implemented, tested (exits unaffected) |
| Owner view | `GET /api/fabric/synapse` (owner session) | Implemented, tested |

## Not done yet (honest gaps)

- **Producers are not wired to the dispatcher.** Existing owners still publish on `core/bus.ts`. The route reports
  `dispatcher: NOT_WIRED`. Next: publish ticker, large-print and degraded-source events through the dispatcher with
  venue sequence numbers (Binance aggregated-trade IDs, futures depth update IDs).
- **Preconditions before wiring a real feed** (from the trading-risk review): persist open gaps and checkpoints in
  PostgreSQL so a restart cannot forget them; give each entry-critical stream a snapshot-resync owner; bind
  `payload.providerId` to the producer by capability rather than a self-declared `source`; add a test that a gap
  opening between decision and OMS approval yields `LAST_MOMENT_RISK_DENY`, and one proving stops and exits still fill
  while a gap is open (code review confirms exits never call `evaluateRisk`). Today gaps block only the affected
  instrument's own stream, venue sequences are refused on non-market topics, a resync never moves backwards, and the
  tracker refuses new streams instead of growing without bound.
- **Provider connectivity is not verified for the new sources.** Yellowstone gRPC, Jupiter and Hyperliquid have no
  adapter and show `MISSING`. Implemented adapters show `UNVERIFIED` until they succeed in the running process. No
  source is reported connected from documentation.
- **LEVIATHAN** (wallet discovery, reputation, smart-money tracker, confluence, manipulation detector, copy-signal
  evaluator, exit intelligence, whale memory) is registered as eight PLANNED evidence engines that produce nothing.
  Wallet-level work needs an on-chain stream (Yellowstone or RPC) and the G0 host. CEX large prints remain
  exchange-reported trades, never invented wallet fills. PR #109 (WIN whale intelligence, R-12) is the recovery source.
- Durable dedupe and checkpoints (G6), FAST/DEEP whale evidence, fault injection, replay and the 14-day PAPER soak
  follow the G0–G10 order in `DRAFT_RECOVERY_REGISTRY.md`.

## Signals

| Signal | Topic | Producer | Catalog status |
|---|---|---|---|
| MARKET_UPDATED | market.ticker.updated.v1 | market:fabric | ACTIVE_BEST_EFFORT |
| LIQUIDITY_CHANGED | market.liquidity.changed.v1 | market:fabric | STATE_EXISTS_NO_EVENT |
| WHALE_TRADE_DETECTED | whale.trade.detected.v1 | whales:prints | ACTIVE_BEST_EFFORT |
| REGIME_CHANGED | market.regime.changed.v1 | regime:regime | STATE_EXISTS_NO_EVENT |
| OPPORTUNITY_DETECTED | strategy.signal.proposed.v1 | market:scanner | ACTIVE_BEST_EFFORT |
| DATA_SOURCE_FAILED | market.source.degraded.v1 | market:quality | ACTIVE_BEST_EFFORT |
| WORKER_FAILED | ops.worker.failed.v1 | workers:runtime | STATE_EXISTS_NO_EVENT |
| TRADE_APPROVED | risk.evaluated.v1 | risk:gate (sole arbiter) | STATE_EXISTS_NO_EVENT |
| CAPITAL_RESERVED | capital.reserved.v1 | exec:oms | STATE_EXISTS_NO_EVENT |
| ORDER_FILLED | fill.recorded.v1 | exec:oms | ACTIVE_DURABLE |
| POSITION_RISK_CHANGED | position.risk.changed.v1 | exec:oms | STATE_EXISTS_NO_EVENT |
| TRADE_CLOSED | trade.closed.v1 | exec:oms | ACTIVE_BEST_EFFORT |
