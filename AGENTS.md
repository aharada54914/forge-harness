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
| Playbooks writes `verify-<app>` into host skill folders | Playbooks `test/pstack-skill-paths.test.mjs` |
| Generated skills stay non-deliverable until an end-to-end run | Playbooks `test/pstack-skill-paths.test.mjs` |
| This repository keeps `verify-forge` on host skill paths | `tests/gardening.test.mjs` |
| This repository keeps `forge-playbooks` on host skill paths | `tests/gardening.test.mjs` |
| Playbooks generation notes publish host skills | `tests/gardening.test.mjs` |
| Active docs do not present retired v6 CLI commands | `tests/gardening.test.mjs` |
| Shipped skill files stay Markdown | `tests/os-independence.test.mjs` |
