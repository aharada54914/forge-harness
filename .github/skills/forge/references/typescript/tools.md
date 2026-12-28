# Tools for TypeScript and JavaScript on Node

Version cells updated 2026-12-28; the behaviour notes keep the read date of this file.

Versions and behaviour were read on 2026-12-23 from the npm registry and the linked official documentation. Recheck any row when that date is more than six months old, and always prefer the version in the project's lockfile. Print it with `npm ls PACKAGE`.

A tool in this table is not permission to install it. Use what the project has. Propose the rest.

## Compilers and linters

| Tool | Version (released) | Command | Finds | Misses |
|---|---|---|---|---|
| typescript | 7.1.2 (2026-12-17) | `npx --no-install tsc -p TSCONFIG --noEmit` | Type errors in the files of one project | Runtime values, `any`, casts, files outside `include` |
| @typescript/typescript6 | 6.0.2 (2026-07-06) | `npx --no-install tsc6 --noEmit` | The same, with the TypeScript 6 programmatic API for tools | Same |
| typescript-eslint | 8.79.0 (2026-12-28) | `npx --no-install eslint . --max-warnings 0` | Floating promises, unsafe `any`, misused promises with typed rules | Files outside the typed project |
| oxlint | 1.100.0 (2026-12-28) | `npx --no-install oxlint --deny-warnings` | Fast syntactic rules; 60 of 62 typescript-eslint typed rules with `--type-aware` | Typed rules without `oxlint-tsgolint` or `tsrs` |
| @biomejs/biome | 2.6.12 | `npx --no-install biome ci .` | Format and lint in one pass | Whether it covers a typed rule depends on version and domain: plant a case |

### Which compiler is running

- TypeScript 7.0 shipped without a programmatic API. The announcement expects a new and different one in 7.1. This skill did not confirm that it is stable. TypeScript 7.0.2 exposes it only under `typescript/unstable/*`.
- typescript-eslint 8.79.0 declares `typescript >=4.8.4 <6.1.0`. A project on TypeScript 7 therefore needs a second compiler package for typed lint. From 8.78.0, `projectService: { EXPERIMENTAL_backend: 'tsgo' }` can take types from TypeScript 7.1.2 or later, but TypeScript 6 must still be installed as `typescript`.
- The documented pairing is `"typescript": "npm:@typescript/typescript6@^6.0.2"` plus `"@typescript/native": "npm:typescript@^7.0.2"`. Then `tsc` is version 7 and `import 'typescript'` is version 6. Print both before you trust either.
- If both compilers are in use, a type error may appear in only one. Report which one CI runs. That one decides.
- typescript-eslint only logs a warning for an unsupported compiler, unless its parser option `onUnsupportedTypeScriptVersion` makes it an error.
- Vue, MDX, Astro and Svelte files need TypeScript 6 tooling, and TypeScript 7 `tsc` does not check Angular templates. Use the framework's own checker.
- TypeScript 6 and 7 default to `strict: true` and `types: []`. An upgrade can remove global types without a configuration change.
- With TypeScript 6.0.3 and 7.0.2, naming a file while a `tsconfig.json` exists fails with TS5112. Do not answer it with `--ignoreConfig`: that checks the file under default options, not the project's.
- Oxlint `--type-check` reports type errors only in files it lints. Keep a separate `tsc`.

## Test runners

| Tool | Version (released) | Command | Finds | Misses |
|---|---|---|---|---|
| node:test | Bundled with Node | `node --test "test/**/*.test.js"` | Logic; rejections after a test ended fail the file | Types; empty files; unmatched globs |
| Vitest | 5.1.2 (2026-11-25), Node 22.12+, 24 or 26+ | `npx --no-install vitest run --allowOnly=false --update=none --retry=0` | Logic; unhandled rejections fail the run | Types without `--typecheck` |
| expect-type | 1.4.0 (2026-06-25) | Through `vitest --typecheck` or `tsc` | Wrong inferred public types | Runtime behaviour |
| tsd | 0.33.0 (2025-08-05) | `npx --no-install tsd` | Type assertions in `.test-d.ts` | No release since August 2025 when read |
| c8 | 12.0.0 | `npx --no-install c8 --all node --test` | Lines and branches never run | Whether an assertion checked them |

### Node details that change results

