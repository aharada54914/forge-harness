# Rust tools (versions read 2026-12-23)

Version cells updated 2026-12-25; the behaviour notes keep the read date of this file.

Recheck every version older than six months before you rely on it. The project's pinned version wins over this
table. "Measured" means run with cargo 1.94.1 on macOS on that date. Everything else comes from official documents.

| Tool | Version, date | Minimum Rust | Finds | Misses |
|---|---|---|---|---|
| Rust stable | 1.101.0 | | | |
| cargo-nextest | 0.9.154, 2026-12-14 | 1.91 | failing tests, faster, one process per test | doctests |
| proptest | 1.12.0, 2026-10-10 | 1.88 | property violations, with shrinking | inputs the strategy never builds |
| quickcheck | 1.1.0, 2026-02-10 | 1.85 | property violations | same |
| cargo-mutants | 27.1.0, 2026-06-02 | 1.88 | code no test constrains | macro output, code behind cfg |
| cargo-fuzz | 0.13.2, 2026-06-09 | nightly | crashes, sanitizer errors | logic errors you do not assert |
| bolero | 0.13.7, 2026-10-03 | 1.68 | one harness for fuzz and property engines | as the engine |
| loom | 0.7.3, 2026-11-08 | 1.73 | ordering bugs in small models | load buffering, `SeqCst` subtleties, code beyond the bounds |
| shuttle | 0.9.12, 2026-12-11 | | concurrency bugs in larger models | any schedule it did not sample |
| Miri | nightly component | nightly | undefined behaviour and races on executed paths | paths not run, FFI, networking |
| Kani | 0.69.0, 2026-12-22 | own toolchain | panics, overflow, some undefined behaviour within bounds | concurrency, inline assembly, inputs past the bound |
| cargo-llvm-cov | 0.9.4, 2026-12-06 | 1.87 | lines never run | whether anything is asserted |
| cargo-semver-checks | 0.52.0, 2026-12-02 | 1.93 | many API breaks | type changes in fields and parameters, behaviour |
| cargo-hack | 0.6.48, 2026-12-09 | 1.85 | feature sets that do not compile | behaviour |
| cargo-deny | 0.22.3, 2026-12-03 | 1.95 | advisories, licences, bans, sources | unknown malicious code |
| cargo-audit | 0.23.0, 2026-11-10 | 1.88 | RustSec advisories in `Cargo.lock` | crates with no advisory |
| cargo-vet | 0.10.5, 2026-12-11 | 1.86 | crates nobody audited | quality of the audit |
| cargo-careful | 0.4.10, 2026-04-01 | recent nightly | library debug assertions | most of what Miri finds |
| insta | 1.49.0, 2026-10-03 | 1.66 | output drift | a wrong snapshot that was accepted |
| cargo-machete | 0.10.1, 2026-11-16 | | unused dependencies, by text search | crates used only through macros |

All of them had a release in 2026. Pin nextest at 0.9.150 or later because of advisory GHSA-vc25-qg58-w57c.
A tool whose minimum Rust is above the project's toolchain needs its own toolchain. That is a proposal, not a default.

## Exit codes
| Command | Codes |
|---|---|
| `cargo test` | 0 pass, 101 failure (measured). A filter that matches nothing is 0 (measured) |
| `cargo clippy` | 0 with warnings, 101 with `-- -D warnings` (measured) |
| `cargo nextest run` | 0 pass, 4 no tests ran (default since 0.9.85), 5 rerun has tests outstanding, 100 tests failed, 101 build failed |
| `cargo mutants` | 0 all caught, 1 usage, 2 missed, 3 timeout, 4 baseline failed, 5 diff does not match the tree, 6 invalid diff, 70 internal |
| `cargo semver-checks` | 0 no deny-level break, 100 break found, 101 could not complete (treat as BLOCKED) |
| `cargo deny check` | bit set: 1 advisories, 2 bans, 4 licences, 8 sources |

## Platforms
| Tool | Linux | macOS | Windows |
|---|---|---|---|
| Miri | yes | yes | yes, but use `--target x86_64-unknown-linux-gnu`; the Linux target is better supported |
| Kani prebuilt | x86_64 | x86_64, aarch64 | not in the supported list |
| cargo-fuzz | x86_64, aarch64 | x86_64, aarch64 | official documents disagree, see below |
| ThreadSanitizer | x86_64, aarch64 | x86_64, aarch64 | no |
| AddressSanitizer | x86_64, aarch64 | x86_64, aarch64 | not in the official target list |
| nextest, cargo-mutants, loom, shuttle, proptest | yes | yes | yes |

The cargo-fuzz README says Unix only. The Rust Fuzz Book says Windows works through the MSVC AddressSanitizer.
On Windows, run the fuzz job in a Linux CI runner or container, or report BLOCKED.

`NAME=value command` works in sh only. In pwsh write `$env:RUSTFLAGS = '--cfg loom'` first and
`Remove-Item Env:RUSTFLAGS` afterwards.

## Rules that surprise
- `RUSTFLAGS` in the environment replaces `build.rustflags` from `.cargo/config.toml`; it does not add to it (measured).
  A loom or sanitizer run can lose flags the project needs. Repeat them in the variable.
- cargo-mutants does not understand cfg, does not mutate macro output, and ignores rustflags from
  `.cargo/config.toml`. With `--test-tool=nextest` a mutant that only a doctest kills is reported as missed.
- `cargo semver-checks` turns on all features except names such as `unstable`, `nightly`, `bench`, `no_std` and names
  that start with `_` or `unstable-`. Pass `--all-features` or `--features` to change that.
- Forge already runs `rustfmt`, `cargo clippy` without `-D warnings`, and `cargo check` without extra features on edited
  files. That covers the default feature set only.

## Sources
- https://doc.rust-lang.org/cargo/commands/cargo-test.html, https://doc.rust-lang.org/clippy/usage.html
- https://nexte.st/docs/running/, https://mutants.rs/exit-codes.html
- https://github.com/rust-lang/miri, https://docs.rs/loom, https://github.com/awslabs/shuttle
- https://model-checking.github.io/kani/install-guide.html and its limitations pages
- https://github.com/rust-fuzz/cargo-fuzz, https://rust-fuzz.github.io/book/cargo-fuzz/setup.html
- https://doc.rust-lang.org/nightly/unstable-book/compiler-flags/sanitizer.html
- https://github.com/obi1kenobi/cargo-semver-checks, https://github.com/taiki-e/cargo-hack
- https://github.com/EmbarkStudios/cargo-deny, https://github.com/RalfJung/cargo-careful
- Crate versions: https://crates.io
