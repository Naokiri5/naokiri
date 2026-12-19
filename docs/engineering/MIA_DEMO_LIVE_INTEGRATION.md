# MIA 5.x — Demo / Live parity integration record

**Baseline:** `main@6476391f4d7e8f8884c76ac4e31bb3779c444d77` (2026-11-21)
**Branch:** `codex/mia-unified-demo-live-parity-20261121`
**Scope:** Additive contracts, identification manifest, owner-authenticated readiness view, tests and master prompt. **No real-money trading, signer, credential, schema migration or deployment.**

## Canonical ownership (do not duplicate)

| Responsibility | Sole current owner | Integration rule |
|---|---|---|
| Market data and quality | `server/src/market/{fabric,quality,store}.ts` | Reuse and extend; no second ticker/cache authority |
| Indicator calculations | `server/src/features/indicators.ts` | Workers interpret canonical features |
| QCI and decision | `server/src/qci/`, `server/src/decision/engine.ts` | No new decision engine |
| Risk and policy | `server/src/risk/{gate,policy}.ts` | **Both modes** must call canonical `evaluateRisk()` |
| Runtime mode | `server/src/core/mode.ts` | Alias types, never define a second mode authority |
| Paper OMS and exits | `server/src/exec/oms.ts` | No change to financial state or order paths in this PR |
| Accounting | `server/src/portfolio/ledger.ts` | Keep `paper-bot` separate from future live accounts |
| Evidence/release | `server/src/qa/gates.ts` | G01–G14 remains the only release-gate authority |

## Files introduced

- `server/src/ops/featureIdentification.ts`: commit-scoped snapshot of 28 known features with source location, original PR candidate, owner and action. Existing status is *source ownership*, not live capability certification.
- `server/src/exec/demoLiveParity.ts`: dependency-injected, **not yet connected to the running OMS**, fail-closed orchestration contract. Canonical `Mode` and `DecisionState` are imported rather than redefined. Ports explicitly require the existing risk authority, mode, G01–G14 release evidence and durable reservation before a future certified venue can be used. Risk quantity and notional are rechecked after reservation.
- `GET /api/trading/parity`: working **authenticated read-only** view backed by `getControl()`, `currentPolicy()` and `releaseGates()`. Reports paper mode and exactly why LIVE is not executable, including failed gates. Never activates a mode or places orders.
- `server/test/demoLiveParity.test.ts`: synthetic ports only; tests idempotency, risk rerun, release evidence, unknown outcomes and emergency lock.
- `server/test/api.test.ts`: authenticated status-route checks.
- `docs/engineering/MIA_UNIFIED_DEMO_LIVE_MASTER_PROMPT.md`: full implementation plan and 100-point **verification inventory** (not 100 verified bugs).

## Open PR stack reconciliation (review in this order; do not bulk merge)

| PR | Topic | Branch / state at audit | Next step |
|---|---|---|---|
| #41 | NEXUS versioned event contract | Stacked on older base | Compare types and topic IDs; do **not** create a competing event envelope |
| #43 | Durable outbox for DITAS outcomes only | Stacked on Telegram base | Rebase after dependency review; do not assume order/fill outbox exists |
| #92 | PAPER/TESTNET/LIVE environment sketch | Draft, stacked on #91 | Adapt **TESTNET preflight** separately; it is not an order-placement adapter |
| #97 | Readiness witness + pure venue order reducer | Draft, stacked on #95 | Prefer `venueOrderState.ts` when later building persistent order lifecycle; reconcile read-only route rather than duplicate it |
| #98 | Big live-order stack | Non-mergeable versus current main | Split into reviewable, dependency-scoped PRs |
| #103 | Privy owner login | Draft versus main | Authenticate/authorize separately from a financial signer; do not tie wallet login to real-money trading |

The stacked PRs are **not merged by this PR**; this avoids pulling unrelated changes across older merge bases. The integration manifest identifies candidates, not production implementations. Review their source and tests before any future cherry-pick.

## Invariants and limitations

1. Current demo execution continues through the original `bot/bot.ts → exec/oms.ts → risk/gate.ts → portfolio/ledger.ts` path. This change does **not** replace the OMS or alter financial writes.
2. The guarded TypeScript `routeEntry()` is **prototype-level** until adapters are wired to an atomic persisted reservation and real broker reconciliation. A LIVE-only reservation journal now exists as groundwork but is not connected to it. Do not call it from the bot without the remaining work.
3. `LIVE` and `BOUNDED_LIVE` remain **locked**. A TypeScript interface is not a certified signer, external protective stop or executable brokerage connection.
4. Never blindly retry a live venue call with an unknown outcome; reconcile against its stable client order ID first.
5. Keep every live financial record explicitly scoped by environment and account; the new intent journal does not scope or reconcile canonical orders, fills, positions, balances or ledger entries.
6. Any change to financial state requires CI green, crash injection, restore/recovery, browser checks, owner-authorized release, security review and independent venue testing.
7. A READY frontend or test-runner does not mean the long-running Fastify bot is deployed. MIA needs persistent backend compute and backed-up storage.

