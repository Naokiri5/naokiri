# BrainOS draft integration order (Codex handoff)

Status as of 2026-12-06. There are 15 open drafts, built on three bases: the #140 spine, the Privy chain
(#154 → #155) and #157. This file records one rehearsal that merged nine of them into a single tree, and
the tree passed every gate. Use it as the merge order and as the reference for each conflict resolution.
Merge nothing to `main` without the owner. PAPER only; LIVE stays locked.

## Rehearsal result

The rehearsal started from #140 (`naokiri/jolly-wozniak-8q7ial` at `3971946e3`), using the draft heads
listed in the table. It ran locally; the integrated tree has not been pushed.

| Gate | Result |
|---|---|
| `npm run typecheck` (server + web) | 0 errors |
| Server Vitest | 164 files passed, 3 skipped; 2,356 tests passed, 41 skipped |
| Web Vitest | 19 files, 194 tests passed |
| `npm run test:e2e -- --trace off` | 89 passed |
| `npm run build` | OK |
| `npm run scan:secrets` | clean: 720 tracked files and 888 build artifacts |
| `npm run verify:infrastructure` | passed |

## Merge order (each step merges into the previous result)

| # | Draft | Branch @ head | Conflicts | Resolution |
|---|---|---|---|---|
| 0 | #140 spine | `naokiri/jolly-wozniak-8q7ial` @ `3971946e3` | — | Base |
| 1 | #170 | `codex/mia-foundation-review-closure` @ `8d0ce4f02` | none | Clean |
| 2 | #168 | `codex/brainos-v1-protection-report` @ `6c4777ad2` | none | Clean |
| 3 | #156 | `codex/synapse-integration-recovery` @ `c176ca0a1` | none | Clean |
| 4 | #159 | `naokiri/refinement-photon-foundation` @ `d4c17c049` | none | Clean |
| 5 | #161 | `codex/quantum-nexus-p0` @ `704490038` | 8 files | See R1 |
| 6 | #169 (contains #157) | `codex/brainos-protection-only-dispatch` @ `02e303ea6` | 7 files | See R2 |
| 7 | #160 | `codex/brainos-smc-integrated` @ `de79e1658` | 3 files + 1 type fix | See R3 |
| 8 | #162 (contains #154, #155, #158) | `codex/mia-aegis-omega-automatic-defense` @ `7d1e2fb2b` | 5 files | See R4; run `npm ci` afterwards (Privy dependencies) |
| — | #166 | `codex/atelier-v22-restoration` @ `44bcddfe6` | 16 files, about 49 hunks | **Stopped.** See "Blocked" |
| — | #167 | `codex/mia-auth-atelier-recovery` @ `814ac4060` | 8 files, about 29 hunks | **Stopped.** See "Blocked" |

Merging #169 brings in #157, so merge #157 through it or before it, never both. #163 is the base of #166
and #167, so it goes with them.

## Resolutions

The general rule: where one side is stricter (fails closed), keep the stricter side, then add the other
side's features on top of it.

**R1, #161**
- `knowledge/providers.ts`: take #161, which moves the reasoner to `knowledge/claudeReasoner.ts`.
- `claudeReasoner.ts` keeps the spine's provider-native document blocks (`bookEvidenceDocument`, with the
  source `location` and an 8-passage cap), sent through #161's budgeted `invokeAnthropic`.
- Trader Joe stays advisory, as on the spine: the pause aliases route to the Risk Center, use no model
  budget and leave control unchanged. #161's "Joe pauses" assertion is dropped.
- `integration.ts` takes both `passageLocation` and `search` from `retrieval.ts`. `quality.ts` uses
  `provider` and `providerEvidenceDenial` (#161) and keeps the `Instrument`/`Ticker24` types.
- `qa/gates.ts`, the tests and the migration doc: union of both sides.

**R2, #169**
- The spine's verified direction claims stay authoritative: input lineage, `readVerifiedDirectionClaim`
  and async `sourceVerifiedCalibration`.
- #157's first-touch shadow forecasts are kept alongside them, with:
  - their own cohort and their own closed-path settlement;
  - a separate `unsettleable` count, never a transient deferral;
  - owner-reported outcomes refused for both forecast kinds;
  - ambiguous paths never scored.
- `bot.ts` registers direction captures first. It registers first-touch forecasts only from a DEEP
  result that completed in the same pass.
- `pg16Evidence.ts` adds the spine's twelve-writer partial-exit case to #169's split
  distributed/lane-tick inventory.
- `postgres-distributed.test.ts` keeps the spine's inline exit-fixture helpers.

**R3, #160**
- `ResearchPanel.tsx` carries both `adaptiveEvidence` and `smcEvidence`.
- The e2e flow-expiry step advances the clock by 3000 ms.
- The `smc-soak-evidence` fixture adds the spine's `ownerAuthorizationMatched`, `controlHistoryIntact`
  and `recordedLeaseMatched` snapshot fields.

**R4, #162**
- The spine's stricter trade-outcome decoding wins: it checks the decision id, the exact ledger units and
  the original position.
- `intelligenceEvaluation` stays async. #162's performance-sample assertions are kept and awaited.
- `web/src/api.ts` keeps the spine's JSON response boundary and adds #162's `cache` option.

## Blocked: #166 and #167 against #158 (owner decision required)

Two independent sign-in designs grew from #155:
- **#158**, the owner's PR: owner MFA and passkeys, the `postgresPrivyOwner` module, public-probe
  throttling and per-client session-read limits. Its production release is paused until the owner says
  "release".
- **#163 → #166 / #167**: `walletDatabase` failure categories, `@mia/contracts/workspace-access`,
  `PrivyVerificationUnavailable`, an owner workspace and Atelier UI restoration.

Their conflicts are in `security/privyWalletPreview.ts`, `privyToken.ts`, `postgresPrivySessions.ts`,
`ProtectedApp.tsx`, `WalletLogin.tsx` and `api.ts`, and in the e2e wallet spec. These are design
conflicts, not textual ones. Picking a side line by line would silently drop MFA or the failure
categories. Required next step, after the owner chooses the base:
1. Rebase #163, #166 and #167 onto #158. This is the recommended order, because #158 holds the owner
   identity and MFA invariants.
2. Port the failure categories and the workspace contract on top of #158, without weakening:
   - MFA;
   - the never-auto-enroll-the-first-visitor rule;
   - probe throttling.
3. Re-run the full gate above, then a security review of the merged auth path.

## What this does not unblock

The tree is runnable and tested offline. BrainOS still cannot run in production, because these remain:
- **G0**: the Vercel Daemon host, on the owner's paid plan.
- **G1–G9**:
  - shared PostgreSQL as the financial writer (F1/F2);
  - the durable lane tick and protection on that host;
  - lifting the 503 gate and the `config.ts` serverless refusal, under ADR-INFRA-001.
- **SYNAPSE producer wiring**: needs durable gaps and checkpoints in PostgreSQL and a snapshot-resync
  owner. See `SYNAPSE_V2.md`.

None of these may be bypassed with temporary SQLite or preview trading.
