# Forge Harness v7

For /forge requests read [the skill](skills/forge/SKILL.md) and follow the applicable
procedure, including when the host delivers the request as plain text.

Maintain skills/forge as the distribution source. Keep .agents/skills/forge,
.claude/skills/forge, .cursor/skills/forge and .github/skills/forge identical.
Run node --test tests/*.test.mjs .github/workflows/scripts/rerun-unassigned.test.mjs before submitting changes. These are maintainer checks.
Preserve existing work, historical changes/ records and independent Playbooks.
Never access secrets, infer approval or report an unobserved result.

| Rule | Enforcement |
| --- | --- |
| `skills/forge` matches every host `forge` copy | `tests/distribution.test.mjs` |
| Manifests share name and version, including `.cursor-plugin/` | `tests/pstack-compat.test.mjs` |
| `/forge` reads project instruction files and host skill paths | `tests/pstack-compat.test.mjs` |
| `forge` `SKILL.md` names ordered Claude instruction files | `tests/skill-claude-instructions.test.mjs` |
| `AGENTS.md` maintainer Node test command matches `ci.yml` | `tests/agents-maintainer-command.test.mjs` |
| Shipped and host `SKILL.md` files have valid YAML frontmatter | `tests/host-skill-frontmatter.test.mjs` |
| Playbooks writes `verify-<app>` into host skill folders | Playbooks `test/pstack-skill-paths.test.mjs` |
| Generated skills stay non-deliverable until an end-to-end run | Playbooks `test/pstack-skill-paths.test.mjs` |
| Playbooks version, description, and npm pack manifests stay complete and in lockstep | `tests/playbooks-version-lockstep.test.mjs`, `tests/playbooks-description-lockstep.test.mjs`, `tests/playbooks-pack-manifests.test.mjs`, `tests/playbooks-pack-scope.test.mjs` |
| Playbooks plugin `SKILL.md` matches every host copy after link rewrite | `tests/playbooks-skill-host-lockstep.test.mjs` |
| Playbooks README install, pinned v6 harness, and live smoke paths stay runnable | `tests/playbooks-readme-install.test.mjs`, `tests/playbooks-harness-v6.test.mjs`, `tests/playbooks-live-path.test.mjs` |
| This repository keeps `verify-forge` and its feature map identical on host paths | `tests/gardening.test.mjs`, `tests/verify-forge-features-lockstep.test.mjs` |
| This repository keeps `forge-playbooks` on host skill paths | `tests/gardening.test.mjs` |
| Playbooks generation notes publish host skills | `tests/gardening.test.mjs` |
| Active docs, Playbooks docs, and host skills do not present retired v6 CLI commands | `tests/gardening.test.mjs`, `tests/playbooks-retired-cli.test.mjs`, `tests/retired-cli-full-scan.test.mjs` |
| Verification, ISO 26262, and language test-design reference sections stay structurally complete | `tests/test-design-structure.test.mjs`, `tests/test-design-major-langs.test.mjs`, `tests/test-design-other-langs.test.mjs`, `forge-iso26262-structure.test.mjs` (in `tests/`) |
| Playbooks host-skill publication preflights ancestor symlinks before advancing the pointer | Playbooks `test/publish-symlink-preflight.test.mjs` |
| Anti-tamper diff guard protects tests, workflows, formal models, and append-only retirements | `tests/guard.test.mjs` |
| CI workflows share one Node pin and action SHAs, paginate reruns, and run `docs/assurance.md` checks | `tests/ci-node-lockstep.test.mjs`, `tests/ci-action-pin-lockstep.test.mjs`, `tests/ci-assurance-commands.test.mjs`, `tests/ci-tlc-playbooks-assurance.test.mjs`, `tests/rerun-unassigned-pagination.test.mjs` |
| Shipped skill files stay Markdown | `tests/os-independence.test.mjs` |
