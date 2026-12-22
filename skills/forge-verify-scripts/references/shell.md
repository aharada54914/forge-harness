# Shell scripts (read 2026-12-23)

Recheck every version older than six months before you rely on it. "Measured" means run on macOS 27.2.1 with
`bash` 3.2.57 and 5.3.9 on that date.

## Tools
| Tool | Version, date | Command | Finds | Misses |
|---|---|---|---|---|
| bash parser | the shell itself | `bash -n f.sh` | syntax errors, exit 2 (measured) | wrong commands, unset variables, version differences at run time |
| shellcheck | v0.12.0, 2026-12-03 | `shellcheck -x -s bash f.sh` | quoting, masked exit codes, portability | sourced files without `-x`, wrong logic |
| shfmt | v3.15.0, 2026-12-01 | `shfmt -d .` | format drift and parse errors | everything else |
| bats-core | v1.14.0, 2026-07-21 | `bats --print-output-on-failure tests` | behaviour you assert | anything not asserted |

shellcheck exit codes: 0 clean, 1 findings, 2 a file could not be read, 3 bad syntax on the command line, 4 bad option.
All four are maintained. bats runs in `bash`, so on Windows it needs Git for Windows or WSL.

On Windows, `bash` may start WSL or Git for Windows, depending on PATH. They see different paths and tools. Print
`uname -s` at the start of the run and write it in the report.

## Header
```bash
#!/usr/bin/env bash
set -euo pipefail
```
This is a safety net, not proof. All of these still pass (measured on both versions):
```bash
check() { false; echo "continued"; }
if check; then echo "ok"; fi            # set -e is off inside check
f() { local x=$(false); echo "$?"; }    # prints 0
while read -r l; do :; done < <(false)  # exit code lost
! true                                  # a negated command never stops the script
```
Write these instead:
```bash
local x
x=$(cmd)                                # now set -e sees the failure
cmd > "$tmp/list"                       # stops here if cmd fails
while IFS= read -r l; do :; done < "$tmp/list"
```
A plain `sh` script has no portable `pipefail` on older systems. Write to a file and check each command.

## bash 3.2 on macOS
macOS ships `/bin/bash` 3.2. `#!/usr/bin/env bash` picks whichever is first on PATH, so test both.
| Construct | On 3.2 (measured) |
|---|---|
| `declare -A map` | prints an error, the script goes on, exit 0 |
| `mapfile -t a < f` | command not found, the script goes on, exit 0 without `set -e` |
| `"${a[@]}"` with an empty array under `set -u` | "unbound variable"; write `${a[@]+"${a[@]}"}` |
| `${x,,}` | bad substitution; use `tr '[:upper:]' '[:lower:]'` |

Run the test suite with `/bin/bash path/to/script.sh`, not only through the shebang.

## GNU and BSD tools
| Command | macOS 27.2.1 (measured) | Portable form |
|---|---|---|
| `sed -i 's/a/b/' f` | fails | `sed 's/a/b/' f > "$tmp" && mv "$tmp" f` |
| `date -d '1 day ago'` | fails | compute in node or another runtime the project has |
| `stat -c %s f` | fails | `wc -c < f` |
| `grep -P` | fails | `grep -E`, or a runtime's regular expressions |
| `base64 -w0` | works here | `base64 < f \| tr -d '\n'` |
| `readlink -f`, `xargs -r`, `timeout`, `sha256sum` | work here | probe with `command -v` and one real call first |

The last two rows were measured on this release only. Probe them on the oldest macOS release you support. On a GNU system these commands all work, so a green Linux CI run says nothing about macOS.

## Behaviour test without a framework
```bash
tmp=$(mktemp -d)
mkdir "$tmp/bin"
printf '#!/bin/sh\nexit 1\n' > "$tmp/bin/git"
chmod +x "$tmp/bin/git"
if PATH="$tmp/bin:$PATH" bash ./release.sh "$tmp/out dir"; then
  echo "FAIL: a failing git was ignored"; exit 1
fi
[ ! -e "$tmp/out dir/published" ] || { echo "FAIL: later step ran"; exit 1; }
```
- A stub on PATH does not replace a command called by absolute path or a shell builtin.
- Give the script a directory whose name has a space. That one case finds most quoting errors.
- For a script that deletes, run it once with the target variable empty. `rm -rf "$dir/"*` with an empty `dir` hits `/`.
  Guard with `: "${dir:?}"` and test that the guard stops the script. Do that run only against a stubbed `rm`.

## bats
Measured with bats 1.13.0: these tests all pass and prove nothing.
```bash
@test "negation in the middle" { ! true; true; }
@test "run without a check"    { run false; }
@test "pipe"                   { false | true; }
@test "skipped"                { skip later; false; }
```
- Use `run -0 cmd`, `run -3 cmd` or `run ! cmd` (bats 1.5 or later, with `bats_require_minimum_version 1.5.0`).
- An empty file and a filter with no match both print `1..0` and exit 0. In CI compare the plan with a minimum:
  `bats --count tests` prints the number of tests.
- `run` executes in a subshell, so variables set by the function are lost. Call the function directly to test them.
- A `for` loop around `@test` registers one test only.

## Idempotence
1. Run the script twice. Compare the resulting tree: `diff -r first second`.
2. Stop it after each step that writes, by making the next command fail with a stub. Run it again from that state.
3. The final tree must equal the tree of one clean run.

## Sources
- https://www.gnu.org/software/bash/manual/ (the `set` builtin, exceptions to `-e`)
- https://github.com/koalaman/shellcheck, https://github.com/mvdan/sh
- https://bats-core.readthedocs.io (gotchas, writing tests)
