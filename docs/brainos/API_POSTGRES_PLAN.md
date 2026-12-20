# G3: moving the HTTP API to PostgreSQL

Status: step 1 **done** (2026-12-19): `api/stores.ts`, `api/routeGroups.ts`, `test/api-stores.test.ts`, `test/apiParity.ts`.
Step 2 **in progress**: the emergency actions are done (`POST /api/emergency/:action` pause, cancel-pending, protect and
stop on PostgreSQL, `exec/postgresEmergency.ts`, `test/emergency-paired.test.ts`). Close-all still refuses on PostgreSQL
because it needs the owner step-up check (group D). On PostgreSQL the halt (control flags, session halt, cancelled
approvals) commits first in one transaction; audit, alert and the protection check cannot roll it back, and a damaged
control value, audit chain or session record is reported, not allowed to block the kill switch. `POST /api/control` is moved for
the changes that only reduce risk (pause, kill switch, disabling strategies); a change that raises risk (mode, resume,
clearing the kill switch, re-enabling a strategy) needs the owner step-up and refuses on PostgreSQL with nothing written.
Both stores now use one rule for which changes raise risk (`controlRaisesRisk`). The other owner actions are next. The owner-session check on a PostgreSQL API still reads the SQLite sign-in tables
(group D). Steps 3–7 not started.

## Why

`exec/postgresRuntime.ts` can run the trading engine and scan loop on PostgreSQL, but the HTTP API (144 routes: 102 in
`server/src/api/routes.ts`, 16 DITAS and 26 Quant Academy routes it registers) still reads and writes SQLite. If the engine traded on PostgreSQL, the dashboard would
show stale SQLite numbers, and owner actions (kill switch, approvals, closing positions) would change the wrong store.
Cutover-runbook item 7 (`MIA_FINANCIAL_WRITER=postgres`) cannot be accepted until this is done.

This covers **writes as well as reads**. An owner action that changes trading state must land in the authoritative
store. That is a safety requirement, so the writes come first.

## Approach

1. **One store per process, chosen once.** The composition root builds a `stores` object for the authoritative writer
   (SQLite today). Routes receive it and call through it; no route chooses a store or reads both.
2. **Same domain logic, two stores.** As with the risk gate (`RiskReads`), each domain read becomes a small interface
   with a SQLite implementation (the current code, unchanged) and a PostgreSQL implementation. The shared logic stays in
   one place. SQLite calls are synchronous; the interface is async, and the SQLite side resolves immediately.
3. **Route handlers stay thin.** Parse and validate input, call `stores.<domain>`, map the result to HTTP (CLAUDE.md).
4. **Response shapes do not change.** The web client (`web/src/api.ts`) needs no edits.
5. **One parity harness for every GET route.** A test builds one fixture, imports it into PostgreSQL, starts the app
   once on each store with `app.inject`, calls every GET route on both, and compares the JSON (normalizing only
   timestamps and ages). A route joins the harness when it moves; a route still on SQLite is listed as pending, and the
   test fails if a listed route has no entry.

## Route inventory

| Group | Routes | PostgreSQL code already there | Remaining |
|---|---|---|---|
| **A. Trading-authority writes** (first) | `POST /api/control`, `/api/emergency/:action`, `/api/orders/:id/approve`, `/api/orders/:id/reject`, `/api/positions/:id/close`, `/api/session/paper-spot/run`, `/api/session/paper-spot/close`, `/api/risk/policy`, `/api/lab/strategy/:id/status`, `/api/risk/incidents/:id/ack`, `/api/evidence-integrity/acknowledge`, `/api/bot/allocation` (+ `:requestId/finalize`), `/api/analyze`, `/api/workers/:id/release`, `/api/lab/backtest` | manual close, session open/close, approvals, allocation, policy, analyze, incidents | control and emergency writes on PostgreSQL; strategy status; evidence ack; worker release; backtest results; route wiring for all |
| **B. Money and risk reads** | `GET /api/overview`, `/api/portfolio`, `/api/orders`, `/api/history`, `/api/history.csv`, `/api/calendar`, `/api/risk`, `/api/risk/incidents`, `/api/bot`, `/api/session/preflight`, `/api/session/paper-soak`, `/api/trading/parity`, `/api/evidence-integrity` | account state, marks, reconciliation, preflight, evidence integrity, incidents | dashboard overview, orders/history listings and CSV, calendar, parity, paper-soak views |
| **C. Decision and evidence reads** | `GET /api/decisions`, `/api/decisions/:id`, `/api/consensus/:id`, `/api/journal`, `/api/audit`, `/api/activity`, `/api/choice/*`, `/api/intelligence`, `/api/intelligence/reliability`, `/api/lab`, `/api/lab/strategy/:id/qualification`, `/api/qa`, `/api/qhef`, `/api/sequence`, `/api/sequence/:id`, `/api/joe` (GET/POST), `/api/notifications` (+ read, test) | decision memory, recall, qualification, audit append, journal | the listing and detail reads; Choice, worker reliability, QA, QHEF, Joe and notification stores |
| **D. Owner identity and security** | `/api/auth/*`, `/api/security*`, `/api/settings*`, `/api/wallet*`, `/api/calendar/tz`, `/api/connections` | the Privy owner, MFA, sessions and throttle on PostgreSQL (`security/postgresPrivy*.ts`, live on www.miaai.trade) | decide whether the trading server's owner sessions and settings join the Privy store; wallet addresses and withdrawal previews |
| **E. Market data and caches** (no financial state) | `/api/scanner`, `/api/markets*`, `/api/instrument/:symbol`, `/api/bubbles`, `/api/dex`, `/api/whales`, `/api/fx`, `/api/discover`, `/api/copy`, `/api/news*`, `/api/fabric/*`, `/api/chart/replay`, `/api/latency`, `/api/telemetry/*`, `/api/stream`, `/api/shell`, `/api/health` | mostly in-memory today | only their small SQLite caches (provider usage, news, latency); these may stay in memory or move last |

DITAS routes (`/api/ditas/*`) are in group C. The Quant Academy (`/api/academy/*`, group K) is separate from trading and moves last.

The authoritative list is `server/src/api/routeGroups.ts`: every registered route with its group. On PostgreSQL, a route
not in `POSTGRES_READY_ROUTES` refuses each request with 503 (`ROUTE_NOT_ON_POSTGRES`) in the API plugin's first
request hook, before the owner-session check. A new route that is not listed fails `api-stores.test.ts`.

## Steps

Each step is one reviewed commit: tests, typecheck, build, secret scan, PostgreSQL 16 suite, and an independent
trading-risk review for groups A and B.

1. **Store seam and parity harness.** Add the `stores` object, pass it to `routes`, and add the GET parity harness
   with every route listed as pending. SQLite behaviour is unchanged.
2. **Group A, kill switch first.** Control and emergency writes on PostgreSQL, then the other owner actions, each
   wired through `stores`. Paired tests show the same effect on each store, and that nothing reaches the other store.
3. **Group B.** Money and risk reads, compared by the harness.
4. **Group C.** Decision and evidence reads.
5. **Group D decision (yours).** Whether owner identity on the trading server joins the existing Privy PostgreSQL
   store, then the moves that follow from it.
6. **Group E.** Move or drop the small caches.
7. **Close-out.** The harness has no pending GET routes; a test pins that no route module imports SQLite when the
   writer is PostgreSQL; the runbook's item 6 becomes DONE.

Even after step 7, item 7 stays refused until the rollback copy (or your written waiver), the hosted database
and rehearsal, and your switch decision are in place. The 503 lock on www.miaai.trade and the paper-only rule
are unchanged throughout.
