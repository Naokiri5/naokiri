# Project ONE ORIGIN — Phase A reconciliation manifest

Snapshot taken 2026-12-03 from GitHub, the Vercel team `mia-a3d2` and Vercel's domain checks.
This document changes nothing. It records what exists, so later phases can start from facts.
Status labels: **VERIFIED** (observed directly), **PARTIAL**, **BLOCKED**, **UNVERIFIED**.

Reference points:

| Ref | Commit | Meaning |
|---|---|---|
| `main` | `a39ddaa` | Default branch (merge of #115) |
| PR #140 `naokiri/jolly-wozniak-8q7ial` | `94dd29e` | Consolidated integration branch |
| Production deploy source `codex/miaai-domain-wallet` | `ea8a2ec` | Already an ancestor of #140 |

## 1. Infrastructure inventory

| Component | State | Status |
|---|---|---|
| Vercel `miaai` (`prj_YnPV…`) | Vite; latest deployment READY. Domains: `www.miaai.trade`, `miaai.trade`, `miaai-mocha.vercel.app` and a branch alias for `codex/miaai-domain-wallet`. SSO protection covers everything except custom domains. | VERIFIED |
| Vercel `naokiri` (`prj_qwfR…`) | Vite duplicate frontend; latest deployment BLOCKED (ignored build) | VERIFIED |
| Vercel `naokiri-server` (`prj_eVe9…`) | Fastify; latest deployment CANCELED | VERIFIED |
| `www.miaai.trade` DNS | Cloudflare nameservers `jill`/`sterling`. CNAME `5jifdlfl.up.railway.app`. Vercel reports misconfigured. | VERIFIED |
| `miaai.trade` (apex) DNS | No A or CNAME values seen by Vercel; misconfigured | VERIFIED |
| Vercel-recommended targets | www CNAME `e0ddf2ba72653c14.vercel-dns-017.com`; apex A `216.198.79.1`, `64.29.17.1` | VERIFIED 2026-12-03, re-check before the change |
| Cloudflare Worker `naokiri` Git builds | Owner disconnected it in the dashboard on 2026-12-03; no push since to confirm | PARTIAL |
| Cloudflare Pages project `naokiri` | Check succeeds on every push | VERIFIED; out of scope until Phase L |
| Cloudflare zone records, rules, Workers | Account `8867ccd07fb7f14ef0a32c83f5dc48b1`, zone `2712f70e9939f17269c107679862cc6e` (`miaai.trade`). Zone, DNS-record, DNS-export and SSL-setting reads all return HTTP 403: the connector lacks Zone Read and DNS Read. | BLOCKED |
| Old host project `mia-privy-preview` | Service `mia-web-api` still owns custom domain `www.miaai.trade` (port 8787). No deployment is running (last one removed 2026-12-03 09:31 UTC). The destructive staged patch (14:45 UTC: delete service, unmount `/data`) was **discarded** on owner authorization (Operation PHOENIX); service and mount verified `live` afterwards. | VERIFIED |
| Volume `mia-persistent-data` (500 MB, iad) | Contents per the service's own inventory log (2026-12-03 03:36 UTC): `mia.db` 362,094,592 B, `mia.db-wal` 4,378,624 B, `mia.db-shm`, `evidence.key`, and `/data/backups` (one 569 KB snapshot from 2026-11-22, one 76,951,257 B file, small files). No Railway backups; manual backup refused (not a Pro workspace). | VERIFIED (inventory only) |
| Existing encrypted export | Deployment `1b769f62` logged `MIA_MIGRATION_EXPORT verified schema=6 encrypted_bytes=104772821` at 2026-12-03 03:33 UTC. Private Vercel Blob store `miaai-migration-backups` (`store_uZDh1Aw2MLAFlgi2`, iad1) holds 1 object of exactly 104,772,821 B. Since then the service only ran an inventory-only server, so nothing has written to the database. The export script is not in git, and its decryption key was not found in the repo or in any Vercel project. | PARTIAL: restore not proven until the key is located and a restore rehearsal passes |
| Operation PHOENIX recovery (2026-12-03) | Temporary Railway function `mia-recovery-exporter` (no MIA code, no credentials, read-only on `/data`) archived the whole volume: 15 files, `mia-recovery-v1` format (gzip, AES-256-GCM, key wrapped with RSA-4096 OAEP-SHA256, public key fingerprint `6a1249152032a7ff`). Ciphertext 187,056,551 B, SHA-256 `21b99543be275acb945327a612714cae84e9bb1674e57aad7e305921620c77ed`. A Vercel Sandbox on project `miaai` copied it and `meta.json` into the private Vercel Drive `mia-recovery` (`drive_9Ay2elBagRGHCuHozLusBJeysvOD`, iad1); the hash on the Drive matches the exporter's. The owner holds the private key off-repo. The exporter service and its temporary domain were deleted, the sandbox was stopped, and the volume was re-mounted on `mia-web-api` at `/data`. The re-mount redeployed `mia-web-api`'s inventory-only server (no trading runtime), as it ran 03:36–09:31 UTC. Decryption, `integrity_check`, schema and row counts have not yet been run on this archive. | PARTIAL: ciphertext verified; restore rehearsal pending |
| Project `mia-guardian-paper-staging` | No services; unmounted volume `guardian-paper-data` (128 MB), no backups | VERIFIED |
| Privy production app and allowed origins | No access from this session | UNVERIFIED |
| Public HTTPS check of `www.miaai.trade` | The session's network blocks the host | BLOCKED |

## 2. Component manifest (as on PR #140)

| Component | Existing implementation | Depends on | Destination | Test status |
|---|---|---|---|---|
| API runtime gate | `web/vercel.json` rewrites `/api/*` to `web/api/runtime-gate.mjs` (503) | — | Keep until the Phase H blockers are proven | `scripts/vercel-config.test.mjs`, `server/test/vercel-static-csp.test.ts` |
| Ignored-build guard | `scripts/vercel-ignore-build.sh` (only `miaai` builds) | Vercel project names | Keep | `scripts/vercel-ignore-build.test.mjs` |
| Infrastructure policy | `scripts/check-infrastructure-policy.mjs` | ADR-INFRA-001 | Keep | `npm run verify:infrastructure` |
| Privy login | `server/src/security/privy.ts`, `privyToken.ts`, `web/src/privy/*` | Privy app config, `MIA_PRIVY_*` env | Vercel `miaai` once the API is live | `server/test/privy-wallet-login.test.ts`, `e2e/privy-wallet.spec.ts` (mocked; doesn't certify real Privy) |
| Privy sessions on PostgreSQL | `server/src/security/postgresPrivySessions.ts` | Durable PostgreSQL | Phase G/H | `server/test/postgres-privy-sessions.test.ts` |
| PostgreSQL write path | `server/src/exec/postgres{Unit,Settlement,Incidents}.ts`, `portfolio/postgres{Allocation,Marks,Reconciliation}.ts`, `risk/postgresPolicy.ts` | Provisioned PostgreSQL (owner authorization) | Phase H | `postgres-distributed.test.ts`, `npm run test:pg16` (synthetic) |
| Migration tooling | `server/src/ops/postgresMigration.ts`, `postgresMigrationCli.ts` | Verified source backup | Phase G | `postgres-migration.test.ts`, `postgres-migration-dryrun.test.ts` |
| Fencing and session recovery | `server/src/ops/postgresLease.ts`, `postgresDurableSession.ts`, `postgresLaneCheckpoint.ts`, `durableSession.ts` | PostgreSQL, durable scheduler | Phase H | `postgres-distributed.test.ts`, `worker-lane-scheduler.test.ts` |
| Independent supervision | `infra/sentinel-worker/index.mts` | Cloudflare deployment + alert route | Phase H (hosting and alert delivery unverified) | UNVERIFIED in production |
| Landing page | `web/src/Landing.tsx` | Brand assets | Phase F; reconcile with #138 and #79 | e2e on #140 |
| Dashboard pages | `web/src/pages/*` (Overview, AutopilotSession, Trading, Markets, Account, Joe…) | Live API | Phase F | e2e on #140 |

## 3. Pull request reconciliation

Method: each open PR's head is compared with PR #140 by ancestry (`git merge-base --is-ancestor`),
by patch identity (`git cherry`), and, for small PRs, by whether their test names exist on #140.
Re-run before acting; branches move.

### 3a. Fully contained in #140 — close as incorporated once #140 lands (12)

#88, #111, #127, #128, #129, #130, #132, #134, #135, #137, #148, and #140 itself.
PR #148 (Phase 14) and PR #137 (durable PAPER autonomy) need no separate merge.

### 3b. Small, near current `main`, carrying trading-safety work — port review needed

| PR | Topic | Coverage on #140 | Action |
|---|---|---|---|
| #136 | Fence session recovery to active engine | Same patch already present (`git cherry` = 0 unique) | Close as incorporated |
| #118 | Terminal paper approval states | Commit not present; no added test names | Diff `server/src/exec/oms.ts` by hand |
| #119 | Entry risk inside fill transaction | Test present on #140 | Likely incorporated; confirm diff |
| #131 | Exit depth recheck after write lock | Both tests present on #140 | Likely incorporated; confirm diff |
| #121 | Executed-price loss/notional budget | Covered by a different design: #140 caps the depth walk to fit the budget, and `server/test/oms-notional-backstop.test.ts` asserts `POSITION_NOTIONAL_LIMIT` at the executed price | Close as incorporated after the owner agrees with the redesign |
| #117 | LIVE mode read-only in authority | Behavior present; the authenticated-HTTP test was missing | **Done:** test ported into `server/test/api.test.ts`; passes on #140's code unchanged |
| #114 | Safe ticker ingress (`validateTicker24`, `market/fabric.ts`, `quality.ts`) | Absent. #140 validates order books (`validBook`) but not raw 24h tickers; 16 of #114's 17 tests fail against #140 (`validateTicker24` missing) | Next slice: port with a trading-risk review, since it changes market-data inputs |

### 3c. Feature PRs near `main`, not in #140 — review individually, no batch merge

#110 (docs), #112 (DITAS protection), #113 (DITAS no-trade), #116 (runtime health; adds a
Dockerfile and compose file, check against ADR-INFRA-001), #120 (docs), #123 (HP97 read models),
#124/#125 (DEMO/LIVE parity), #126 (choice shadow arbitration), #106 and #109 (mostly docs),
#79 (landing motion; overlaps #138's `Landing.tsx`).

### 3d. Hosting PRs

| PR | Decision |
|---|---|
| #141 | Superseded; one CI-workflow commit for the retired host. Do not merge; close. |
| #138 | Two commits. `e4cc0f6` (V5 landing, brand and mascot assets, `web/src/landing/**`) is the candidate to extract for Phase F. `c98034c` (Dockerfile, retired-host config, entrypoint, its deployment doc and config changes) conflicts with ADR-INFRA-001 and must not be carried over. |

### 3e. Older PRs from a pre-#115 base (~60 PRs, #23–#101)

These branches are 16–17 commits behind `main` and carry 60–250 commits that `main` absorbed
through squash merges, so commit comparison overstates their unique content. They need a
topic-level check (is the feature already on #140?) before closing as superseded; none should be
merged as-is. Several are duplicate PRs for the same head branch:
#100/#101, #94/#95, #97/#98, #91/#93, #89/#90, #85/#86, #82/#83, #72/#73, #69/#70,
#65/#66, #56/#57, #46/#47.

## 4. Order of work

1. Confirm the Workers Builds disconnect on the next push (Phase L prerequisite, already done by the owner).
2. Port the remaining safety gap from 3b (#114) with its tests; confirm #118's hand diff.
3. Extract `e4cc0f6` from #138 for Phase F, against the owner-approved design.
4. **Owner decisions needed before Phase G/H:** authorize durable PostgreSQL provisioning; choose the
   always-on runtime host for scheduling and REFLEX protection; export and verify the old host's data.
5. Phase H runtime work, then 7–14 days of unattended PAPER operation, then DNS cutover (Phase K).

DNS, Privy settings, Vercel projects and the runtime gate were **not** changed while producing this manifest.

**ADR-INFRA-001 exception (Operation PHOENIX, owner-authorized 2026-12-03):** data recovery only. One temporary Railway function and, at the owner's explicit request, a temporary Railway domain were created, then deleted after the transfer. No MIA server, BrainOS, worker or scheduler was started by the recovery. No Railway volume or backup was deleted.

## 5. Domain cutover evidence (2026-12-04, owner-authorized)

| Step | Evidence |
|---|---|
| Cloudflare `www` CNAME → `e0ddf2ba72653c14.vercel-dns-017.com` | Switched from proxied to DNS-only |
| Cloudflare apex A records `216.198.79.1`, `64.29.17.1` | Added, DNS-only; no other records existed or changed |
| Vercel `miaai` domain config | `www.miaai.trade` configured by CNAME and `miaai.trade` by A records; both `misconfigured: false` |
| Apex redirect | `miaai.trade` verified, redirects to `www.miaai.trade` with 301 |
| HTTPS on `www` | 200, `server: Vercel`, HSTS `max-age=63072000`, landing page from the `ea8a2ec` production deployment |
| Runtime gate | `/api/health` returns 503 `runtime_not_certified`, `INERT_503`, PAPER, LIVE locked |
| Railway custom domain | `www.miaai.trade` removed from `mia-web-api` only after the checks above. The service was not restarted or deleted, and no volume or backup was touched |
| Railway verification TXT | `_railway-verify.www.miaai.trade` deleted after Vercel verification |

The final zone contains exactly two apex A records and the `www` CNAME, all DNS-only.
