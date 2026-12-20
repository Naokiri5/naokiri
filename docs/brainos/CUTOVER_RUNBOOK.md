# G3 cutover and rollback runbook: SQLite → PostgreSQL financial writer

**Status: cannot be executed yet.** This runbook fixes the procedure in advance so the switch is rehearsed, not
improvised. The steps marked **NOT IMPLEMENTED** have no code behind them today, and `ops/financialWriter.ts`
still refuses `MIA_FINANCIAL_WRITER=postgres`, per the owner decision of 2026-12-11. Nothing here lifts the 503
runtime gate or the `config.ts` serverless refusal (ADR-INFRA-001), and nothing here touches LIVE: it stays locked
before, during and after the switch.

## 1. What the switch changes

| | Before | After |
|---|---|---|
| Records orders, fills, positions, ledger, audit, decision memory, sessions | SQLite (`exec/oms.ts`) | PostgreSQL (`exec/postgres*.ts`, driven by `exec/postgresEngine.ts`) |
| SQLite file | authoritative writer | frozen, read-only rollback copy (`MIA_SQLITE_ROLE=rollback-read-only`) |
| Number of writers | one | one. Never two, not even for one tick |

The switch moves **records**, not open trades. It is only done with a flat paper book: no open positions, no
pending approvals, no unreconciled orders and the paper session closed. That way no stop-loss has to be handed from
one database to the other mid-flight.

## 2. Non-negotiables

1. Exactly one writer at any moment. If you are unsure which store is writing, stop both and investigate.
2. Never restart the retired MIA trading runtime. Never delete the 500 MB persistent volume or the detached 128 MB
   staging volume. Never delete the frozen SQLite file or the source backup during the rollback window.
3. Backups, keys and connection strings never go into GitHub, chat, command history or logs. Supply them through
   the private process environment only.
4. Preserve the original `MIA_BACKUP_KEY`, `MIA_EVIDENCE_KEY` and the Privy owner identity unchanged.
5. A failed check is a stop, not a warning. Do not raise limits, skip checks or edit stored records to get past one.

## 3. Go / no-go: everything must be true before Phase B

| # | Condition | Evidence | Today |
|---|---|---|---|
| 1 | G0: continuous host chosen and the protection lane measured on it | owner decision + soak notes | **Open** |
| 2 | G1: shared PostgreSQL 16+ provisioned with backups and a least-privilege application role | provider console + restore test | **Open** |
| 3 | G2 ports and paired tests green | `npm test`, `npm run test:pg16` on the exact commit | Done in code |
| 4 | Scan lane reads its inputs from and writes its decision evidence to PostgreSQL | `scan-evidence-paired.test.ts`, `scan-inputs-paired.test.ts`, recall parity in `ditas-recall.test.ts` | **DONE (not wired)**: context inputs, correlated open positions, the scan ledger's settlement cursor and decision history, skipped-signal records, proposal snapshot, consensus and decision (`decision/postgresScanInputs.ts`, `decision/postgresDecision.ts`), driven by the PostgreSQL scan loop `decision/postgresScan.ts` (`scan-loop-paired.test.ts`: same candidates, decisions, skipped-signal records and board as SQLite; no re-decision after restart); the running scanner still calls the SQLite path until the composition root selects PostgreSQL (6) |
| 5 | `storeAuthority` required on entry and approval requests | required type, runtime refusal `STORE_AUTHORITY_REQUIRED`, `entry-settlement-paired.test.ts` | **DONE** |
| 6 | Composition root can select the PostgreSQL engine driver | `postgres-runtime.test.ts` | **PARTIAL**: `exec/postgresRuntime.ts` joins the PostgreSQL engine to the PostgreSQL scan loop and runs it on a timer (no overlapping ticks; drain releases the lease). Not reachable from `main.ts` while (7) refuses. **Not done:** the HTTP API (144 routes) still reads SQLite; on a PostgreSQL API every unmoved route refuses with 503 (`api/stores.ts`, step 1 of the plan); the owner's emergency actions except close-all, and the risk-reducing control-panel changes, are moved (step 2, in progress), so the dashboard would show SQLite while PostgreSQL trades. Those reads must move before (7) can be accepted; plan in `docs/brainos/API_POSTGRES_PLAN.md`. |
| 7 | `MIA_FINANCIAL_WRITER=postgres` accepted only with the checks above | `financialWriter` test | **NOT IMPLEMENTED** (refused) |
| 8 | Phase A rehearsal passed on a copy of the real backup within the last 7 days | rehearsal log, section 4 | Not run |
| 9 | Rollback rehearsed end to end (section 7.1) | rehearsal log | Not run |
| 10 | Owner says "switch" in writing, naming the commit and the window | owner message | **Owner decision** |

