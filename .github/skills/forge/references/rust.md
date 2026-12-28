# Rust

## Detect
Read Cargo.toml workspace members, features and toolchain pin.

## Static checks
Use cargo fmt --check and cargo clippy --locked --offline --all-targets.

## Exercise
Run cargo test --locked --offline --workspace including doctests. Check default and supported minimal feature sets separately. Bound loom schedules or Miri inputs for unsafe changes.

## Failure example
An inclusive bound accepts index len. Exercise empty and last-valid inputs and require rejection at len.

## Boundary
Inspect build.rs and procedural macros. Record ignored tests and exploration limits.

## Coverage
Follow [verification](verification.md). Inventory router registrations such as `axum`, `clap` subcommands, and the public API.
Smoke each entry with `cargo test --locked --offline --tests` under `tests/`.
Use `proptest`, `cargo-fuzz` and `Kani` from [recipes](rust/recipes.md) only when already installed; otherwise report the missing tool.

## Further recipes
- [recipes](rust/recipes.md)
- [tools](rust/tools.md)
