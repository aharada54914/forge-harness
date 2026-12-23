---
name: forge-verify-rust
description: Choose, order and trust the checks for a Rust change (types, logic, invariants, data races, unsafe code, untrusted input, public API, features and cfg, dependencies) and detect the runs that pass without testing anything. Use for any change to .rs files, Cargo.toml, Cargo.lock, build scripts or crate features.
license: Apache-2.0
compatibility: Node.js >= 24.22.3; the toolchain in rust-toolchain.toml; optional nextest, cargo-mutants, Miri, loom or Kani when the project already uses them
metadata:
  pack: forge-core
  version: 6.0.0
---

# forge-verify-rust

A check counts only after it failed on the unfixed code and killed a planted mutant. That
rule lives in `.agents/skills/forge-gate/SKILL.md`. This skill picks the Rust checks and says how each can lie.

## Start from the project
1. Read `rust-toolchain.toml`, the root and member `Cargo.toml` (`[workspace]`, `[features]`, `[lints]`, `[[test]]`,
   `rust-version`), `.cargo/config.toml`, `.config/nextest.toml`, `Makefile` or `justfile`, and the CI workflow.
   CI's commands and feature sets are the baseline. Run those first.
2. List features and cfg: `git grep --untracked -nE "cfg(_attr)?\(|required-features" -- "*.rs" "*.toml"`. Write down each
   feature set and target the change touches. `--all-features` is right only when no two features exclude each other.
3. If a tool is not installed or not in the project, report the gap, continue with the next step and propose the tool to the
   human at the end. Never add a dependency, install a nightly, or edit `Cargo.toml` lints, `clippy.toml` or `rustfmt.toml` on your own.

## Always, cheapest first (stop at the first failure and fix it)
1. `cargo fmt --all --check`
2. `cargo check --workspace --all-targets`, then again with each touched feature set (`--features <crate>/<feature>`).
3. `cargo test -p <crate> <test_name>` for the test you wrote. The block of your crate must say
   `test <name> ... ok`. A gated test needs its `--features` here too.
4. `cargo clippy --workspace --all-targets -- -D warnings`, with the same feature sets. If the base commit already has
   warnings, compare and add none.
5. `cargo test --workspace` with the same feature sets. It includes doctests.
   If the project uses nextest: `cargo nextest run --workspace`, **and** `cargo test --workspace --doc`.

## Then by risk (run only the rows the change touches)
| The change touches | Add | Counts as proof when |
|---|---|---|
| Branches, arithmetic, parsing | unit test with boundary cases; `cargo mutants --in-diff FILE` if present (`references/recipes.md` builds FILE) | exit 0 and at least one mutant was tested |
| An invariant (round trip, ordering, conservation) | property test with the library in use (proptest, quickcheck) | the property fails on a planted mutant |
| Atomics, locks, channels, `Send`/`Sync` | loom for small primitives, shuttle for larger code, Miri or ThreadSanitizer for real runs | loom explored every schedule within the bounds you state |
| `unsafe`, raw pointers, FFI, `transmute` | `cargo +nightly miri test -p <crate>`; Kani for a bounded claim; a sanitizer for FFI | the changed `unsafe` block ran under the tool, and each `// SAFETY:` line names what was checked |
| Input from outside the process | `cargo +nightly fuzz run <target> -- -max_total_time=60`, or a property test over bytes | coverage grows past the seeds and no crash remains |
| Public items of a library | `cargo semver-checks`, plus a test for changed behaviour | exit 0 against the last release, or the break is intended and versioned |
| Features, cfg, targets | `cargo hack check --each-feature --no-dev-deps`, or each set by hand; `cargo check --target <t>` | every shipped set compiles, and tests ran on at least one |
| `Cargo.toml`, `Cargo.lock` | `cargo check --locked`; `cargo deny check` or `cargo audit` if present | exit 0, and each new crate was accepted by the human |

## False passes: how each command succeeds without testing
| Command | It passes because | Detect it |
|---|---|---|
| `cargo test <filter>` | no name matches; exit 0 | `running 0 tests` and `N filtered out` in every block. `--exact` needs the full path `module::tests::name` |
| `cargo test` at a root package | other workspace members are not selected | add `--workspace`. Look for a `Running` line for the changed crate |
| `cargo test` | a `[[test]]` with `required-features` is skipped in silence | `cargo test --test <name>` fails with an error when a feature is missing |
| `cargo test` | `tests/sub/x.rs` without a `main.rs` or `mod` line is never compiled | put a compile error in the file. The run must fail |
| `cargo test` | the test is `#[ignore]` | `ignored` count above 0. Run `cargo test -- --ignored` |
| `cargo test` | `#[should_panic]` without `expected` accepts any panic | give `expected = "..."` |
| `--all-targets`, `--lib`, nextest | doctests do not run | run `cargo test --doc` |
| `cargo check`, `clippy` | code behind a disabled feature or cfg is not compiled | repeat with that feature set. A misspelt cfg gives only a warning, so keep `-D warnings` |
| `cargo clippy` | warnings exit 0 | `-- -D warnings` exits 101 |
| nextest | `--no-tests=pass`, a profile `default-filter`, or retries hid a failure | read the summary for `skipped` and `flaky`; try `--ignore-default-filter` and `--retries 0` |
| `cargo mutants --in-diff FILE` | the diff has no mutable code, or cfg removed it | read `N mutants tested`. Exit codes: 2 missed, 3 timeout, 4 baseline failed |
| `cargo miri test` | one execution, and `#[cfg(miri)]` or `cfg_attr(miri, ignore)` removed the test | `running N tests` and the ignored count; add `-Zmiri-many-seeds` |
| loom | tests under `#[cfg(loom)]` do not exist without `--cfg loom`; `LOOM_MAX_DURATION` or `LOOM_MAX_PERMUTATIONS` ended the search early, still green | `running 0 tests`; with `LOOM_LOG=info`, no `Completed in N iterations` line |
| `cargo semver-checks` | it has no lint for the break, for example a changed parameter type | read the public diff as well |

## Mutants worth planting
- Change `Ordering::Release` to `Ordering::Relaxed` on the changed store. The loom or Miri test must fail.
- Change `<` to `<=` in the changed bound check. A unit test, or Miri for an `unsafe` index, must fail.

## Stop when
Every touched crate, feature set and doctest ran with a non-zero count, each touched risk row has its proof, and
the report lists ignored tests, unrun targets and missing tools. State bounds as bounds: Miri, loom, shuttle,
fuzzing and Kani never support the word "proved" without the limit next to it.

## References
- `references/tools.md`: versions, exit codes, platforms. Open it before you propose or upgrade a tool.
- `references/recipes.md`: loom, Miri, Kani, sanitizer, fuzz, feature and API recipes. Open it for those rows.

## Exit codes
Report `0` pass · `1` a check failed · `2` blocked: a check that CI runs, or the proof for a touched risk row, could not run here ·
`3` unknown. A missing optional tool is a named gap, not a block.
