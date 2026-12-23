---
name: forge-verify-scripts
description: Choose, order and trust the checks for shell scripts, pwsh scripts and GitHub Actions workflows (syntax, error handling, quoting and injection, portability across Windows, macOS and Linux, permissions, pinned actions) and detect the runs that pass without testing anything. Use for any change to .sh, .bash, .bats, .ps1, .psm1, .psd1, .github/workflows or action.yml files.
license: Apache-2.0
compatibility: Node.js >= 24.22.3; the shells the script claims to support; optional shellcheck, shfmt, bats, Pester 5 or 6, PSScriptAnalyzer, actionlint, zizmor when the project already uses them
metadata:
  pack: forge-core
  version: 6.0.0
---

# forge-verify-scripts

A check counts only after it failed on the unfixed script and killed a planted mutant. That
rule lives in `.agents/skills/forge-gate/SKILL.md`. This skill picks the checks and says how each can lie.

## Start from the project
1. Read the shebang or `#requires` line, `.shellcheckrc`, `.editorconfig`, `PSScriptAnalyzerSettings.psd1`,
   `.github/actionlint.yaml`, `zizmor.yml`, the test runner config, and how CI calls the script. CI's shell and flags are the baseline.
2. Write down every place the script runs: `sh`, `bash` 3.2 (macOS `/bin/bash`), `bash` 5, zsh, `pwsh` 7, Windows
   powershell 5.1, a workflow `run:` step. Each is a separate target.
3. If a tool is missing or not in the project, report the gap, continue with the next step and propose the tool at the end. Never install a module,
   add an ignore line or edit an analyzer config on your own.
4. Never run a changed script against real data to see whether it works. Give it a temporary directory and stub commands.

## Always, cheapest first (stop at the first failure and fix it)
| Step | Shell | pwsh | Workflow |
|---|---|---|---|
| 1 syntax | `bash -n f.sh` (exit 2 on error), with the oldest target shell | the parser recipe in `references/pwsh.md` | `actionlint` |
| 2 lint | `shellcheck -x f.sh` | the analyzer recipe in `references/pwsh.md`, which tests the count | `zizmor --strict-collection .` |
| 3 format | `shfmt -d f.sh` only if the project uses it | project settings file | none |
| 4 test | the project's runner, or bats | Pester with `Run.Exit` | run the step's script locally with stubs |
| 5 each target | repeat step 4 per shell on your list | repeat with `pwsh` and `powershell.exe` | a run on a pushed branch, by the human or CI |

## Then by risk (run only the rows the change touches)
| The change touches | Add | Counts as proof when |
|---|---|---|
| Error handling, exit codes | make one inner command fail with a stub and assert the exit code | the script exits non-zero **and** later steps did not run |
| Arguments, paths, file names | a case with a space, a leading `-`, an empty value, a glob character and a non-ASCII name | output matches for all five |
| Deletes, moves, overwrites | run in a temporary directory with an empty and an unset variable | files outside the directory are untouched |
| Untrusted input (issue title, branch name, file content) | pass a value that contains `"; echo INJECTED; "` and `$(echo INJECTED)` | `INJECTED` appears only as literal text |
| Rerun after a stop halfway | run twice, then run after killing the first run | the second run ends in the same state |
| `permissions`, triggers, secrets, `uses:` | read `references/workflows.md` | least permission holds, no untrusted checkout, every action locked or pinned to a full commit SHA |

## False passes: how each command succeeds without testing
| Command | It passes because | Detect or prevent |
|---|---|---|
| `a \| b` in a shell | only the last command counts | `set -o pipefail`; test with `a` failing |
| `set -e` | ignored inside a function called from `if`, `&&`, `\|\|` or `!` | check the function's result, and stub a failure inside it |
| `local x=$(cmd)` | `local` returns 0 | declare first, assign on the next line |
| `while ...; done < <(cmd)` | the exit code of `cmd` is lost, even with `pipefail` | write to a file first and check it |
| bash 3.2 with `declare -A`, `mapfile` | it prints an error, continues and exits 0 | run the tests with `/bin/bash` on macOS |
| `shellcheck f.sh` | sourced files are not followed; `disable` lines or `.shellcheckrc` hide findings | `-x`; diff the disable lines; `--norc` once |
| `bats` | an empty file or a `-f` filter with no match prints `1..0`, exit 0 | require the plan count you expect |
| bats `run cmd` | `run` always succeeds, and `! cmd` in the middle of a test is ignored | assert `$status`, or `run -0 cmd` and `run ! cmd` |
| `pwsh -File x.ps1` | a cmdlet error does not stop the script, and a failing native command on the last line exits 0 | the header in `references/pwsh.md`; test with a failing stub |
| `$ErrorActionPreference = 'Stop'` | it does not cover native commands | also `$PSNativeCommandUseErrorActionPreference = $true` (7.4+), or check `$LASTEXITCODE` (5.1) |
| `Invoke-ScriptAnalyzer` | findings exit 0 | `-EnableExit` returns the count, and 256 wraps to 0 on macOS and Linux. Test the count, not the code |
| `Invoke-Pester` | failures exit 0 by default; a wrong path can find 0 tests | `Run.Exit = $true`; assert `TotalCount` above 0 and `NotRunCount` 0 |
| `actionlint` | without `shellcheck` on PATH the `run:` scripts are not linted | `shellcheck --version` first, or report the gap |
| `zizmor` | offline it skips the online audits; `--format=sarif` and `--no-exit-codes` never signal findings | read the log; report "offline audits only" |
| Workflow step with the default shell | it runs with `-e` but without `pipefail` | set `shell: bash`, which adds it |
| Workflow step in pwsh | only the last native exit code is returned | check after each native command |

## Mutants worth planting
- Replace one inner command with `false` (shell) or `cmd /c exit 1` / `sh -c 'exit 1'` (pwsh). A test must fail.
- Remove the quotes around one path variable. The case with a space in the name must fail.

## Stop when
Every target shell on your list ran or is reported as not run, each touched risk row has its proof, and the test count is not zero.

## References
- `references/shell.md`: tool table, bash 3.2 and BSD versus GNU. Open it for any `.sh` that runs on more than one system.
- `references/pwsh.md`: headers, 5.1 versus 7, Pester and analyzer recipes. Open it for any `.ps1`.
- `references/workflows.md`: injection, permissions, pinning, zizmor. Open it for any workflow or action.

## Exit codes
Report `0` pass · `1` a check failed · `2` blocked: a target shell, a check that CI runs, or the proof for a touched risk row was not
available here · `3` unknown. A missing optional tool is a named gap, not a block. A workflow that has not run yet is a named gap too.
