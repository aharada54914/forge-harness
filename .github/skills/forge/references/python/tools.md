# Tools and supply chain for Python

Version cells updated 2026-12-28; the behaviour notes keep the read date of this file.

Versions and behaviour were read on 2026-12-23 from PyPI and the linked official documentation. Recheck any row when that date is more than six months old, and prefer the version in the project's lockfile.

A tool in this table is not permission to install it. Use what the project has. Propose the rest. Type checkers are in `types.md`.

## Python versions

3.15 and 3.14 get bug fixes. 3.13, 3.12 and 3.11 get security fixes only. 3.10 reached end of life on 2026-10-01, and 3.9 before that. If `requires-python` still allows 3.10, test it while the project promises it, and tell the human. Current pytest needs 3.10 or later. Current Hypothesis, coverage and pytest-randomly need 3.11 or later, so an older Python gets older tools.

## Tools

| Tool | Version (released) | Command | Finds | Misses | Platforms and status |
|---|---|---|---|---|---|
| ruff | 0.17.8 (2026-12-17) | `RUN ruff check FILES` | Unused names, duplicate tests (F811), common bugs, a port of Bandit rules as `S` | Types, data flow | All; active |
| pytest | 9.2.0 (2026-10-27) | `RUN python -m pytest -ra` | Logic | What nobody asserted | All; active |
| pytest-asyncio | 1.5.0 | In pytest | Async logic | Races you did not arrange | All; active |
| pytest-xdist | 3.9.0 (2026-12-11) | `RUN python -m pytest -n auto` | Hidden sharing between tests | Thread races: it uses processes | All; active |
| pytest-randomly | 5.1.0 | Loads by itself | Order dependence | Needs several seeds | All; active |
| pytest-run-parallel | Not recorded | `--parallel-threads=N` | Thread races in tests | Rare orders | Repository active in October 2026 |
| hypothesis | 6.179.0 (2026-12-25) | In a test | Broken invariants, with a small example | Properties you did not write | All; active |
| coverage | 7.18.1 | `RUN coverage run -m pytest` | Lines and branches never run | Missing assertions | `patch = execv` is not available on Windows |
| mutmut | 3.10.0 (2026-12-02) | `RUN mutmut run --exit-code PATTERN` | Tests that do not notice a change | Code outside functions | All, slower on Windows; beta |
| cosmic-ray | 8.10.0 (2026-12-27) | Its own session file | As mutmut | Equivalent mutants | Beta |
| atheris | 3.1.0 (2026-06-17) | `RUN python FUZZ_FILE -atheris_runs=N` | Crashes in Python and native code | Wrong answers without an oracle | Linux and macOS, Python 3.11 to 3.14; not Windows |
| crosshair-tool | 0.0.119 (2026-12-28) | `RUN crosshair check FILE` | Counterexamples to contracts | Anything it cannot solve in time | Alpha: treat silence as unknown |
| schemathesis | 4.36.5 (2026-12-22) | `RUN schemathesis run SCHEMA` | API answers that break the OpenAPI schema | Business rules. It sends real requests: use a test server only | Active |
| bandit | 1.9.4 (2026-02-25) | `RUN bandit -r src` | Risky calls | Data flow | Overlaps with Ruff `S` |
| semgrep | 1.190.0 (2026-12-17) | `RUN semgrep scan --config RULES --error` | Patterns you describe | Rules you did not load | Windows support was not confirmed here. Registry rules need network access |
| pip-audit | 2.10.1 (2026-06-10) | `RUN pip-audit --strict` | Known advisories | Malicious packages | All; active |
| uv | 0.14.0 (2026-12-17) | `uv lock --check` | A lockfile that does not match | Whether packages are safe | All; active |

## pytest exit codes

| Code | Meaning |
|---|---|
| 0 | All collected tests passed, or were skipped or xfailed |
| 1 | Some tests failed |
| 2 | Interrupted |
| 3 | Internal error. From 9.2, also a plugin that raises during import |
| 4 | Usage error. From 9.2, also a plugin that cannot be found |
| 5 | No tests were collected |
| 6 | More warnings than allowed |

Before 9.2, a broken plugin at startup exited 1 and looked like a failing test. A script that treats only 1 as failure now misses it. Treat every code except 0 as a failure.

- From pytest 8.4, an async test fails when no plugin handles it.
- `strict = true` (pytest 9) turns on strict configuration, markers, parametrization ids and xfail. `-o xfail_strict=true` also works on older versions.
- `empty_parameter_set_mark = "fail_at_collect"` stops an empty parameter list from being skipped.
- `python -m unittest` exits 5 when it finds no tests on 3.13 and 3.14.
- Workers in xdist must collect the same tests in the same order. Do not parametrize over a `set`.

## Ruff

- Exit 0 also when every violation was fixed. Use `--exit-non-zero-on-fix` with `--fix` in a check.
- Preview rules do not run without preview mode, even with `ALL`.
- `S` rules run only when they are selected. Print the active rules with `RUN ruff check --show-settings FILE`.

## Dependencies

Run this when `pyproject.toml`, a requirements file or a lockfile changed.

1. `uv lock --check`, or the check of the project's manager. `--frozen` skips this comparison. An up-to-date lock does not mean that newer releases were considered.
2. Read the lockfile diff. List each new package, version, source and hash. A changed index URL needs an explanation.
3. Sync exactly and run the full tests: `uv run --locked --exact python -m pytest`. Extra packages in an old environment hide a dependency that you forgot to declare.
4. Audit: `RUN pip-audit --strict` checks the active environment, and `uv audit` checks the lockfile. Both need network access and know only published advisories. Read which packages were skipped.
5. Look at how each new package arrives. A source distribution runs its build code during installation. Prefer a wheel.
6. For a new package, give the human the exact name (check for a look-alike), version, release date, maintainers, licence, new transitive packages, and whether PyPI shows an attestation. An attestation says which workflow published the file. It does not say that the code is good.

`exclude-newer` in uv refuses recent releases. It is a policy: propose it, and do not remove it to make a resolution succeed.

## Platform notes

- Use `python -m TOOL` where the tool supports it. The names `python`, `python3` and `py` differ between systems.
- Avoid `source .venv/bin/activate`, `VAR=value command`, `rm` and `$(...)` in a shared command. `uv run` works the same on all three.
- Set a variable for one session with `$env:NAME = 'value'` in pwsh, `set NAME=value` in cmd, or `export NAME=value` in a POSIX shell.
- A pwsh script continues after a failing native command. Read `$LASTEXITCODE` after each one. A POSIX pipe returns the last command's status.
- Text encoding, line endings, path separators, open-file deletion and signals differ on Windows. Pass `encoding="utf-8"` and use `pathlib`. If you did not run on Windows, say so.

## Sources

- https://docs.pytest.org/en/stable/changelog.html and https://docs.pytest.org/en/stable/reference/exit-codes.html
- https://devguide.python.org/versions/
- https://docs.python.org/3/howto/free-threading-python.html
- https://hypothesis.readthedocs.io/en/latest/reference/api.html
- https://github.com/HypothesisWorks/hypothesis/blob/master/hypothesis/docs/how-to/external-fuzzers.rst
- https://coverage.readthedocs.io/en/latest/source.html
- https://github.com/boxed/mutmut and https://github.com/google/atheris
- https://docs.astral.sh/ruff/linter/ and https://docs.astral.sh/ruff/preview/
- https://docs.astral.sh/uv/concepts/projects/sync/ and https://docs.astral.sh/uv/reference/cli/
- https://github.com/pypa/pip-audit and https://docs.pypi.org/attestations/
