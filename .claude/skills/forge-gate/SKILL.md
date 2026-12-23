---
name: forge-gate
description: Turns the behaviour that a Forge change must alter or keep into a check that fails first, then proves the check with a planted mutant before anyone relies on it. Covers bug, feature, refactor, performance, UI and deprecation checks, false passes and `.mutations` rows. Use when forge-mode selects it, when choosing a `--check` command, or when Forge reports UNCALIBRATED_GATE or MUTATION_CATALOG_REQUIRED.
license: Apache-2.0
compatibility: Node.js >= 24.22.3 (recommended >= 26.13.1); hosts claude-code, codex, copilot, antigravity
metadata:
  pack: forge-core
  version: 6.0.0
---

# forge-gate

A check is evidence only after you have seen it fail for the right reason. For runner commands, use the
`forge-verify-*` skill that the route returned for the language.

## 1. Fix the check command before the change opens
Decide the exact string, then pass it as `--check "<cmd>"` to the command that opens the change: the route's
`next_command`, or `forge overdrive "<goal>"` when there is no route. Repeat `--check` for each command.
- An open change refuses a different `--check` with `CHANGE_INPUT_MISMATCH`.
- Forge runs the command without a shell. Put pipes, `&&` and negation inside a test file.
- `forge verify` also runs `npm test` when `package.json` has a `test` script, so that command needs a mutant too.

## 2. Write the check and see it fail
| Change | What the check asserts |
|---|---|
| Bug | The correct result, through the nearest public entry the report used. On the unfixed code it fails with the reported symptom. |
| Feature | The new result a caller can observe. A missing module or a syntax error is not the failure you want. |
| Refactor | The current output, pinned before you edit. Include at least one awkward case, such as empty input, a duplicate, an error path or an odd result that callers rely on. It passes on the old code, so only the mutant proves that it can fail. |
| Performance | A budget. Run `forge hillclimb --metric "<cmd>" --min-runs N` first, with a command that prints one number. `range` is the noise floor. The gap between budget and median must exceed it, or the workload is too small. The check itself exits non-zero over budget, because `--metric-target` alone leaves the exit code at 0 and cannot be calibrated. Keep a second check for correct results. |
| UI | A state the user can observe: role and name, text, focus, enabled or disabled, URL, saved data. A screenshot can support the check but cannot be the check. |
| Deprecation | No caller remains. It fails while one exists and also when it scanned zero files. The guard refuses to remove tests of the retired code until a human registers them in `.forge/approved-test-retirements.json`. |

## 3. Reject a false pass
- Read the number of tests executed. It must be above zero. Forge detects an empty run for some runners only.
- Confirm that no test you expect is skipped, filtered out or excluded by a focus marker.
- Run the check on the old code and quote the failing assertion. Refactor is the only exception.
- A cached result is not evidence. Turn off the runner's cache, run `forge verify --force`, and read
  `cached_test_execution` in the receipt. It must be `false`.

## 4. Plant the mutant by hand
When the implementation passes, commit it. Put the fault back with one edit, run the check, and confirm that it
fails with the expected line. Undo the edit and confirm that it passes. If the check still passes with the fault
in place, repair the check. Do not look for an easier mutant.

## 5. Prepare the rows and stop
The guard refuses every agent write to `.mutations` with `CONFIG_PROTECTION`. Do not write it through a script or
a copy. Prepare one JSON object per line:
```json
{"id":"qty-ignored","gate_id":"order-total","check_command":"npm test","path":"src/order.mjs","find":"x.price * x.qty","replace":"x.price","test":"test/order.test.mjs","title":"a line total multiplies by quantity","expected":"KILLED"}
{"id":"order-syntax","gate_id":"order-total","check_command":"npm test","path":"src/order.mjs","find":"xs.reduce","replace":") xs.reduce","test":"test/order.test.mjs","title":"a line total multiplies by quantity","expected":"INVALID_MUTANT"}
```
- `check_command` is the `--check` string, character for character. Without it, calibration passes and verify still
  reports `UNCALIBRATED_GATE`. Use each command under one `gate_id` only.
- Every check needs a `KILLED` row. The catalog needs one `INVALID_MUTANT` row, whose edit is a syntax error.
- `find` occurs exactly once in `path`. `path` and `test` are relative and outside `changes/` and `node_modules/`.
- For a `*.test.*` JavaScript or TypeScript file, `title` is the exact test name. For any other test, one whole output
  line equals `failure_marker`, or `FORGE_ASSERTION_FAILED: <title>` when the row has no `failure_marker`.

Give the human the rows, the result of each hand-planted mutant, and the request to append the rows to `.mutations`
and commit. Then stop. In an unattended run, also save them as `changes/CHG-NNN/mutations.proposed.jsonl`, report the
gate as `UNCALIBRATED_GATE`, and do not call the change verified.

## 6. Calibrate, then verify
Start after the human's commit. Do not run `forge verify` earlier, because two failures in a row block the change.
1. Commit your work. Any later edit or commit voids the calibration, and you start again from this step.
2. Run `forge gate-calibration`. `Unproven mutant <id>` means that the check missed the fault: return to section 4.
   `Baseline failed` or `Unexpected test failure` means that the row or its marker is wrong. If it rejects the file
   extension, report that this language cannot be calibrated yet.
3. Run `forge verify --change CHG-NNN --force`, then continue with `.agents/skills/forge-workflow/SKILL.md`.

Report the check, its failing line on the old code, the number of tests executed, and `killed` of `total_valid_mutants`.