- Node type stripping is stable. It does no type checking, ignores `tsconfig.json` including `paths`, and does not run inside `node_modules`. `--experimental-transform-types` was removed in Node 26.
- The default test patterns are `*.test.*`, `*-test.*`, `*_test.*`, `test-*.*`, `test.*` and everything under `test/`. Files named `*.spec.*` need an explicit glob.
- Put globs in double quotes, so that Node expands them the same way on Windows, macOS and Linux.
- `--test-forbid-only` is documented from Node 26.14.0. On 26.13.1 it is a `bad option` and Node exits 9. That exit is not a finding. Check `node --help`.
- `--experimental-test-coverage` is experimental. `--test-coverage-include-all` (26.7) adds files that were never loaded. `--test-coverage-lines`, `--test-coverage-branches` and `--test-coverage-functions` need it.
- `--test-randomize` and `--test-random-seed` (26.1) are early development. Record the seed.
- `--test-rerun-failures FILE` treats tests as passed from an earlier state file. Do not use it for final proof.

### Vitest details that change results

- With `CI` unset, `.only` passes and new snapshots are written. The flags in the table remove both differences without an environment variable.
- `--dangerouslyIgnoreUnhandledErrors` and `passWithNoTests` hide failures. Search the configuration and scripts for them.
- `--typecheck` starts `tsc` from the path. Files named `*.test-d.ts` are checked and not executed.
- `--detectAsyncLeaks`, `--sequence.shuffle.tests` and `expect.requireAssertions` are off by default.

## Deep checks

| Tool | Version (released) | Finds | Misses | Platforms and status |
|---|---|---|---|---|
| fast-check | 5.0.1 (2026-12-17), Node 22.12+ | Broken invariants, with a shrunk example | Properties you did not write | All; active |
| @fast-check/vitest | 0.6.2 (2026-12-08) | Same, as Vitest tests | Same | Vitest 4.1 or 5 |
| @stryker-mutator/core | 10.3.0 (2026-12-27), Node 22+ | Tests that do not notice a change | Equivalent mutants need a human | All; active |
| @jazzer.js/core | 4.0.0 (2026-04-15) | Crashes, hangs, some injection patterns | Wrong answers without an oracle | Linux x64, macOS x64 and arm64, Windows x64; other hosts are not listed |
| publint | 0.3.25 (2026-10-01) | Broken `exports`, files missing from the package | Types | All; active |
| @arethetypeswrong/cli | 0.18.6 | Types that resolve wrongly for some consumers | Runtime behaviour | `--pack` supports npm only; pack with pnpm or yarn first |
| knip | 6.59.0 | Unused files, exports and dependencies | Dynamic imports it cannot see | All; active |
| npm | 12.2.3 (2026-11-18) | Lock mismatch, advisories, bad signatures | Unknown malware | All |

## Platform notes

- Avoid `rm`, `cp`, `VAR=value command`, single-quoted globs and `$(...)` in a shared script. Use a small Node script.
- Set a variable for one session with `$env:CI = 'true'` in pwsh, `set CI=true` in cmd, or `export CI=true` in a POSIX shell.
- A pwsh script continues after a failing native command. Set `$PSNativeCommandUseErrorActionPreference = $true` and `$ErrorActionPreference = 'Stop'`, or read `$LASTEXITCODE` after each command.
- A POSIX pipe returns the last command's status. Do not pipe a check into `tail` or `grep`.
- Path case and separators differ. A test that builds paths with `/` can pass on macOS and fail on Windows.

## Sources

- TypeScript 7: https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/
- typescript-eslint support range: https://github.com/typescript-eslint/typescript-eslint/blob/main/docs/users/Dependency_Versions.mdx and https://typescript-eslint.io/blog/native-typescript-backends
- Oxlint: https://oxc.rs/docs/guide/usage/linter/cli and https://oxc.rs/docs/guide/usage/linter/type-aware
- Node: https://github.com/nodejs/node/blob/main/doc/api/test.md, `cli.md` and `typescript.md` beside it
- Vitest: https://github.com/vitest-dev/vitest/tree/main/docs/config and https://github.com/vitest-dev/vitest/blob/main/docs/guide/testing-types.md
- fast-check 5: https://github.com/dubzzz/fast-check/blob/main/website/docs/migration/from-4.x-to-5.x.md
- StrykerJS: https://github.com/stryker-mutator/stryker-js/blob/master/docs/configuration.md and https://stryker-mutator.io/docs/stryker-js/tap-runner/
- Jazzer.js: https://github.com/CodeIntelligenceTesting/jazzer.js
- Packages: https://publint.dev/docs/cli, https://github.com/arethetypeswrong/arethetypeswrong.github.io, https://knip.dev/reference/cli
