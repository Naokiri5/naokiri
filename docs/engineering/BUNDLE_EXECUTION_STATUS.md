# BrainOS Unified Bundle Execution Protocol (UBEP)

**Release HOLD — PAPER only.** This increment extends the existing OMS and
risk gate; it adds no signing, submission endpoint, wallet authority, new
scheduler, parallel capital ledger, or real-money capability. The canonical
Vercel serverless startup lock and Privy/Cloudflare constraints are unchanged.

## Architecture and runtime boundary

- `choice/bundlePlanner.ts`: explicit bounded 2–5-leg PAPER spot intent,
  ordered intent hash, stable retry identity and conservative exact-unit caps.
  This is a plan, not a risk certificate. Independent scanner results do not
  automatically constitute a common thesis.
- `exec/oms.ts:submitPaperBundle`: actual write-capable internal PAPER path,
  using the same private entry implementation as `submitEntry`. Load canonical
  persisted scanner decisions; reject stale, manual, superseded, duplicate,
  unsupported or approval-only reports. Establish a single bundle loss cap
  bounded by current per-trade and remaining portfolio risk, distribute equal
  caps conservatively, and re-run the canonical gate for each distinct instrument.
  Require current exit depth, exact actual cost and modeled-risk caps, fresh
  quotes/books/decision/session/lease at commit. All legs, stops, cash debits,
  fills and audit evidence commit under one SQLite IMMEDIATE lock or roll back.
  Publish notifications only after the actual outer commit.
- Schema 18: immutable, linked PAPER receipts with exact eight-decimal units.
  Retry returns the same receipt, even after an acknowledgement is lost or the
  database reopens. A changed intent or inconsistent canonical order, position,
  fill or debit evidence fails closed. The existing unique candidate order IDs
  also prohibit reuse across different bundles and single orders. This is an
  immediate PAPER reservation/settlement, not a long-lived external-order hold.
- No automatic grouping or new HTTP/LLM entry point. The current scanner emits
  individually qualified decisions, not shared thesis bundles; its single-order
  execution remains unchanged. A qualified explicit bundle producer must be
  integrated before autonomous multi-leg execution is activated.
- REFLEX remains the existing independently scheduled protection lane. Bundle
  exits are ordinary OMS exits: executable depth, exact remaining quantity,
  atomic stop updates, reconciliation and persistent protection incidents.
- `safety/fastBundleRehearsal.ts` and normalized
  `providers/solanaQuoteEvidence.ts`: offline quote/slot/expiry and mint/FLIN
  proof checks, min-output round-trip bounds, exact lamport cost and simulation
  assertions; Jito independent signature/finality/order/account reconciliation.
  Reuse `safety/flinProof.ts` for the incumbent FLIN evaluator. Runtime Raydium
  indicative cost evidence is added to FLIN, but candidate quarantine is unchanged.
- `lab/deepBundleRehearsal.ts` and existing `choice/dpbm.ts`: isolated linear
  same-symbol futures stress calculation, combined book consumption, stressed
  margin tiers, collateral and funding/fee buffers, exact reduce-only ceiling
  from reconciled receipts, cost-adjusted breakeven and stricter DPBM validation.
  Research only; not a futures execution or liquidation engine.
- `lab/eventReplay.ts`: reuses causal book replay for fixed bundle cohorts,
  shared liquidity, costs, explicit partial/unresolved outcomes and matched-only
  implementation-shortfall comparison. Synthetic tapes are not historical
  market proof or profitability evidence.
- PostgreSQL import supports schema 18, including populated bundle receipt/leg
  data with reconciled exact values and immutability constraints. This is an
  isolated migration rehearsal; the active shared asynchronous financial writer,
  persistent external-order reservations, and hosted runtime are not yet ported.

## Traceability to the 30 requirements

Legend: **PAPER** = code path with local transaction/integration evidence;
**Existing** = reuse of canonical controls (not new production certification);
**Rehearsal** = offline executable calculation or fixture replay only;
**Partial** = remaining production or activation work.