## 4. Phase A: rehearsal (repeatable, changes nothing live)

Run on a protected, isolated machine with `MIA_OFFLINE=1`. Use a **new** schema name each time.

1. Take or pick the newest encrypted backup and verify it:
   ```sh
   npm run backup -- verify /protected/source/mia-YYYYMMDDTHHMMSSZ.db.enc
   ```
2. Stage it into a new, empty directory and write the source inventory:
   ```sh
   npm run backup -- stage /protected/source/mia-YYYYMMDDTHHMMSSZ.db.enc /protected/rehearsal-N
   MIA_OFFLINE=1 npm run backup -- inventory /protected/rehearsal-N
   ```
3. Import into PostgreSQL with the migration role (`MIA_POSTGRES_MIGRATION_URL`, never the application role): first
   a dry run, then a persisted isolated schema.
   ```sh
   MIA_OFFLINE=1 npm run backup -- import-postgres /protected/rehearsal-N mia_rehearsal_n --dry-run
   MIA_OFFLINE=1 npm run backup -- import-postgres /protected/rehearsal-N mia_rehearsal_n
   ```
   The importer accepts schema versions 15–18 (current: 18). It refuses an existing schema, checks every table's row
   count and typed row hashes, and stores a receipt in `mia_migration_receipt`. A newer schema version needs an
   importer update first.
4. Run the takeover integrity checks on the imported schema: quick check, schema, audit chain, decision-memory chain,
   ledger reconcile, paper fill evidence, protective stops. All must pass (exit code 0).
   ```sh
   MIA_OFFLINE=1 npm run backup -- integrity-postgres mia_rehearsal_n
   ```
5. Compare the staged SQLite copy with the schema. Every canonical table is compared by row count and by the
   importer's typed digest of every column of every row, so a changed fee or quantity cannot match. A readable
   summary sits beside it: orders by status, open positions, paper cash in exact ledger units, unreconciled orders,
   positions without a stop, active protection incidents, session states, and the last audit and memory hashes.
   Every difference fails the command. It also lists what keeps the book from being switched: positions not
   CLOSED, pending approvals, active orders, active incidents, unreconciled orders, sessions not CLOSED. A rehearsal
   copy may have these; with `--final` they fail the command, which the cutover copy must pass. Run this before
   step 6, which writes run state to the schema.
   ```sh
   MIA_OFFLINE=1 npm run backup -- compare-postgres /protected/rehearsal-N mia_rehearsal_n
   ```
6. Run one offline engine tick on the schema: takeover with its checks, protection, the background lane. It books
   nothing (no decisions are handed over), writes only run state to the rehearsal schema (lease, lane
   checkpoints, the integrity record) and releases its lease. An open position without market data fails
   protection, as it should.
   ```sh
   MIA_OFFLINE=1 npm run backup -- rehearse-engine mia_rehearsal_n
   ```
   All three commands use the migration connection (`MIA_POSTGRES_MIGRATION_URL`, verified TLS) and accept only a
   `mia_rehearsal_*` schema.
7. Record the commit, backup file name, schema name, receipt digest and every check result in the rehearsal log.
   Then drop the rehearsal schema.

## 5. Phase B: the cutover window

Pick a quiet window. Allow at least 2 hours. One person runs it; the owner is reachable throughout.

**B1. Freeze trading on SQLite**
1. Pause new orders (Risk Center, or `POST /api/control` with `pausedNewOrders: true`).
2. Cancel pending approvals.
3. Close every open paper position through the normal exit (Risk Center → Close all, with typed confirmation).
   Only book-priced fills; if a market has no executable book, stop and wait. Never force a ticker fill.
4. Close the paper session (`POST /api/session/paper-spot/close`) and wait until it reports `CLOSED`. It only closes
   once nothing is open, pending, unreconciled or mismatched.
5. Confirm in `/api/ready` and the Risk Center: zero open positions, zero pending approvals, zero unreconciled
   orders, zero open protection incidents.

**B2. Stop the SQLite writer**

6. Stop the SQLite engine and server. Wait at least one engine lease TTL (`MIA_ENGINE_LEASE_TTL_MS`) so no holder
   can still renew.
