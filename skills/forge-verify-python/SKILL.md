---
name: forge-verify-python
description: Choose, order and check the verification of a Python change, covering lint, the project's own type checker (mypy, pyright, ty or pyrefly), pytest or unittest, Hypothesis properties and state machines, asyncio, threads and free-threaded builds, fuzzing, mutation testing, coverage and package supply chain, and detect runs that pass without testing anything. Use for any change to .py or .pyi files, pyproject.toml, requirements or a lockfile.
license: Apache-2.0
compatibility: The Python version and environment manager of the project under test. Python 3.10 reached end of life on 2026-10-01. Atheris does not run on Windows.
metadata:
  pack: forge-core
  version: 6.0.0
---

# forge-verify-python

Prove a Python change. Exit code 0 is a claim, not proof. Read `.agents/skills/forge-gate/SKILL.md` first: it holds the rule that a check must fail before it counts.

## Start from the project

1. List the change: `git status --short`, then `git diff --name-only BASE...HEAD`. BASE is the branch the change merges into.
2. Read `pyproject.toml`, `setup.cfg`, `tox.ini`, `noxfile.py`, `pytest.ini`, `conftest.py`, the lockfile and the CI workflow. CI decides the Python versions, the tools and their flags.
3. Choose how to start Python and use only that. RUN below means `uv run --locked --exact` for a `uv.lock`, the same idea for another manager, or nothing inside an active environment. Print `RUN python -VV` and `RUN python -c "import PACKAGE; print(PACKAGE.__file__)"`. The path shows whether you test the source tree or an old installed copy.
4. Find the type checker the project already runs: `[tool.mypy]`, `mypy.ini`, `[tool.pyright]`, `pyrightconfig.json`, `[tool.basedpyright]`, `[tool.ty]`, `ty.toml`, `[tool.pyrefly]`, `pyrefly.toml`, then CI. Use that one. They disagree with each other. If there is none, say that types are unverified. Do not introduce one.
5. Do not install a tool, edit a configuration, add `# type: ignore`, `# noqa`, `skip` or `xfail`, or lower a threshold to get a pass. Propose it to the human with the risk it covers.

## Checks, cheapest first

If a dependency file changed, do row 10 first, then 1 to 4. Otherwise run 1 to 4 for every change. Run 5 to 8 when the risk in the row applies. Run 9 when the change adds a branch, a boundary, or logic for money, access or data loss. Without a mutation tool, plant three mutants by hand in the changed lines. If a Python version is not installed, do not install it: report it as not run. Stop at the first failure, fix it, and start again.

| # | Risk | Command | Proof |
|---|---|---|---|
| 1 | Obvious defects | `RUN ruff check FILES`, or the project's linter | Exit 0, and no "No Python files found" warning |
| 2 | Types | The project's checker with its own configuration, over the whole project | Exit 0, a file count that fits, and no new `Any` at the changed boundary |
| 3 | Logic | `RUN python -m pytest PATH_TO_TEST -ra` | The new test failed before the change and passes after it |
| 4 | Regressions | The full test command from CI, on the lowest and highest supported Python | Collected count is not lower than on BASE; each skip, xfail and xpass is explained |
| 5 | Invariants and state | Hypothesis property, or `RuleBasedStateMachine` for sequences of calls | Statistics show the examples; a mutant of the invariant fails |
| 6 | Concurrency: asyncio, threads, processes | A barrier test, then a free-threaded run if the project supports it | Fails when the lock is removed; tasks and threads report errors |
| 7 | Untrusted input | Hostile values at the boundary, Ruff `S` rules if enabled, then fuzzing | Executions above 0; only the documented exception escapes |
| 8 | Public API of a package | Build the wheel, install it in an empty environment, import and type check a small consumer | Results come from the wheel, not from the source tree |
| 9 | Tests too weak | Mutation testing on the changed module only | No unexplained survivor, and more than 0 mutants |
| 10 | Dependencies | Lock check, lockfile diff, audit | Every new package is explained |

Recipes for 5 to 9 are in `references/recipes.md`. Type checker details are in `references/types.md`. Row 10 and platform limits are in `references/tools.md`.

## False passes

| Command | Passes without testing when | Detect it |
|---|---|---|
| `ruff check` | No file matches: a warning and exit 0. Also `--exit-zero`, `per-file-ignores`, `# noqa` | Read the warning; plant an unused import |
| Any type checker | A package without stubs becomes `Any`, and everything after it is accepted | Reveal the type at the boundary with `reveal_type(value)` |
| mypy | The body of a function without annotations is not checked; `ignore_missing_imports` turns a missing or mistyped import into `Any` | `--check-untyped-defs --disallow-any-unimported` once; read "N source files" |
| pyright | Warnings exit 0 without `--warnings`; naming files replaces the configured `include` | `--outputjson`: `summary.filesAnalyzed` and `warningCount` |
| ty | No file matches: only a warning. `--exit-zero` and `error-on-warning = false` hide results | Plant a type error in the changed file |
| pyrefly | With no configuration it uses the `basic` preset, which silences most diagnostics; warnings do not fail | Plant a type error; `--min-severity warn` |
| `pytest` wrapper scripts | Exit 5 (nothing collected) is treated as success | Read "collected N items"; never map 5 to 0 |
| pytest discovery | The file is not `test_*.py` or `*_test.py`, the class has `__init__`, or a second function with the same name replaces the first | `--collect-only -q` must list the new test |
| pytest outcomes | An `xfail` that passes is not a failure unless strict; `importorskip` skips a whole module; an empty `parametrize` list skips | `-ra`, `-o xfail_strict=true`; compare skips with BASE |
| Async tests | Before pytest 8.4 an async test without a plugin was skipped with a warning; `unittest.TestCase` never awaits it and reports OK | Put `assert False` in it once; use `IsolatedAsyncioTestCase` |
| Threads and tasks | An assertion in a thread or an unawaited task does not reach the test | Call `future.result()`; use `TaskGroup`; `-W error` |
| `python -O` | `assert` statements are removed | Do not run tests with `-O` or `PYTHONOPTIMIZE` |
| Hypothesis in CI | The `ci` profile is derandomized: the same examples in every run. A finished run may have found few valid examples | `--hypothesis-show-statistics`; one run with a new `--hypothesis-seed` |
| Coverage | Subprocesses are not measured, files never imported are absent, and branches are off | Set `source`, `branch`, `patch = subprocess`; the changed file must be listed |
| `mutmut run` | Exit 0 whatever survived; old results are reused | `--exit-code`; read the counts |
| `uv run`, `pip-audit` | `uv run` keeps extra packages that hide a missing dependency; `pip-audit` can skip packages it could not collect | `--exact`; `--strict` |

## Mutants worth planting

- Move the read of a shared value outside its `async with lock:` or `with lock:` block. The barrier test must fail.
- Change `except ValueError:` to `except Exception:` around the parser, or return `None` instead of raising. The hostile-input test must fail. The type checker may stay green.

## Stop and report

- Stop when each risk you named has a passing check that killed a mutant, and the full test command passes once on the final tree.
- Stop and ask when a check needs a new dependency or a configuration change, or fails on BASE too.
- Report the Python version, each command, exit code, collected, skipped and xfailed counts, seed, mutant and result. List every risk you did not verify, including platforms and Python versions you did not run.

References: `references/tools.md`, `references/types.md`, `references/recipes.md`.
