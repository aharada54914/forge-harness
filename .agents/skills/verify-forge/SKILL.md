---
name: verify-forge
description: Drive this repository the way a maintainer does and capture evidence.
---

# Verify forge-harness

This skill is a draft until Launch, Doctor, Drive of one mapped feature, Evidence and Cleanup have run once and the evidence still exists after cleanup.

## Launch

No long-running process is required. Work from the repository root. Ready means `skills/forge/SKILL.md` and `tests/` are readable.

## Doctor

Run `node --version` and confirm the working tree is this repository. This check is read-only.

## Drive

Drive one mapped feature from `features/` using the repository checks. Prefer the documented commands over ad-hoc scripts.

| Scenario | Command |
| --- | --- |
| skill.bundle | `node --test tests/*.test.mjs` |
| playbooks.suite | `npm test` in `extensions/forge-playbooks` |

## Evidence

Record the command, exit status and pass/fail counts under a named evidence path that Cleanup does not delete.

## Cleanup

Remove only temporary directories this run created. Never kill by process name. Never delete evidence.

## Helpers

No helper script ships with this skill. Invoke the commands in Drive directly.

## Features

- [skill.bundle](features/skill.bundle.md)
- [playbooks.suite](features/playbooks.suite.md)
