# Rust recipes (read 2026-12-23)

`VAR=value cargo ...` is sh syntax. In pwsh set `$env:VAR = 'value'` first and remove it afterwards.
Commands with `+nightly` need a nightly toolchain. If the project has none, propose it and report BLOCKED.

## Prove a named test ran
```
cargo test -p mycrate --lib -- --exact ledger::tests::rejects_negative
```
- The output must say `running 1 test` and `test ledger::tests::rejects_negative ... ok`.
- `cargo test` prints one block per test binary. Most say `running 0 tests`. Look for the block of your crate.
- `cargo test -p mycrate -- --list` prints every test the build contains. A test that is absent was not compiled.

## Features and cfg
1. List them: `cargo metadata --no-deps --format-version 1` has `features` for each package.
2. With cargo-hack: `cargo hack check --each-feature --no-dev-deps --workspace`. Without dev-dependencies, a feature that a
   dev-dependency turns on cannot hide a missing one.
3. Without cargo-hack run three sets: `--no-default-features`, the default, and `--all-features`. Then add each set
   named in the CI workflow or in the crate documentation.
4. `--feature-powerset --depth 2` covers pairs. Use it only when two features touch the same code.
5. For another target: `rustup target list --installed`, then `cargo check --target <triple>`. A check compiles the code and proves
   nothing about behaviour.

## loom: small lock-free or lock-based primitives
```
RUSTFLAGS="--cfg loom" cargo test --test loom_queue --release
```
- The code under test must use loom's `Atomic*`, `Mutex`, `UnsafeCell` and `thread` when `cfg(loom)` is set. Code that
  still uses `std::sync` is invisible to the model and always passes.
- Keep two or three threads and a handful of operations.
- `LOOM_MAX_PREEMPTIONS=3` limits the search. Report it as "all schedules with at most 3 preemptions".
- `LOOM_MAX_DURATION` and `LOOM_MAX_PERMUTATIONS` stop the search and return success. Set `LOOM_LOG=info` and find
  `Completed in N iterations`. Without that line, report "partial exploration".
- `LOOM_MAX_BRANCHES` is different. Exceeding it fails the test.
- loom treats `SeqCst` accesses as `AcqRel` and does not explore load buffering. A pass is not a full proof under the Rust memory model.

## shuttle: larger concurrent code
Use it when loom does not finish. It samples random schedules, so report the iteration count, never "proved". On a
failure, save the printed schedule and replay it in a regression test.

## Miri: undefined behaviour in `unsafe`
```
cargo +nightly miri test -p mycrate -- ledger::
MIRIFLAGS="-Zmiri-many-seeds=0..16" cargo +nightly miri test -p mycrate -- queue::
cargo +nightly miri test -p mycrate --target s390x-unknown-linux-gnu
```
- The second command varies thread schedules and addresses. The third runs on a big-endian target.
- On Windows add `--target x86_64-unknown-linux-gnu`.
- Check `running N tests` and the `ignored` count. Tests with `#[cfg_attr(miri, ignore)]` are not evidence.
- FFI and network calls stop the run with "unsupported operation". Split the pure `unsafe` part from the call and test
  that part. Do not mark the whole test as ignored.
- `-Zmiri-disable-isolation` lets the program read the real clock and file system. Use it only on tests that need it.
- Under nextest each test is a separate process, so a race between two tests is not seen.

## Kani: a bounded claim about all inputs
```rust
#[cfg(kani)]
#[kani::proof]
#[kani::unwind(9)]
fn decode_never_panics() {
    let bytes: [u8; 8] = kani::any();
    let _ = decode(&bytes);
}
```
- Run `cargo kani --harness decode_never_panics`. Report it as "for every 8-byte input".
- `unwinding assertion` failed means the bound is too low. The other results are then undetermined. Raise the bound.
- A `kani::assume` that nothing satisfies makes every check pass. Add `kani::cover!()` after it and confirm
  that the report says `SATISFIED`.
- It checks code as sequential. Use loom for concurrency.

## Sanitizers: FFI and mixed C or C++
```
RUSTFLAGS="-Zsanitizer=address" cargo +nightly test -Zbuild-std --target HOST
RUSTFLAGS="-Zsanitizer=thread" cargo +nightly test -Zbuild-std --target HOST
```
- HOST is the `host:` line of `rustc -vV`. `-Zbuild-std` needs the nightly `rust-src` component. In pwsh, set
  `$env:RUSTFLAGS` first. `references/tools.md` lists the platforms.
- Pass `--target` even for the host, so build scripts are not instrumented.
- ThreadSanitizer does not support `atomic::fence` and can report false races there.
- `RUSTFLAGS` replaces the flags in `.cargo/config.toml`. Repeat any the project needs.
- Compile the C side with the same sanitizer, or errors inside it stay hidden.

## Fuzzing
```
cargo +nightly fuzz run decode -- -max_total_time=60
```
- Always give a limit. The default runs until a crash.
- Read `cov:` and `corp:` in the log. If `cov:` stops at the first lines, the input is rejected early. Add real samples to
  `fuzz/corpus/decode/`.
- A crash file lands in `fuzz/artifacts/decode/`. Copy its bytes into a normal `#[test]`, because CI may never run the fuzzer.
- No nightly or an unsupported platform: write a proptest over `Vec<u8>` instead and say so.

## Property tests
- Commit the `proptest-regressions` files. A strategy change can make an old seed produce another value, so also add the
  failing value as a plain test.
- `prop_assume!` that rejects most cases weakens the test. Generate valid values directly.

## Public API
- `cargo semver-checks` compares with the last version on crates.io. For an unpublished crate use
  `cargo semver-checks --baseline-rev <tag or commit>`.
- Exit 100 is a break, exit 101 means it could not finish. A higher version in `Cargo.toml` can make a break acceptable,
  so check what version it assumed.
- It misses changed parameter and field types. Add a small test in `tests/` that calls the public item as a user would.

## Mutation testing on the change
```
git add -N <each new file>
git diff --merge-base origin/main --output=target/change.diff
cargo mutants --in-diff target/change.diff
```
- This form includes uncommitted work. Without `git add -N` a new file is missing from the diff and gets no mutants. Do not use
  `>` instead of `--output`: Windows powershell 5.1 writes UTF-16.
- The diff must match the working tree. Otherwise the run exits 5.
- Zero mutants is "not measured". A test-only diff always gives zero.
- Without cargo-mutants, plant the two mutants from `SKILL.md` by hand, run the test, then restore the file.

## Dependencies
1. `cargo tree -d` shows duplicate versions. `cargo tree -i <crate>` shows who pulls a crate in.
2. `cargo check --locked` fails when `Cargo.lock` needs a change you did not commit.
3. `cargo deny check` reads `deny.toml`. A check that is absent from the project's config is not evidence of anything.
4. A new crate, a new `build.rs` and a new proc macro all run code at build time. Name them for the human.