| # | Requirement | State / owner |
|---|---|---|
| 1 | Unified intent | PAPER: explicit intent and persisted immutable receipt; real thesis producer pending. |
| 2 | Combined leg risk | PAPER: current risk cap, exact modeled loss sum, sequential canonical risk checks. |
| 3 | Avoid double spending | PAPER: atomic single-writer lock; PG import rehearsal; asynchronous PG reservations pending. |
| 4 | Correlated exposure | Existing: risk/exposure and correlation; unknown conservative. |
| 5 | Session loss budget | Partial: existing session capital ceiling and loss breakers; independent session loss-debit policy not implemented. |
| 6 | Jito bundle adapter | Rehearsal: independent finality reconciliation; authenticated submission adapter absent. |
| 7 | Sellability | Rehearsal: mint/FLIN proof and exact simulated sell route; actual live sellability certification pending. |
| 8 | Fresh quotes | PAPER: entry and precommit freshness; Rehearsal: Jupiter quote slot/expiry and minimum-output. |
| 9 | All-in costs | Rehearsal: FAST atomic costs, DEEP fee/funding stress; indicative FLIN cost not all-in. |
| 10 | MEV risk | Rehearsal: simulation assertions and independently checked Jito ordering/effects; no protected transport qualification. |
| 11 | Idempotency | PAPER: deterministic bundle ID, immutable bound intent and canonical candidate-order uniqueness. |
| 12 | Order lifecycle | PAPER: atomic full entry settlement, existing order statuses and exit tracking; asynchronous venue lifecycle pending. |
| 13 | Unknown outcome | PAPER: retry persisted receipt; existing uncertain-order quarantine; FAST reconciliation cannot authorize replacement. |
| 14 | Partial execution | Existing: canonical partial exits and atomic remaining protection; replay models partials; asynchronous venue fills pending. |
| 15 | Route quality | Partial: replay cost and depth, FAST same-size route evidence; actual competitive route selector pending. |
| 16 | Risk sizing | PAPER: additional cost/loss ceilings only reduce canonical sizing and exact lot-step floor. |
| 17 | Futures margin | Rehearsal: same-symbol isolated linear stress, maintenance and buffers; not a venue-specific liquidation oracle. |
| 18 | Drawdown breakers | Existing: daily/weekly/portfolio; session-specific loss debit pending. |
| 19 | Abnormal conditions | Existing: fresh data, spread, quality, depth, provider breakers; additional market-regime stress rules pending. |
| 20 | Cooldown | Existing: persisted post-close/stop cooldown; DPBM rejects adverse reentry. |
| 21 | Independent REFLEX | Existing: independent protective lane; qualified hosted cadence not proven. |
| 22 | Staged exits | Existing: canonical quantity-aware targets and protective stop updates. |
| 23 | Cost-adjusted breakeven | Rehearsal: DEEP settled unique receipts, funding and remaining costs. |
| 24 | Gaps / missing liquidity | Existing: no fictional fills and protection incidents; rehearsal stress and replay. |
| 25 | Reduce-only | Existing: spot remaining quantity; Rehearsal: exact futures pending/settled sizing. |
| 26 | Execution metrics | Rehearsal: causal decision/arrival/fill shortfall, fee and latency; existing canonical fill evidence retained. |
| 27 | Attribution | Rehearsal: market movement vs execution costs; adaptive REFLECT integration pending. |
| 28 | Reentry | Existing: DPBM fresh trigger and requalification; stricter evidence validity; no automatic recovery upsizing. |
| 29 | Durable persistence | PAPER: SQLite WAL receipts/canonical links, imported PG data; shared async financial writer and venue reconciliation pending. |
| 30 | Measurable improvement | Rehearsal: deterministic matched-tape cohort comparison; real market tapes and 7–14-day PAPER soak pending. |

## Verification and remaining release gates

Run the atomic PAPER, FAST, DEEP, replay, security and migration tests,
then the complete repository suite, typecheck, build, infrastructure and
secret/dependency checks. Verify CI at the published SHA. No synthetic cohort
qualifies a real strategy. No runtime changes may be promoted until hosted
shared transactional financial storage, durable independent protection,
approved explicit thesis producer, authentic historical and forward evidence,
provider/venue qualification, domain/identity verification and real elapsed
PAPER soak pass. LIVE remains hard locked.
