# Go tools (versions read 2026-12-23)

Version cells updated 2026-12-25; the behaviour notes keep the read date of this file.

Recheck every version older than six months before you rely on it. The project's pinned version wins over
this table. Go tool facts below come from official documents and source, not from a local run.

| Tool | Version, date | Command | Finds | Misses |
|---|---|---|---|---|
| Go toolchain | 1.27.5, 2026-12-08 | `go version` | | |
| gofumpt | v0.12.0, 2026-09-07 | `gofumpt -l .` | format drift | anything semantic |
| staticcheck | v0.8.2, 2026-10-12 | `staticcheck ./...` | bugs, dead code, deprecated APIs | files excluded by tags; use `-tags` |
| golangci-lint | v2.16.0, 2026-12-09 | `golangci-lint run ./...` | what the enabled linters find | everything a linter outside the config would find |
| rapid | v1.3.0, 2026-03-30 | `go test -rapid.checks=10000` | property violations, state machine bugs | inputs the generator never builds |
| gremlins | v0.10.2, 2026-12-24 | `gremlins unleash ./pkg` | assertions that catch nothing | files outside the build tags; still 0.x |
| goleak | v1.3.0, 2023-10-24 | `goleak.VerifyTestMain(m)` | goroutines alive after the tests | leaks in processes you do not test |
| govulncheck | v1.11.0, 2026-12-10 | `govulncheck ./...` | known advisories on reachable calls | calls through reflection; other build configurations |
| apidiff, gorelease | x/exp, 2026-12-21 | see recipes | incompatible exported API | behaviour changes; `apidiff` ignores internal packages |

goleak has had no release since 2023. Treat it as stable but slow moving. Go 1.27 made the built-in
`goroutineleak` profile generally available, so a new project can use that first.

## Exit codes
| Tool | Codes |
|---|---|
| `go test`, `go vet`, `go build` | 0 ok, non-zero on any failure |
| `golangci-lint run` | 0 ok, 1 issues, 2 warning in test, 3 failure, 4 timeout, 5 no Go files, 6 no config found, 7 error logged |
| `gremlins unleash` | 0 ok **and also when no mutant was in scope**, 10 efficacy threshold, 11 coverage threshold, 12 a `--fail-on` status, 19 nothing judged, 20 `--diff` files not walked, 130 interrupted |
| `govulncheck` text mode | non-zero when a vulnerable call is reachable; `-format json`, `sarif` and `openvex` always 0 |
| `go mod tidy -diff` | non-zero when `go.mod` or `go.sum` would change |
| `apidiff` | 0 even with incompatible changes |
| `gorelease` | non-zero on an incompatible change for a proposed version v1 or later, not for v0 |

The gremlins rule that surviving mutants exit 0 without a threshold or `--fail-on` is inferred from its exit
code document. Read the `LIVED` lines instead of trusting the code.

## Test cache
`go test ./...` and any run that names packages may reuse a stored pass and print `(cached)`. Only these flags keep
a run cacheable: `-benchtime -coverprofile -cpu -failfast -fullpath -list -outputdir -parallel -run -short -skip
-timeout -v`. Any other test flag, and `-count=1` by convention, forces a real run. A test that reads a
database or a network service can be stale in the cache.

## Vet inside `go test`
It runs only `atomic, bools, buildtag, directive, errorsas, ifaceassert, nilfunc, printf, stdversion,
stringintconv, tests`. `copylocks`, `lostcancel`, `loopclosure` and `unusedresult` need `go vet` or `-vet=all`.

## golangci-lint v2
- The config needs `version: "2"`. Without a config the `standard` set runs: errcheck, govet, ineffassign,
  staticcheck, unused.
- Output is capped: `max-issues-per-linter` 50 and `max-same-issues` 3. A short list is not a complete list. Set both to
  0 on the command line when you count issues: `--max-issues-per-linter=0 --max-same-issues=0`.
- `run.build-tags` is empty by default, so tagged files are not linted. Pass `--build-tags <set>`.
- Formatters are checked by `run` only when listed under `formatters`.
- Forge already runs `golangci-lint` on edited files and protects `.golangci.*`. A config change is a human PR.

## Platforms
| Feature | Linux | macOS | Windows |
|---|---|---|---|
| `-race` | amd64, arm64, ppc64le, s390x, loong64; needs cgo and a C compiler | amd64, arm64; no C compiler needed | amd64 only, with cgo and the mingw-w64 runtime v8 or later; arm64 is not listed |
| coverage-guided `-fuzz` | amd64, arm64 | amd64, arm64 | amd64, arm64 |
| govulncheck, golangci-lint, gremlins | yes | yes | yes |

The Go command help also lists linux/riscv64 for `-race`, while the race detector page does not. Test before you rely on it.
Race runs use 5 to 10 times the memory and 2 to 20 times the time.

Set an environment variable for one command:
- sh: `CGO_ENABLED=1 GOOS=windows go vet ./...`
- pwsh: `$env:GOOS = 'windows'; go vet ./...; Remove-Item Env:GOOS`
Cross `go vet` with cgo files needs a cross C compiler. Set `CGO_ENABLED=0` and note which files that skips.

## Sources
- https://go.dev/doc/devel/release and https://go.dev/doc/go1.27
- https://pkg.go.dev/cmd/go (cache rules, vet subset, `-fuzz`, `go list` fields)
- https://go.dev/doc/articles/race_detector and https://go.dev/doc/security/fuzz/
- https://pkg.go.dev/golang.org/x/vuln/cmd/govulncheck
- https://github.com/golangci/golangci-lint (`pkg/exitcodes`, `.golangci.reference.yml`)
- https://github.com/go-gremlins/gremlins (exit code and status documents)
- https://github.com/uber-go/goleak, https://github.com/flyingmutant/rapid
- https://pkg.go.dev/golang.org/x/exp/cmd/apidiff, https://pkg.go.dev/golang.org/x/exp/cmd/gorelease
- Module versions: https://proxy.golang.org