7. Take the final backup and verify it (`npm run backup -- create`, then `verify`). Record its SHA-256.
8. Record the SHA-256 of the SQLite database file itself. This is the frozen copy's fingerprint.

**B3. Load PostgreSQL**

9. Stage the final backup and import it into the production schema exactly as in Phase A steps 2–3 (dry run first).
   Today the importer and the rehearsal commands only accept a `mia_rehearsal_*` schema; naming the schema the
   runtime will use belongs to go/no-go row 6 (**NOT IMPLEMENTED**).
10. Re-run Phase A steps 4–5 on the production schema, step 5 with `--final` (the copy must be flat and settled). Any difference stops the cutover: go to section 7.1.
11. Set `MIA_POSTGRES_STORAGE_QUOTA_MB` to the database plan's storage limit. Without it the risk gate refuses every
    entry (by design).

**B4. Switch the writer** (**NOT IMPLEMENTED**: requires go/no-go rows 4–7)

12. Set `MIA_SQLITE_ROLE=rollback-read-only` on anything that still mounts the SQLite file. It then opens read-only,
    refuses every write and refuses to start a server or engine against it.
13. Set `MIA_FINANCIAL_WRITER=postgres` and the application database URL on the runtime host, then start exactly one
    engine instance.

**B5. Verify before reopening**

14. First tick: role `LEADER`, takeover integrity `ok`, stored under this engine's fence on PostgreSQL.
15. Protection lane `COMPLETED` on every tick for at least 15 minutes; background integrity refresh stored.
16. `/api/ready` green; the risk gate's storage check reads the quota; the 503 gate stays in force until G7.
17. Open a new paper session, watch the first entries book on PostgreSQL only, and confirm the SQLite file's SHA-256
    is still the one recorded in step 8.
18. Attended PAPER for at least 24 hours (G10 starts here), then unattended 7–14 days.

## 6. Rollback triggers

Roll back if any of these happens during the window or the rollback period:

- a takeover integrity check fails, or the PostgreSQL record counts or hashes differ from the frozen copy;
- the protection lane fails or stalls for more than three cadences with an open position;
- any sign of two writers (two lease holders, writes on the frozen file, a SHA-256 change);
- a ledger, fill or position mismatch that the reconciliation cannot explain;
- the owner asks for it.

## 7. Rollback

### 7.1 Before PostgreSQL has booked anything (clean rollback)

Applies to every failure up to step 17, while PostgreSQL holds only the imported copy.

1. Stop the PostgreSQL engine. Wait one lease TTL.
2. Check the SQLite file's SHA-256 against step 8. If it changed, stop: something wrote to it. Restore from the
   final backup (step 7) instead and investigate.
3. Set `MIA_SQLITE_ROLE=authoritative` and `MIA_FINANCIAL_WRITER=sqlite` (or unset both), then start the SQLite
   server and engine. The takeover integrity checks run again.
4. Keep the PostgreSQL schema untouched as evidence; rename it with a `_failed_YYYYMMDD` suffix, do not drop it.
5. Write down what failed and why before trying again.

### 7.2 After PostgreSQL has booked paper trades

There is **no PostgreSQL → SQLite export** today (**NOT IMPLEMENTED**). Rolling back to the frozen file means the
paper records made on PostgreSQL after the switch are not carried back. So:

1. Pause new orders on PostgreSQL and close every open paper position there through the normal exit, then close the
   session. Do not roll back with open positions: their stops would stop being watched.
2. Stop the PostgreSQL engine; take a PostgreSQL backup of the schema and keep it.
3. Follow 7.1 from step 2. The paper history after the switch stays in the PostgreSQL backup as evidence.
4. Before relying on this path, build and test a reverse export, or accept in writing that post-switch paper history
   lives only in PostgreSQL.

## 8. End of the rollback window

Keep the frozen SQLite file, the final backup and the source volumes for at least the full G10 soak. Retiring any of
them is G11 and needs verified backups, reconciliation, cutover evidence and the owner's explicit approval. Until
then, delete nothing.

## 9. Open work this runbook depends on

- Composition-root selection of the PostgreSQL engine and an authorized `MIA_FINANCIAL_WRITER=postgres` (6, 7).
- A PostgreSQL → SQLite reverse export, or the owner's written acceptance of 7.2 step 4.
- G0 host and G1 database (1, 2), then G4–G10 as listed in `DRAFT_RECOVERY_REGISTRY.md`.
