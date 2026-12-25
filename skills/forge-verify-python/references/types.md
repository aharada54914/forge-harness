# Python type checkers

Version cells updated 2026-12-25; the behaviour notes keep the read date of this file.

Versions and behaviour were read on 2026-12-23 from PyPI and the linked official documentation. Recheck any row when that date is more than six months old, and prefer the version in the project's lockfile.

Use the checker that the project already runs. Two checkers report different errors on the same code, and an ignore comment for one does not always satisfy another. Do not switch or add one without the human.

| Checker | Version (released) | Command | Exit codes | Proof that it checked files |
|---|---|---|---|---|
| mypy | 2.5.0 (2026-12-16) | `RUN mypy` with configured `files`, or `RUN mypy src tests` | 0 clean, 1 errors, 2 fatal or usage | "no issues found in N source files". A folder without Python files is an error |
| pyright | 1.1.414 (2026-09-10) | `RUN pyright --warnings` | 0 clean, 1 errors, 2 fatal, 3 configuration, 4 usage | `--outputjson`, then `summary.filesAnalyzed` |
| basedpyright | 1.40.3 (2026-12-23) | `RUN basedpyright` | Not confirmed here; read its documentation | As pyright, from which it is forked |
| ty | 1.5.0 (2026-12-17), stable since 1.0 on 2026-12-01 | `RUN ty check` | 0 clean, 1 errors or warnings, 2 usage or configuration, 101 internal, 130 interrupted | Plant an error; an empty selection only warns |
| pyrefly | 1.5.3 (2026-12-08) | `RUN pyrefly check` | Non-zero on errors | Plant an error |

Forge's edit hook runs Ruff for Python and no type checker. A quiet hook says nothing about types.

## How `Any` hides a defect

`Any` accepts every operation, and it spreads. It enters through:

- a package without stubs or `py.typed`
- a missing or mistyped import under `ignore_missing_imports`
- a function without annotations
- `json.loads`, `getattr`, `**kwargs` without types, `cast`, and untyped decorators

At the boundary you changed, write `reveal_type(value)` for a moment and run the checker. If it says `Any` or `Unknown`, the checks after that line are empty. Remove the line afterwards. For outside data, validate at runtime and give the result a real type.

## mypy

- It does not check the body of a function without annotations. Run once with `--check-untyped-defs`.
- `ignore_missing_imports = true` for all packages also hides a typing mistake in your own import. Narrow it to one package in an override. That is a configuration change to propose.
- `--disallow-any-unimported` and `--warn-return-any` show where `Any` crosses into your code. `--any-exprs-report DIR` counts it, and does not work with parallel workers.
- `--warn-unused-ignores` finds comments that no longer do anything.
- mypy checks for the platform and version that run it. Code under `if sys.platform == "win32":` is skipped elsewhere. Run again with `--platform win32`, and with `--python-version` for the lowest supported version.
- Version 2.0 made `--local-partial-types` and `--strict-bytes` defaults and dropped Python 3.9 as a target. An upgrade can add errors in unchanged code: compare with BASE.

## pyright

- Warnings exit 0 without `--warnings`.
- Naming files on the command line replaces the configured `include`. The project's own command is the proof, not a run on one file.
- The default `typeCheckingMode` is `standard`. `basic` and `off` report less. Look at `pyrightconfig.json` first: it wins over `pyproject.toml`.
- It analyses functions without annotations by default. `--skipunannotated` turns that off.
- `reportMissingModuleSource` is a warning. The stubs exist but the package is not installed, so the runtime import can still fail.
- Use `--pythonplatform` and `--pythonversion` for other targets.
- For a library, `--verifytypes PACKAGE` reports public names without known types.

## ty

- Warnings exit 1 by default. `--exit-zero`, `--exit-zero-on-warning` and `terminal.error-on-warning = false` change that.
- `allowed-unresolved-imports` and `replace-imports-with-any` hide import problems.
- A `baseline` file hides known diagnostics. It is a preview feature. Never run `--update-baseline` to get a pass.

## pyrefly

- With no Pyrefly, mypy or pyright configuration it uses the `basic` preset, which reports only high-confidence errors. A clean result there is weak.
- Warnings do not fail the run unless you pass `--min-severity warn`.
- `--suppress-errors` writes ignore comments into the source. Do not run it.
- A baseline is experimental. One entry can cover more than one occurrence.

## Suppressions in the diff

Search added lines for `type: ignore`, `pyright: ignore`, `ty: ignore`, `pyrefly: ignore`, `noqa`, `cast(` and `Any`. Each one needs a specific code and a reason. Report the count.

## Sources

- https://mypy.readthedocs.io/en/stable/command_line.html
- https://mypy.readthedocs.io/en/stable/running_mypy.html
- https://github.com/python/mypy/blob/master/CHANGELOG.md
- https://github.com/microsoft/pyright/blob/main/docs/command-line.md and `configuration.md` beside it
- https://docs.astral.sh/ty/reference/exit-codes/ and https://docs.astral.sh/ty/reference/configuration/
- https://pyrefly.org/en/docs/configuration/
