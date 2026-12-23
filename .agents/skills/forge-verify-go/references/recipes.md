# Go recipes (read 2026-12-23, Go 1.27.5)

Replace `./pkg` and names. Quoting with single quotes works in sh and pwsh, not in cmd.exe.

## See what the build actually includes
```
go list -f '{{.ImportPath}} ignored={{.IgnoredGoFiles}} tests={{.TestGoFiles}} xtests={{.XTestGoFiles}}' ./...
go list -tags integration -f '{{.ImportPath}} {{.IgnoredGoFiles}}' ./...
```
- A changed file under `ignored` was not compiled, vetted, linted or tested by a run with the same tags.
- A changed package with empty `tests` and `xtests` has no test. A green `go test` says nothing about it.
- Directories named `testdata` and names that start with `.` or `_` never match `./...`.

## Prove a named test ran
```
go test -count=1 -v -run '^TestTransfer$' ./pkg
```
Find `--- PASS: TestTransfer`. For subtests use `-run '^TestTransfer$/^negative$'`. A wrong parent name gives
`[no tests to run]`. When the parent exists and the subtest name is wrong, the parent still passes, so
look for the `--- PASS: TestTransfer/negative` line.

## Data races
The detector reports only races on code that ran in that process.
1. Write a test where at least two goroutines reach the changed field at the same time. Release them together with a
   closed channel, and wait with a `sync.WaitGroup`.
2. Plant the mutant first: remove the lock, then run
   `go test -race -count=20 -run '^TestConcurrentX$' ./pkg`. It must print `WARNING: DATA RACE`.
3. Restore the lock and run the same command. It must pass.
4. If step 2 stays green, the test does not overlap the accesses. Fix the test, not the count.

A race run is not a proof that no race exists. It says nothing about deadlocks or wrong ordering under a correct lock.
`t.Parallel` alone does not help when each test has its own data.

## Time and scheduling with `testing/synctest`
```go
func TestExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := newCache(time.Minute)
		c.Put("k", 1)
		time.Sleep(61 * time.Second) // fake clock, returns at once
		synctest.Wait()
		if _, ok := c.Get("k"); ok {
			t.Fatal("entry outlived its TTL")
		}
	})
}
```
- Time moves only when every goroutine in the bubble is durably blocked.
- Waiting on a mutex, on network I/O or on another process is not durable blocking. Use an in-memory fake.
- It does not explore interleavings. Keep the `-race` test as well.

## Goroutine leaks
- goleak: call `goleak.VerifyTestMain(m)` from `TestMain`. `VerifyNone(t)` gives wrong results with `t.Parallel`.
- Go 1.27 `goroutineleak` profile: `pprof.Lookup("goroutineleak")`, or `/debug/pprof/goroutineleak` on a debug server you
  own. It misses goroutines blocked on something still reachable from a global or from a runnable goroutine.
- Mutant: delete the `cancel()` or `close(ch)` call. The check must then report the goroutine.

## Fuzzing
```
go test -run '^$' -fuzz '^FuzzDecode$' -fuzztime 60s ./pkg
```
- `-fuzz` needs exactly one package and must match exactly one target. More than one match fails.
- Always set `-fuzztime`. The default runs until a failure or an interrupt.
- `execs` near zero means the target is too slow or blocked. A corpus `total` that never grows past the seeds
  means inputs are rejected early. Add seeds with `f.Add` that reach the parser.
- A crash writes a file under `testdata/fuzz/FuzzDecode/`. Commit it. Plain `go test` then replays it forever.
- Assert a property (round trip, no panic plus an error for bad input). A body that only calls the function finds
  panics and nothing else.
- Never point a fuzz target at a real service, a home directory or a shared database.

## Property tests with rapid
- rapid saves a minimised failing case and runs it again next time. Also add it as a plain table case, so it
  survives a change of the generator.
- `RAPID_CHECKS=10000` raises the count for a whole run. In pwsh set `$env:RAPID_CHECKS = '10000'` first.
- Log or assert the share of generated values that pass your filter. A generator that yields only empty
  slices passes every property.

## Public API
```
apidiff -w old.api example.com/mod/pkg      # on the base commit
apidiff -incompatible old.api example.com/mod/pkg   # on the change
```
- Empty output means no incompatible change was found. The exit code is 0 either way.
- Run both commands from the directory that holds the module's `go.mod`. Elsewhere `-w` reads the module cache.
- `gorelease -base=v1.4.0 -version=v1.5.0` checks the whole module. Without `-version` it only suggests a version.
- Neither sees behaviour. A changed error value or a new nil return needs a test.

## Dependencies
1. `go mod tidy -diff`: exit 0 means `go.mod` and `go.sum` are tidy.
2. `go mod verify`: the module cache matches `go.sum`. It does not check your `vendor` directory.
3. `govulncheck -test ./...`, then repeat with `-tags <set>`. One run covers one GOOS, GOARCH and tag set.
4. A new module in `go.mod` is a proposal to the human. Give its purpose, its transitive count from `go mod graph` and an alternative.

govulncheck needs network access to its database. With no network it fails, and that is BLOCKED.

## Mutation testing with gremlins
```
gremlins unleash --diff origin/main --fail-on lived ./pkg
```
- Check `gremlins unleash --help` for the accepted `--fail-on` values in the installed version. It is a 0.x tool.
- Files outside the current build tags count as not covered. Pass `--tags`.
- `TIMED OUT` is not a kill. Exit 0 with zero mutants in scope is not a pass.
- Without gremlins, plant the two mutants from `SKILL.md` by hand, run the test, then restore the file.
