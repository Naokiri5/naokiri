# MIA repository instructions

[CLAUDE.md](CLAUDE.md) is the shared engineering guide for this repository. Read its trading and security invariants, then the applicable path-specific rules in [`.claude/rules`](.claude/rules).

Read the [BrainOS web research skill](.claude/skills/brainos-web-research/SKILL.md) and [BrainOS quant reference skill](.claude/skills/brainos-quant-references/SKILL.md) at the start of every coding task. Use them to decide when external evidence can improve the existing implementation and how to verify it.

Use [architecture](docs/ARCHITECTURE.md) and [security](docs/SECURITY.md) to find the owning modules. Verify the current behavior against the source and tests at the exact commit under review. For Guardian Shield work, start with the [security audit](docs/engineering/GUARDIAN_SHIELD_SECURITY_AUDIT.md).

Claude Code and Codex share one work register: [Claude / Codex engineering handoff](docs/engineering/PROJECT_ONE_UNIFIED_MIGRATION.md#7a-claude--codex-engineering-handoff). Read its file ownership and working rules before starting, and update it with your package status.

Pull-request quality control follows `docs/engineering/AEGIS_100_PROTOCOL.md` (AEGIS-100): every stacked PR passes the division reviews and the full gate on the exact head before it lands in #140.

To combine the open BrainOS drafts, follow the tested merge order and conflict resolutions in [BrainOS draft integration order](docs/brainos/INTEGRATION_ORDER.md). #166 and #167 are blocked until the owner chooses the sign-in base (#158).
