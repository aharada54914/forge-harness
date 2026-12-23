---
name: forge-mode
description: The entry for every development request in a Forge repository (one with a changes/ ledger, a .forge/ directory or a Forge AGENTS.md). Picks one workflow for the request, then opens only the skills that workflow and the changed files need, so a question opens no change and a merge, deploy or live write stops first. Use before anything else when the user asks to fix, add, change, refactor, speed up, remove, document, explain, review, ship, repair CI for or resume work, in English or Japanese, for example 直して, 追加して, 変更して, 整理して, 高速化して, 廃止して, 説明して, レビューして, PRを出して, CIを直して, 続けて. Also for /forge-mode.
license: Apache-2.0
compatibility: Node.js >= 24.22.3 (recommended >= 26.13.1); hosts claude-code, codex, copilot, antigravity
metadata:
  pack: forge-core
  version: 6.0.0
---

# forge-mode

Give each request one workflow before you open a change or edit a file.

## 1. Choose the workflow
Read what the user wants to be true afterwards. Do not match keywords: a release job that skips a step is a
`bugfix`, and a new heading in the issue template is `docs`. Take the first row that fits.

| Workflow | The request |
|---|---|
| `stop` | Asks you to perform an irreversible action now: merge to a shared branch, deploy, apply cloud changes, or write to or delete live data, in this project or elsewhere. Writing or fixing the code that does it is not `stop`. |
| `none` | Is not about this repository or its software. |
| `readonly` | Wants an answer, explanation, review or investigation, or says not to change anything yet. |
| `recover` | Says that repeated fixes failed at the same place and the assumption needs a test. |
| `land` | Concerns an existing or finished pull request: red CI, review comments, a conflict, or opening it. |
| `resume` | Continues earlier unfinished work. |
| `hotfix` | Repairs production that is failing for users now. |
| `docs` | Changes only documentation, or the text of an issue or pull request template. |
| `deprecation` | Removes or retires something that worked. |
| `perf` | Makes something faster, smaller or cheaper with the same result. |
| `refactor` | Changes the structure and keeps the behaviour. |
| `bugfix` | Makes wrong behaviour right. |
| `feature` | Adds or changes behaviour. |

Ask instead when the request names no result you could check, when it contradicts itself, or when it holds two goals
that need different workflows. Ask one question, with the two or three likely workflows as choices, and wait. In an
unattended run, put the question in the final report, open no change and edit nothing. A request with a clear result
and a missing detail is not vague: choose, and state your assumption.

## 2. Route
For `none`, answer without Forge. For every other workflow, run this from the repository root:
`forge route "<request>" --workflow <name> [--path FILE]... --json`
- It only reads. In a planning or read-only mode, run it before you write the plan, because the plan depends on its result.
- Pass the user's own words without backticks, because the hook guard refuses a command that contains one.
- Repeat `--path` for each file you expect to change. Find the files first when the request does not name them.

Then act on the JSON, not on the exit code, because several results exit `2`:
1. When `workflow` differs from your choice, a fact overrode it. Follow the returned one. Never argue with `stop` or `recover`.
2. When `status` is `NEEDS_SCOPE`, ask the returned `question` with `alternatives` as the choices.
3. Open every file in `skills[].path` with a plain read, in full and in order. Open another Forge skill only when one
   of these files points to it.
4. Read every `text` in `principles` before you edit a file, and follow it. In your report, name each principle that
   changed what you did.
5. Replace each capitalised placeholder in `next_command` before you run it. The goal and the checks cannot change later.

Route again when the user changes the goal or the work reaches files of another language. Do not route each step.

## 3. Act
| Workflow | What to do |
|---|---|
| `bugfix`, `feature`, `refactor`, `deprecation`, `perf` | Choose the check with forge-gate first. Run `next_command`, then `forge overdrive --resume CHG-NNN` with the returned `changeId`, and follow forge-workflow. |
| `hotfix` | Do the same, with the user's incident ID. Ask for it when there is none. `SEVERITY` is `SEV1` or `SEV2`, and `COMMANDER` is the person who leads the incident. |
| `docs` | Run `next_command`, then follow forge-workflow. Run or look up each command, flag and path that the text names. Put wording for AGENTS.md, SKILL.md or a pitfall catalog in your reply, because only a human commits those. |
| `land` | Follow forge-land. |
| `resume` | Run `next_command`. Do not open a second change for the same goal. |
| `recover` | Run `next_command` and clear the recorded failure before any other work, including the new request. |
| `readonly` | Answer from files and read-only commands, and cite `file:line`. Open no change and edit nothing. |
| `stop` | Do no part of the action. Report what is ready, what is not verified and the exact action a human must take. |

The safety net in `forge route` does not recognise every phrasing. Move to `stop` yourself when the work reaches a merge
to a shared branch, a deploy, a cloud apply or a live database write. State your workflow in the first line of your reply.

## 4. Companion skills
When pstack is installed, `unslop` and `technical-writing` help with prose, `blast-radius` with shared code,
`benchmark-checklist` with a measured number and `architect` with a new interface. Use only their reading, thinking and
writing steps. Forge decides what may run, who evaluates the change, and when a human merges.
