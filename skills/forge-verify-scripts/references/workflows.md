# GitHub Actions workflows (read 2026-12-23)

Recheck every version older than six months before you rely on it.

## Tools
| Tool | Version, date | Command | Finds | Misses |
|---|---|---|---|---|
| actionlint | v1.7.12, 2026-03-30 | `actionlint` | syntax, expression types, unknown inputs, shell errors in `run:` | run-time behaviour; new syntax added after its release |
| zizmor | 1.33.1, 2026-11-22 | `zizmor --strict-collection .` | injection, permissions, triggers, unpinned uses | logic, secrets policy outside the repository |

actionlint had no release for nine months at the read date. A complaint about a new workflow key can be a gap in
the tool. Check the official syntax page before you change valid YAML. Both tools run on Windows, macOS and Linux.

| Tool | Exit codes |
|---|---|
| actionlint | 0 clean, 1 problems, 2 bad option, 3 fatal error |
| zizmor | 0 clean, 1 internal error, 2 bad arguments, 3 no inputs found, 11 to 14 findings by rising severity |

## How each tool goes quiet
- actionlint runs shellcheck and pyflakes only when they are on PATH. Run `shellcheck --version` first. Without it the
  `run:` blocks get no shell lint (inferred from its usage document).
- For a local action actionlint checks the metadata and inputs in `action.yml`. Test the scripts inside a composite
  action as scripts, with `shellcheck` and a stubbed run.
- zizmor works offline unless `GH_TOKEN`, `GITHUB_TOKEN` or `ZIZMOR_GITHUB_TOKEN` is set. Offline it skips
  `impostor-commit`, `known-vulnerable-actions`, `ref-confusion` and `stale-action-refs`. Do not add a token yourself. Report
  "offline audits only" and let CI run the online ones.
- `--format=sarif` and `--no-exit-codes` never return 11 to 14.
- By default it respects `.gitignore` and reads only what belongs to the repository root. `--collect=all` widens that.
- A `# zizmor: ignore[...]` comment or a `zizmor.yml` rule hides a finding. Read the diff for new ones.
- The default persona is `regular`. `--persona=pedantic` shows more. Use it for a new workflow, not as a gate.

## Shell of a step
| `shell:` | What runs | Consequence |
|---|---|---|
| not set, Linux and macOS | `bash -e {0}` | a failure on the left of a pipe is lost |
| `bash` | `bash --noprofile --norc -eo pipefail {0}` | pipes are covered |
| `pwsh`, `powershell` | `$ErrorActionPreference = 'stop'` first, `exit $LASTEXITCODE` last | a native failure in the middle is lost |
| `cmd` | no fail-fast | check `%ERRORLEVEL%` after each command |
| a custom string with `{0}` | exactly that | you lose the defaults above |

The default on Windows runners is `pwsh`. A `run:` step without `shell:` in an OS matrix is two different programs.
Set `shell: bash` or `shell: pwsh` for all of them.

## Untrusted input
`${{ }}` is pasted into the script text before the shell starts. Quotes do not help.
```yaml
# wrong
- run: echo "${{ github.event.pull_request.title }}"
# right
- env:
    TITLE: ${{ github.event.pull_request.title }}
  run: printf '%s\n' "$TITLE"
```
Treat as untrusted: titles, bodies, comments, labels, commit messages, author names and emails, and branch names (`head_ref`).
The same holds for `actions/github-script`: read `process.env.TITLE`, do not paste the expression.
Values written to `$GITHUB_ENV` or `$GITHUB_PATH` from untrusted data can change later steps.

Local test of a step: copy the `run:` block to a temporary file, set `TITLE` to `"; echo INJECTED; "`, and run
it with the same shell flags as the table. If the block still contains `${{ }}`, first replace the expression with that value as plain text,
because the runner does the same. `INJECTED` may appear only inside the printed title.

## Triggers and permissions
1. `permissions:` at the top is `contents: read` or `{}`. Each job adds only what it uses. With no key, the repository default
   applies, and you cannot see it from the file.
2. `pull_request_target` and `workflow_run` run with secrets and a write token. They must never check out or run code from the
   pull request.
3. `secrets: inherit` hands every secret to the called workflow. Name the secrets instead.
4. A secret in an `if:` or in a command line can reach a log. Pass it through `env` to one step only.
5. A self-hosted runner on a public repository can be taken over by a pull request. Raise it with the human.

## Locking the actions
1. If `.github/workflows/actions.lock` exists, the workflow's actions must be in it. It is made by `gh actions-lock` and never edited by
   hand. It records the exact commit of each action and of the actions those use. If your change adds a `uses:`
   line, ask the human to rerun the extension.
2. The lockfile does not pin a called reusable workflow (`jobs.<id>.uses`). Pin that with a full commit SHA.
3. Without a lockfile, pin each `uses:` to a full 40-character commit SHA with the version in a comment. A tag or a short SHA can move.
4. Confirm that the SHA belongs to the action's own repository and to the version in the comment:
   `gh api repos/<owner>/<repo>/commits/<tag> --jq .sha`. The Forge guard refuses `gh`, so use the host's read-only GitHub
   tool or ask the human to run it. A commit from a fork can resolve under the parent's name.
5. SHA pinning does not cover actions called inside that action, and Dependabot alerts do not cover SHA-pinned actions.
6. Introducing the lockfile in a repository that has none is a proposal to the human.

## What local checks cannot prove
Triggers, permissions, environments, caches, concurrency and runner images are proved only by a real run. Say "not run" in the
report until a run on the pushed branch is green, and give the run's URL. Look at the run, not only its colour:
- a job with a false `if:` is skipped, and a skipped job can satisfy a required check
- `continue-on-error: true` turns a failure green
- a `paths:` filter can mean the workflow never started for this change
- a matrix with `fail-fast` cancels the other targets after the first failure, so they are not evidence

## Sources
- https://docs.github.com/actions/reference/workflows-and-actions/workflow-syntax
- https://docs.github.com/actions/reference/security/secure-use
- https://docs.github.com/actions/concepts/security/script-injections
- https://docs.github.com/actions/concepts/security/workflow-dependency-lockfiles
- https://github.com/rhysd/actionlint (usage), https://docs.zizmor.sh (usage, audits)
