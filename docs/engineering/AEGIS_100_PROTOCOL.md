# AEGIS-100 - engineering quality-control protocol for MIA pull requests

Owner directive (2026-12-03). AEGIS-100 governs how the coding agents (Claude Code and Codex) change BrainOS. It is
100 engineering **responsibilities** grouped in 10 divisions, not 100 new processes and not new trading workers: the
existing BrainOS trading-worker registry keeps its own authority over market evidence and stays separate and intact.

**Governing principle.** Every proposed change must earn its place: if it enhances the system, implement it; if it
duplicates, destabilizes or weakens it, reject or redesign it. Paper-only, LIVE locked, one financial writer, one
risk gate, fail closed (see `CLAUDE.md` and `PROJECT_ONE_UNIFIED_MIGRATION.md` section 7a).

## Divisions and who discharges them

Each division maps to the existing specialist reviewers in `.claude/agents/` and to the gates already in CI. A division
is "staffed" for a PR when its reviewer or gate has actually run on the exact head; it is never assumed.

| Div | Responsibility | Discharged by | Required evidence on the PR head |
|---|---|---|---|
| A | Architecture and foundation | `architecture-analyst`, `refactoring-specialist` | Module/ownership map for multi-module changes; no duplicate engine, writer, schema or deployment |
| B | SENSE and data engineering | `backend-engineer`, `trading-risk-reviewer` | Freshness, provenance and causality (closed candles, no future data) for any market/feature change |
| C | THINK and adaptive intelligence | `trading-risk-reviewer` | QCI/decision evidence cannot inflate support or authorize; research stays research |
| D | DEFEND and execution | `trading-risk-reviewer`, `test-engineer` | Risk gate and OMS invariants, refusal parity, partial/rejected/duplicate cases tested |
| E | PostgreSQL and accounting | `database-engineer`, `trading-risk-reviewer` | Append-only migrations, exact units, paired SQLite/PostgreSQL tests, lock order and fence checks |
| F | Runtime and REFLEX | `backend-engineer`, `trading-risk-reviewer` | Protection never blocked by research; lease/epoch fencing; restart and lost-ack cases |
| G | Security and authorization | `security-reviewer` | Owner auth, scopes, untrusted input (news, issue text, provider data), secret scan clean |
| H | Frontend, backend and API | `frontend-engineer`, `fullstack-engineer`, `integration-reviewer` | API contract stable or updated with clients/tests; truthful UI states |
| I | Infrastructure and performance | `performance-reviewer`, `npm run verify:infrastructure` | One Vercel project (`miaai`); no Railway additions; measured, not assumed, performance |
| J | Independent QA and release | `integration-reviewer`, full gate | Commands below, run on the exact head; reviewer report recorded; no merge to `main` without the owner |

## Gate for every stacked PR (Codex or Claude) before it lands in #140

1. Rebase or test-merge on the current #140 head; record conflicts and how shared files were resolved.
2. Independent review by the divisions the diff touches (at least D/E for any `exec/`, `portfolio/`, `risk/`, `ops/`
   change; G for auth, input or dependency changes). HIGH findings block; MEDIUM findings are fixed or recorded.
3. Full local gate on the merged head: `npm run typecheck`, `npm test`, `npm run build`,
   `npm run verify:infrastructure`, `npm run scan:secrets` (plus `npm run test:e2e` for UI/API changes).
4. Record the result in `PROJECT_ONE_UNIFIED_MIGRATION.md` section 7a and comment on the source PR.
5. Never merge `main`, force-push, enable LIVE or switch the financial writer without explicit owner approval.

## Status at adoption (2026-12-03)

- PR #147 and PR #149 were integrated into #140 under this gate: review found no HIGH; two MEDIUM follow-ups were fixed
  in `449ab72`. GitHub marks both as merged. PR #148 (the #149 branch against `main`) is superseded by #140.
- PR #140 head `449ab72`: local gate passed (typecheck, build, server 1934 passed / 14 skipped, web 89,
  infrastructure, secret scan). A green CI or preview is not trading qualification.
- The full 100-role list was not supplied in the owner's message; this file maps the 10 divisions. Add the role list
  here when provided, mapped to the same reviewers and gates, without creating new runtime components.
