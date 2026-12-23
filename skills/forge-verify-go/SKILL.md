---
name: forge-verify-go
description: Choose, order and trust the checks for a Go change (types, logic, invariants, data races, untrusted input, public API, build tags, dependencies) and detect the runs that pass without testing anything. Use for any change to .go files, go.mod, go.sum, go.work or Go test data.
license: Apache-2.0
compatibility: Node.js >= 24.22.3; the Go toolchain named by go.mod; optional golangci-lint v2, govulncheck, gremlins when the project already uses them
metadata:
  pack: forge-core
  version: 6.0.0
---

# forge-verify-go

A check counts only after it failed on the unfixed code and killed a planted mutant. That
rule lives in `.agents/skills/forge-gate/SKILL.md`. This skill picks the Go checks and says how each can lie.

## Start from the project
1. Read `go.mod` (`go` and `toolchain` lines), `go.work`, `.golangci.*`, `Makefile` or `Taskfile`, and the CI
   workflow. CI's commands, tags and GOOS list are the baseline. Run those before any command below.
2. Find every module: `git ls-files -co --exclude-standard "*go.mod"`. `./...` stops at a nested `go.mod`, so repeat per module.
3. Find build tags: `git grep --untracked -nE "^//go:build" -- "*.go"`, and file names such as `x_windows.go` or `x_arm64.go`.
   Write down each tag set, GOOS and GOARCH the change touches.
4. If a tool is not installed or not in the project, report the gap, continue with the next step and propose the tool to the
   human at the end. Never add a dependency, lower a threshold or edit `.golangci.*` on your own.

## Always, cheapest first (stop at the first failure and fix it)
1. `gofmt -l .` prints nothing (or `gofumpt -l .` if the project uses it). Read the output: a listed file is a failure.
2. `go build ./...`, then `go vet ./...`. A module with one `main` package leaves a binary behind; delete it. Repeat both with `-tags <set>` for each touched tag set.
3. `go test -count=1 -run '^TestName$' ./changed/pkg` for the test you wrote.
4. `golangci-lint run ./...` when a config exists. If the base commit already has findings, compare and add none.
5. `go test -count=1 -shuffle=on ./...`. Add `-race` when the platform supports it (see False passes).

## Then by risk (run only the rows the change touches)
| The change touches | Add | Counts as proof when |
|---|---|---|
| Branches, arithmetic, parsing | table test with boundary cases; gremlins on the package if present | the test fails when you revert the fix, and boundary mutants die |
| An invariant (round trip, ordering, conservation) | property test with the library already in use | the property fails on a planted mutant and the case count is printed |
| Goroutines, channels, locks, shared maps | `go test -race -count=20 -run '^TestName$' ./pkg`; `testing/synctest` for time | the test really runs the two accesses concurrently |
| Goroutine lifetime | goleak or the `goroutineleak` profile | the leak is reported when you remove the cancel or close |
| `unsafe`, cgo, assembly | `go test -race ./pkg` (it also turns on pointer checks); without race support use `-gcflags=all=-d=checkptr`; review the C side by hand | the changed path runs on each architecture you ship |
| Input from outside the process | `go test -run '^$' -fuzz '^FuzzName$' -fuzztime 60s ./pkg` | the log shows `execs` rising and the corpus `total` above your seed count |
| Exported names of a library | `apidiff -incompatible`, or `gorelease` before a tag | output is empty, or each break is intended and versioned |
| Build tags, GOOS, GOARCH | `go vet` with `GOOS`/`GOARCH` set for each target | every target compiles; behaviour is proved only where tests ran |
| `go.mod`, `go.sum` | `go mod tidy -diff`, `go mod verify`, `govulncheck ./...` in text mode | exit 0 on all three with the tag sets you ship |

## False passes: how each command succeeds without testing
| Command | It passes because | Detect it |
|---|---|---|
| `go test ./...` | the result came from the cache | `(cached)` on the line. Use `-count=1` |
| `go test ./...` | the package has no tests | `? pkg [no test files]` for a package you changed |
| `go test -run X` | no test name matches | `ok pkg [no tests to run]`. Run `-v` and find `--- PASS: TestName` |
| `go test` | the test called `t.Skip`, or `-short` skipped it | `-v` prints `--- SKIP`. Count skips and name them in the report |
| `go test`, `go vet`, linters | a build tag or `_windows.go` suffix excluded the file | `go list -f '{{.ImportPath}} {{.IgnoredGoFiles}}' ./...` lists your file |
| `go test -race` | the racing path never ran | see `references/recipes.md`. Without cgo the command fails with `requires cgo`; that is BLOCKED, not a pass |
| `go test` with a `Fuzz*` function | without `-fuzz` only the seed corpus runs | the output has no `fuzz: elapsed` line |
| `go test -fuzz X` | no fuzz target matches | `[no fuzz tests to fuzz]`, exit 0 |
| `go test` built-in vet | only a subset of analyzers runs | run `go vet ./...` separately |
| `govulncheck -format json` (also sarif, openvex) | these formats exit 0 with findings | use text mode for the exit code |
| `golangci-lint run` | `new`, `new-from-*`, `exclusions` or a tag hides the file; formatters run only if configured | `golangci-lint config path`, then plant one `errcheck` violation in the changed file |
| `gremlins unleash` | without a threshold or `--fail-on`, surviving mutants exit 0 | read the `LIVED` and `NOT COVERED` lines |
| `apidiff` | it exits 0 even when it lists breaks | check that `-incompatible` output is empty |

## Mutants worth planting
- Drop the `mu.Lock()` / `mu.Unlock()` pair on the changed field. The race test must report `DATA RACE`.
- Change `if err != nil { return err }` to `return nil` in the changed function. A unit test must fail.

## Stop when
Every tag set and module you touched passed uncached, each touched risk row has its proof, and the report
lists skips, unrun targets and missing tools. More runs of a check that already killed its mutant add nothing.

## References
- `references/tools.md`: versions, limits and platform differences. Open it before you propose or upgrade a tool, or set `GOOS` for one command.
- `references/recipes.md`: race, synctest, fuzz, leak, API and lint recipes. Open it for a concurrency, fuzz or API row.

## Exit codes
Report `0` pass · `1` a check failed · `2` blocked: a check that CI runs, or the proof for a touched risk row, could not run here ·
`3` unknown. A missing optional tool is a named gap, not a block.
