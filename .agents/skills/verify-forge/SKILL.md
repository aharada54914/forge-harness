---
name: verify-forge
description: "Drive forge-harness the way a user does: install the forge skill into a host layout, read it on a sample inspect task, and capture evidence."
---

# Verify forge-harness

This skill is a draft until Launch, Doctor, Drive of one mapped feature, Evidence and Cleanup have run once and the evidence still exists after cleanup.

The user-facing surface is the Markdown `/forge` skill. A user copies `skills/forge` with `references/` into one host skill folder, or installs the plugin whose `plugin.json` registers `skills/`. There is no long-running server. This check does not invoke a live host model.

## Launch

Work from the repository root. Ready means `skills/forge/SKILL.md`, `skills/forge/references/`, and `plugin.json` are readable.

Create one disposable host project and install the same tree a Cursor user copies:

```sh
FORGE_VERIFY_HOST=$(mktemp -d) &&
mkdir -p "$FORGE_VERIFY_HOST/.cursor/skills" "$FORGE_VERIFY_HOST/.agents/skills" .forge/evidence/verify-forge &&
cp -a skills/forge "$FORGE_VERIFY_HOST/.cursor/skills/forge" &&
printf '%s\n' "$FORGE_VERIFY_HOST"
```

If later steps run in a new shell, export `FORGE_VERIFY_HOST` to the printed path before continuing.

Ready for Drive means `${FORGE_VERIFY_HOST:?}/.cursor/skills/forge/SKILL.md` exists and `references/hosts.md` is beside it.

Two installs can run side by side if each uses its own `FORGE_VERIFY_HOST`. Do not write into this repository's host skill folders during Drive.

## Doctor

Read-only:

```sh
node --version
test -f skills/forge/SKILL.md
test -f plugin.json
python3 -c 'import json; print(json.load(open("plugin.json"))["skills"])'
```

Require Node 24, `skills/forge/SKILL.md` present, and plugin `skills` equal to `skills/`. If Doctor fails, do not Drive.

## Drive

Drive one mapped feature from `features/`. Prefer the documented install path over ad-hoc copies.

| Scenario | Command |
| --- | --- |
| install.host | reuse the Launch copy at `${FORGE_VERIFY_HOST:?}/.cursor/skills/forge`; copy only if that path is missing; then read the installed `SKILL.md` as a host would |
| skill.bundle | `node --test tests/*.test.mjs .github/workflows/scripts/rerun-unassigned.test.mjs` |
| playbooks.suite | `npm test` in `extensions/forge-playbooks` |

Sample inspect task for `install.host`: treat the installed skill as the entry for `/forge 注文の合計がずれる原因を調査だけして。ファイル変更禁止。` Confirm the installed `SKILL.md` names `/forge`, tells the agent to reply in the user's language, and keeps inspect work read-only. Confirm every relative Markdown link from the installed `SKILL.md` resolves inside `${FORGE_VERIFY_HOST:?}/.cursor/skills/forge`. Confirm the installed tree matches `skills/forge`.

## Evidence

Write the Launch, Doctor and Drive transcript under `.forge/evidence/verify-forge/` in the repository (already gitignored), or under `/opt/cursor/artifacts/verify-forge/` when that directory is the run's artifact store. Record commands, exit status, installed `SKILL.md` path, sample task text, and whether the installed tree matched the source. Cleanup does not delete that directory.

## Cleanup

Confirm `${FORGE_VERIFY_HOST:?}` matches the disposable directory created by Launch in this run, then remove only that directory and any other temporary directories this run created. Never kill by process name. Never delete evidence.

## Helpers

No helper script ships with this skill. Invoke the commands in Launch, Doctor and Drive directly.

## Features

- [install.host](features/install.host.md)
- [skill.bundle](features/skill.bundle.md)
- [playbooks.suite](features/playbooks.suite.md)