## Verification

Run against the complete repository:

```bash
npm ci
npm run scan:secrets
npm audit --audit-level=high
npm run typecheck
npm run build
npm test -w server
npm test -w web
npm run test:e2e
```

Offline standalone parity-package compile/tests passed before the import, but **that does not certify the full repository or external exchange integration**. Review the PR's GitHub Actions outcome.

## Next safe coding milestone

Before any execution wiring, implement and independently review authenticated Binance lookup by stable client order ID, crash/restart reconciliation, exchange-native protection, account/balance and fill/fee reconciliation, and an external isolated signer/firewall. Then adapt the existing OMS through an account/environment-scoped order reducer without changing PAPER fills, stops or ledger results. TESTNET protocol testing requires separate authorization and must not place orders under the current development constraint. Enable real-money trading only after G01–G14, independent review, owner reauthorization, native protection and recoverable financial accounting.

## Binance Spot foundation on the review branch

The review branch adds `server/src/exec/binanceSpot.ts` for strict parsing of Binance `PRICE_FILTER`, `LOT_SIZE`, `MARKET_LOT_SIZE`, `MIN_NOTIONAL` and `NOTIONAL` data, plus exact decimal quantity-step and reference-notional checks. Existing `exchangeInfo()` keeps its prior paper market-catalog contract; `exchangeInfoForSpotPreflight()` isolates strict metadata and reports rejected symbols individually so one unsupported filter cannot discard valid symbols. Disabled zero-valued PRICE_FILTER components are retained. The MARKET_LOT_SIZE parser accepts a zero minimum quantity but requires positive maximum and step values because those filters have no documented disable-by-zero rule. A successful local check is provisional and still requires authoritative venue validation.

`BinanceSpotTradeSigner` is a trade-scoped **interface only** for one LIVE Spot market-order request. No signer, secret/key support, signature generation, private endpoint, order transport or runtime instance exists. Migration v6 and `server/src/exec/liveIntentStore.ts` add a LIVE-only, account-scoped reservation record with a stable client order ID, mismatched-intent collision rejection, UNKNOWN/SUBMITTING recovery states, Binance canceled/expired states, and idempotent repeats of identical terminal state/order-ID reports. Conflicting venue order IDs and terminal rewrites fail closed. The store is intentionally not wired to `routeEntry`, paper execution or any venue.

The foundation tests use synthetic metadata and local SQLite. G07 and G12 remain blocked.

## Read-only Binance recovery inspection

`GET /api/trading/parity` requires a session. `validSession()` checks expiry without binding the
owner to any Binance account. The route passes null to `oms.inspectBinanceRecovery` and always
returns `live.recovery.status = "UNAVAILABLE"` without a journal query or counts. Request fields
cannot supply scope. No account discovery, cross-account totals or authorization changes.

Internal callers must already have authority for one exact LIVE account and an open database.
Only offline fixtures supply that scope today. One grouped SELECT reads all local statuses.
Missing scope, the paper account, unknown statuses and read failures yield UNAVAILABLE without
counts. Every result includes `canSubmit: false` and `financialReconciliationVerified: false`.
EMPTY means zero matching local rows. It never grants clearance or establishes settlement.
Every nonempty snapshot requires review.

| Local status | Bucket | Required interpretation |
| --- | --- | --- |
| RESERVED | reserved | Keep the original reservation and client ID. Never dispatch on restart. |
| SUBMITTING, UNKNOWN | uncertain | Acceptance is unknown. Never retry or infer rejection. |
| ACKNOWLEDGED, PARTIALLY_FILLED | open | Exposure and protection need independent verification. |
| FILLED, REJECTED, CANCELED, EXPIRED, EXPIRED_IN_MATCH | terminalUnverified | Terminal order state does not prove settlement or zero exposure. |

Inspection never advances state, submits, repairs or authorizes. It runs outside paper entry,
monitoring, lease takeover and release gates. Repeated reads after restart reclassify persisted
rows without changing them. This snapshot cannot validate payloads or establish venue truth.

Future reconciliation must match account, symbol, original client ID and any known venue ID.
Conflicts or missing evidence stay unresolved. Deduplicate overlapping stream and trade records
by account, symbol and trade ID. Verify quantities, fees by asset, balances, protection and
atomic ledger effects before separately recording settlement. See Binance [order queries](https://github.com/binance/binance-spot-api-docs/blob/master/rest-api.md#query-order-user_data)
and [execution reports](https://github.com/binance/binance-spot-api-docs/blob/master/user-data-stream.md#order-update).
