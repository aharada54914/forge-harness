---
name: forge-verify-typescript
description: Choose, order and check the verification of a TypeScript or JavaScript change on Node, covering types, type-aware lint, node:test and Vitest, properties, race conditions, fuzzing, mutation testing, public types and npm supply chain, and detect runs that pass without testing anything. Use for any change to .ts, .tsx, .js, .mjs or .cjs code, tsconfig, package.json or a lockfile.
license: Apache-2.0
compatibility: The Node.js version and package manager of the project under test; fuzzing with Jazzer.js needs an x64 or Apple silicon host.
metadata:
  pack: forge-core
  version: 6.0.0
---

# forge-verify-typescript

Prove a TypeScript or JavaScript change. Exit code 0 is a claim, not proof. Read `.agents/skills/forge-gate/SKILL.md` first: it holds the rule that a check must fail before it counts. For browser code, also use `.agents/skills/forge-verify-web/SKILL.md`.

## Start from the project

1. List the change: `git status --short`, then `git diff --name-only BASE...HEAD`. BASE is the branch the change merges into.
2. Read `package.json` scripts, the lockfile name (it tells you the package manager), every `tsconfig*.json`, the lint and test configuration, and the CI workflow.
3. Run the project's own script for each step below. Use the commands here only to narrow a run or when no script exists. `npx --no-install TOOL` runs an installed tool and never adds one. Do not write `npx --no TOOL`: npm 11.20 read the tool name as the flag's value, ran npm itself and exited 0.
4. Do not install a tool, edit a configuration, add an ignore comment or loosen a threshold to get a pass. Propose it to the human with the risk it covers, and mark that risk unverified.

## Checks, cheapest first

If `package.json` or a lockfile changed, do row 10 first, then 1 to 4. Otherwise run 1 to 4 for every change. Run 5 to 8 when the risk in the row applies. Run 9 when the change adds a branch, a boundary, or logic for money, access or data loss. Without StrykerJS, plant three mutants by hand in the changed lines. Stop at the first failure, fix it, and start again. TSCONFIG is each project file that lists a changed file; test files often belong to a different one, or to none.

| # | Risk | Command | Proof |
|---|---|---|---|
| 1 | Types | `npx --no-install tsc -p TSCONFIG --noEmit`; for a root with `references`, `npx --no-install tsc -b --noEmit --force` | Exit 0, and the changed file is in `tsc -p TSCONFIG --listFilesOnly` |
| 2 | Floating promises, unsafe `any` | The project's ESLint, Oxlint or Biome script | Exit 0 with warnings denied, and the changed file was linted |
| 3 | Logic | The test file for the change, then the module | The new test failed before the change and passes after it |
| 4 | Regressions | The full test script; for Vitest add `--allowOnly=false --update=none --retry=0` | Test count is not lower than on BASE; skipped, todo and only are explained |
| 5 | Invariants: parsers, encoders, money, ordering, state | fast-check property, or model-based commands for state | The seed is recorded and a mutant of the invariant fails |
| 6 | Concurrency: shared state across `await`, retries, caches | fast-check `scheduler`, and a barrier test for a known interleaving | The test fails when the guard is removed |
| 7 | Untrusted input | Boundary test with hostile values, then Jazzer.js | Executions are above 0 and the corpus is kept |
| 8 | Public API of a package | `publint --strict`, `attw`, type tests against the packed tarball | Results come from the tarball, not from `src` |
| 9 | Tests too weak | StrykerJS on the changed lines only | No unexplained survivor, and more than 0 mutants |
| 10 | Dependencies | `npm ci`, `npm audit signatures`, `npm audit`, lockfile diff | Every new package, script and maintainer change is explained |

Commands and recipes for 5 to 9 are in `references/recipes.md`, and for 10 in `references/supply-chain.md`.

## False passes

| Command | Passes without testing when | Detect it |
|---|---|---|
| `tsc --noEmit` | The root has `"files": []` with `references`: nothing is checked. Or `include` misses the file, `skipLibCheck` skips your own `.d.ts`, or `@ts-nocheck` is present | `--listFilesOnly` must name the file; search the diff for `@ts-nocheck`, `@ts-ignore` and `as any` |
| `tsc` with two compilers | `tsc` is TypeScript 7 while lint uses an aliased 6 | Print `npx --no-install tsc --version` and `npm ls typescript` |
| Running `.ts` in Node, Vitest or esbuild | Types are stripped, not checked | Step 1 is always separate |
| `oxlint` | Warnings exit 0; type-aware rules are off without `--type-aware` | Add `--deny-warnings`; plant a floating promise |
| `eslint` | Warnings exit 0; unsupported TypeScript only logs a warning | `--max-warnings 0`; read the first lines of output |
| `node --test` | Zero matches exit 0. A file with no tests counts as 1 passed. Default patterns do not include `*.spec.*` | Read `tests N`; a test named after a file path is an empty file |
| `node --test` filters | `--test-only` and `--test-name-pattern` leave tests out and exit 0; a failing `todo` exits 0 | Compare `tests`, `skipped` and `todo` with BASE |
| `node --test` coverage | `--test-coverage-lines` does nothing without `--experimental-test-coverage`; files never loaded are absent | Require a coverage table that lists the changed file |
| `vitest run` | `-t` matching nothing and `--changed` with no related test exit 0. `.only` is allowed when `CI` is unset. A missing snapshot is written and passes | Add the flags from row 4; read `Tests N passed`, `skipped` and `Snapshots N written` |
| `vitest` types and retries | `expectTypeOf` is not checked without `--typecheck`, even when it is wrong; a test that passed on retry shows only in the verbose reporter | Use `*.test-d.ts` with `--typecheck`; run `--retry=0 --reporter=verbose` |
| Any test | It has no assertion, a loop over an empty array, or a `catch` that swallows the failure | `t.plan(n)` or `expect.requireAssertions`; plant the mutant |
| fast-check | The predicate returns nothing instead of a boolean, or a time limit cut the run short | Assert inside the predicate; await `fc.assert`; count runs once |
| StrykerJS | `thresholds.break` is null: exit 0 with every mutant alive. `--incremental` reuses old results | Read killed, survived and no coverage; `--force` after helper or dependency changes |
| Pipelines | The last command's exit code hides an earlier failure | Run the check alone and read its own exit code |

## Mutants worth planting

- Delete one `await` in front of a write or a lock. Type-aware lint, or a scheduler test, must fail.
- Replace a validated parse with a cast: `Schema.parse(input)` becomes `input as T`. The compiler stays green, so only a hostile-input test can kill it.

## Stop and report

- Stop when each risk you named has a passing check that killed a mutant, and the full test script passes once on the final tree. More runs of the same check add nothing.
- Stop and ask when a check needs a new dependency, a configuration change, network access beyond the registry, or fails on BASE too.
- Report each command, exit code, count, seed, mutant and result. List every risk you did not verify and why. "Tests pass" is not a report.

References: `references/tools.md` (versions, limits, platforms), `references/recipes.md`, `references/supply-chain.md`.
