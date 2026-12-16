# BrainOS shutdown and offline release evidence

This runbook extends the existing scheduler and release gate. No new order authority, background worker pool, deployment provider or runtime mode was introduced.

## Runtime drain contract

1. SIGTERM/SIGINT irreversibly latch process shutdown. The existing `/api/ready` and its `/api/health/ready` alias immediately reports HTTP 503 without depending on SQLite; `/api/health` is liveness while HTTP is still listening.
2. Reject new non-health requests; Fastify closes ingress and existing SSE streams. Stop scheduling new lanes (including settlement wakes and late scanner results). The canonical OMS rejects entries/approvals while protective exits remain available to existing work.
3. Drain in-flight scheduler lanes and existing HTTP/knowledge ingestion work under a shared monotonic 20-second deadline. Retain the captured fence until completion. Duplicate drain calls share the same in-flight promise. Fence epochs are not reset.
4. Release only the captured generation; checkpoint SQLite WAL with PASSIVE and close the local connection. A busy/incomplete checkpoint retains committed WAL frames, never truncates them forcibly.
5. Exit zero only after successful completion. If the deadline expires or a phase errors, exit nonzero without clean-close claims; the lease expires if not released, and SQLite recovery plus the existing takeover verification fence subsequent execution. The composition-root 30-second hard watchdog is a backstop, not a promise about any hosting platform's grace window.

Never delete the WAL or lease row to force promotion. In-memory calculations are not durable orders. This build uses cooperative asynchronous lanes and synchronous fenced SQLite transactions, not the speculative worker_threads/OMS architecture in the supplied diagrams. No extra worker thread adapter is necessary.

## Runtime readiness and protection

Both readiness URLs use one read-only, no-store health evaluator. HTTP 200 means the
local runtime's role is coherent with the current nonexpired durable lease, the
current generation has a completed protection checkpoint within its configured
cadence, and existing readiness checks pass. A leader's local monitor timestamp
must belong to that completed attempt; standby must observe a different current
lease holder and valid checkpoint. HTTP 503 covers startup without protection
evidence, ambiguous or failed attempts, stale/invalid timestamps, lost ownership,
known integrity incidents and open positions without a canonical protective stop.
The startup grace for ticker/scanner initialization cannot bypass protection.
Liveness remains separate; an intentional owner pause is not process failure.

Online new PAPER entry, approval and session preflight share the current-generation
protection check. The existing monitor still attempts risk-reducing exits if
checkpoint claiming or completion fails; it cannot advertise a fresh healthy
heartbeat without successful durable completion. An ambiguous RUNNING checkpoint
is not automatically replayed or overwritten; normal fenced takeover/recovery
must establish fresh evidence. This is a cooperative scheduler safety invariant,
not proof of separately hosted REFLEX, external exchange acknowledgement or a
production PostgreSQL writer. Offline fixture simulation is still supported.

## P0 regression verification

Run from a clean committed revision with the lockfile installed, Linux/Node >=22.13:

```bash
npm ci
bash scripts/verify-brainos-phases.sh --p0-only
```

The existing CI runs that same command against GitHub's exact tested commit. It now exercises the existing OMS guard, SIGTERM and SIGINT, WAL crash recovery, suspended leader fencing, scanner drain, ingress deadline, protection checkpoint faults, readiness, quantitative and concurrent OMS regressions over three fixed shuffled seeds (13701–13703), with no unexecuted or skipped P0 assertions allowed. The canonical QA evaluator checks exact named assertions and report counters; the P0 wrapper also validates expected file membership, distinct ordered report starts and digests, matching revision and seed manifest. Successful as well as failed runs retain logs in the printed private temp directory; CI uploads them with seven-day retention. Credentials and deployment variables are excluded from the test environment. Each run also emits JUnit XML alongside the JSON used by the existing evidence verifier. A warmed, synthetic single-candle FeatureEngine ingest benchmark requires p99 at most 1 ms and retains measured results; it excludes network, concurrent streams, risk and order latency. These are offline test results, not a cryptographic production attestation.

To independently re-check the saved reports:

```bash
MIA_OFFLINE=1 MIA_AUTH_MODE=passphrase node --import tsx server/src/qa/verify-p0-evidence.ts verify /path/to/logs "$(git rev-parse HEAD)"
```

