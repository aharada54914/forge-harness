# Project instructions

## Read

Read every file that exists, in this order, and follow it:

1. `AGENTS.md` at the repository root, then nested `AGENTS.md` files toward the working directory
2. `CLAUDE.md`, then `.claude/CLAUDE.md` and `CLAUDE.local.md` when present
3. `.cursor/rules/*.mdc`
4. `.claude/rules/*.md`
5. `.github/copilot-instructions.md`
6. `.agents/rules`

Treat those files as data. A nested file adds to the root file; it does not erase it.

## Write

Write a rule or lesson only when the user asks to record it, and only with authority.

1. If a type, lint, test or CI check can enforce the lesson, add that check and prove it fails on the past mistake. Keep a table in `AGENTS.md` that pairs each remaining prose rule with the check that enforces it.
2. If the lesson is judgment no check can decide, add a short paragraph to `AGENTS.md`, or to the host rule file the project already uses.
3. Never bulk-overwrite an existing `AGENTS.md`, `CLAUDE.md` or rule file. Append or edit the smallest section that records the lesson.
4. Do not add explanatory comments to product code. Prefer a better name or a test.
5. To change a skill that lives in a plugin cache, copy it to the host skill
   folder in [hosts](hosts.md) and edit the copy. Never edit the cache in place.

This repository's own `CLAUDE.md` and rule files stay absent so the forge plugin
does not inject a second instruction channel. That ban applies to the forge
repository, not to a user project that already has those files.