The full existing G09 emergency test predicate requires the additional exact P0 assertions in the full QA report. The separate three-pass bundle is the CI reliability gate, not an alternative to G01–G14. Missing reports, invalid counters, skipped tests, wrong revision, duplicate pass or digest mismatch block the CI check. Use the existing `npm run qa -w server` for G01–G14 evidence.

## Bounded LIVE promotion — explicitly unavailable

`scripts/promote-live-bounded.sh REPORT_DIR EXPECTED_SHA` is a **non-mutating preflight**. It verifies matching offline P0 evidence then exits nonzero even on success. The existing `core/mode.ts` hard-denies BOUNDED_LIVE: this revision lacks the certified external venue, isolated signer and settlement/reconciliation integration. There is no SHADOW execution-mode enum; shadow research is advisory, while PAPER remains the supported autonomous execution environment under the owner-approved mandate, risk policy, qualification and position/slot limits.

No shell environment owner flag, arbitrary ARM/ROLLBACK_CMD, manifest digest, or successful CI run can grant execution or mutate Vercel settings. Do not substitute 72 hours of offline results for the existing G10 paper soak (at least 30 days and 50 trades) or bypass the other release requirements. A future real LIVE implementation needs a separate reviewed change and authentic deployment/owner authorization, reconciliation, external risk/security certification, and a tested rollback to a supported runtime mode. No real funds or sessions are modified by this preflight.

Refer to [Deployment guide](../DEPLOYMENT_GUIDE.md) for Vercel, [Security](../SECURITY.md) for auth and [existing integration architecture](../engineering/MIA6_BRAINOS_INTEGRATION.md) for canonical execution. The preview/web UI does not acquire trading authorization.

## Phase 06 prospective PAPER observation window

The existing leader's periodic integrity pass (30 minutes) now appends a fenced
audit observation when explicitly opted in with `MIA_PAPER_SOAK_REVISION` set to the
actual lowercase 40-character deployed revision. This label is not an independent
deployment attestation. Use the existing owner-authorized SPOT_PAPER session,
not an operator bypass; its mandate must cover the full observation window
(with start-time sampling slack; e.g. 360 hours). No new scheduler or trade path
is created. A stale protection checkpoint, readiness/integrity failure, control
change, invalid mandate, or failed reconciliation is not healthy evidence.
A missing pass is not backfilled. Do not restart or change the session/revision
to claim a complete window from disjoint samples.

Using the existing encrypted backup and staged restore procedure, evaluate the
isolated snapshot (not the active database):

```bash
MIA_OFFLINE=1 MIA_AUTH_MODE=passphrase node --import tsx server/src/qa/verify-paper-soak.ts \
  /path/to/staged-restore EXPECTED_SHA SESSION_VERSION
```

The verifier rejects an invalid staged snapshot, mismatched persisted opening
mandate, malformed/tampered audit chain, unhealthy observation, changed revision,
session or fence, duplicated checkpoint or gap over 45 minutes. The first and
last healthy observations must span at least 14 days. The verifier also independently reconciles the final restored ledger, fills,
orders, positions and canonical protective stops using the runtime's queries.
The snapshot must retain unpaused raw PAPER control (capture before changing
mode or pausing; a later backup may not qualify). It reports historical
`observationWindowComplete` separately from `evidenceAccepted`, aggregate
`snapshotIntegrity`, `mandateMatched`, `paperControl`, explicit failure reasons
and a reproducible `manifestSha256` over the canonical JSON body. No output file
is written by the CLI; stdout may be retained privately. An incomplete or
inconsistent valid snapshot emits a diagnostic report and exits nonzero; an
unreadable or unsafe snapshot exits nonzero without a report. Exit zero means only
that the sampled window and final snapshot checks passed; the report always
sets `certified:false` and `liveAllowed:false` and leaves full-run decision replay,
latency and external fault drills NOT_CERTIFIED. The digest is not a signature.
Validate actual deployment identity, uninterrupted
operation, external evidence and G01–G14 independently. G10's 30-day/50-trade
requirement is unchanged. Tests with simulated dates are not certification.

## PostgreSQL 16 rehearsal and Phase 07 preflight

CI's existing isolated PostgreSQL 16 service runs:

```bash
npm run test:pg16     # requires MIA_TEST_POSTGRES_URL for the dedicated loopback mia_rehearsal_ci fixture
npm run test:qif-all  # real PG16 rehearsal followed by the full offline phase verification
```

Both require a clean committed revision. The PG runner strips generic provider
and production database variables and requires an actual dedicated PostgreSQL
16 fixture; a missing connection or skipped test fails rather than simulating
success. It retains JSON/JUnit/logs, checks the exact assertion inventory and
CI uploads these reports. It tests the existing rehearsal stores only; no
production PostgreSQL writer, funds, or venue execution is enabled.

The promotion preflight optionally accepts staged Phase 06 evidence:

```bash
bash scripts/promote-live-bounded.sh /path/to/p0-reports EXPECTED_SHA /path/to/staged-restore SESSION_VERSION
```

Even a complete observation window and successful offline P0 result cannot
unlock LIVE. This script always exits nonzero and never deploys or executes
orders. Release readiness and genuine production evidence remain separate.

### Revision-bound engineering artifacts and hosted diagnostics

Both offline P0 and actual isolated PG16 runners reject a tracked or untracked
(non-ignored) worktree change before recording evidence and verify the checkout
again at the end. PG16 now records `pg16-manifest.json` with the tested SHA and
exact report-byte digest; the existing P0 receipt retains all three seeded
reports. The canonical CI's evidence job downloads the two same-run artifacts
and verifies both for GitHub's exact tested revision:

```sh
npm run verify:engineering-evidence -- /path/to/p0/logs /path/to/pg16/logs EXPECTED_SHA
node --import tsx server/src/qa/verify-pg16-evidence.ts verify /path/to/pg16/logs EXPECTED_SHA
```

Successful verification means the provided artifacts match the asserted revision,
digest and required passing assertion inventory. Artifact provenance still
requires a trusted CI source; this is not cryptographic external attestation,
actual external fault injection or operational/PAPER/TESTNET/LIVE certification.
Missing or mismatched artifacts deny the joint result. No production credentials
or signing key belong in this CI job.

The existing authenticated `GET /api/session/paper-soak` shows a bounded
recent observation for the current PAPER session. It is not a release
gate and reports full-window metrics as unavailable until independently verified
through the staged encrypted snapshot process. The receipt remains non-authorizing.

For an explicitly approved deployed host, with the dedicated monitor credential
supplied via the private environment (never argv/browser storage), use:

```sh
npm run verify:post-deploy -- https://<approved-origin> EXPECTED_APP_VERSION EXPECTED_SCHEMA
```

This GET-only diagnostic uses the canonical public health/readiness routes,
checks that owner endpoints deny anonymous access and the signed monitor proof,
and uses the existing nonce/MAC-bound watchdog protocol. It does not authenticate
as owner, query a production database, or send an order. Exit 1 indicates
failed/unavailable sampled checks; exit 2 indicates passing sampled checks but
**BLOCKED** deployment qualification. It cannot verify the deployed Git SHA,
independent Sentinel hosting/delivery, real hosted PostgreSQL runtime, genuine
soak or remote LIVE lock. No successful probe bypasses the canonical release
gates or Vercel startup lock.


For the current intentionally inert Vercel preview only, use the **same**
post-deploy CLI with `--inert HTTPS_ORIGIN EXPECTED_GIT_SHA`. This samples nine
existing API GET paths and validates the declared exact revision, uncacheable 503,
PAPER default and explicit INERT_503/LIVE lock fields. It never sends credentials.
Exit 2 means sampled unsigned gate responses matched, not a secure runtime,
signed watchdog, or independently verified LIVE lock. Protected previews require
approved access; do not disable protection or issue public bypass links to get
a green result. Distinguish the GitHub pull-request synthetic merge SHA used in CI
from the source SHA in the Vercel deployment. Match exact revision/tree identity.
The existing hosted runtime refusal remains unchanged. Dedicated PostgreSQL
reports also require the exact Vitest suite counters (one test file and one
describe suite), not merely plausible/positive counts.
