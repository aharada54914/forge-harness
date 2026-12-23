# Deep recipes for Python

Read on 2026-12-23. The thread and asyncio recipes ran on Python 3.13 or 3.14 with the standard library, and each failed when its lock was removed. The Hypothesis, coverage, Atheris and mutmut parts come from their documentation and were not run here. Recheck after a major upgrade or six months.

RUN means the project's own way to start Python, as in `SKILL.md`.

## Property-based tests

Use for a function with an invariant: round trip, idempotence, ordering, conservation of a total, agreement with a slower reference.

```python
from hypothesis import given, strategies as st

@given(st.text())
def test_decode_reverses_encode(text):
    assert decode(encode(text)) == text
```

- Run `RUN python -m pytest PATH --hypothesis-show-statistics`. Read how many examples passed, failed and were invalid, and why the run stopped.
- The default is 100 examples with a 200 ms deadline for each. The `ci` profile loads by itself when `CI` is set. It is derandomized, has no example database and no deadline, and hides the slow-data warning.
- So CI repeats the same examples. Before you finish, run once locally with a new `--hypothesis-seed=N` and record N.
- Use `assume` rarely. Prefer a strategy that builds valid values. Do not suppress `filter_too_much`: it says that few examples are valid.
- Keep each shrunk failure as `@example(...)` on the test, then fix the code. `.hypothesis/` is a local cache, not a record.
- Do not compute the expected value with the code under test.

## State machines

Use for a cache, queue, account, session or file format whose bugs need a sequence of calls.

```python
from hypothesis import strategies as st
from hypothesis.stateful import RuleBasedStateMachine, invariant, rule

class CacheMachine(RuleBasedStateMachine):
    def __init__(self):
        super().__init__()
        self.real = Cache()
        self.model = {}

    @rule(key=st.integers(0, 5), value=st.integers())
    def put(self, key, value):
        self.real.put(key, value)
        self.model[key] = value

    @rule(key=st.integers(0, 5))
    def get(self, key):
        assert self.real.get(key) == self.model.get(key)

    @invariant()
    def same_size(self):
        assert len(self.real) == len(self.model)

TestCache = CacheMachine.TestCase
```

- The last line is what the runner collects. Without it, nothing runs. Check with `--collect-only -q`.
- Keep the key range small, so that rules touch the same entry.
- Use `@precondition` for a rule that is legal only in some states. `assume` inside many rules leaves few that run.
- A run has at most 50 steps by default. Set `TestCache.settings = settings(max_examples=200, stateful_step_count=100)` when the defect needs a longer path.

## Threads

Inject a pause at the dangerous point, between the read and the write. A barrier then makes the bad order certain.

```python
import threading
from concurrent.futures import ThreadPoolExecutor

def test_two_withdrawals_cannot_both_succeed():
    barrier = threading.Barrier(2)

    def pause():
        try:
            barrier.wait(timeout=0.5)
        except threading.BrokenBarrierError:
            pass

    account = Account(balance=100, pause=pause)
    with ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(account.withdraw, 100) for _ in range(2)]
        results = [future.result(timeout=5) for future in futures]
    assert sorted(results) == [False, True]
    assert account.balance == 0
```

- With the lock, the second thread waits outside, the barrier times out and the test passes. Without it, both threads meet at the barrier and both succeed.
- Call `future.result()`. An exception in a bare `threading.Thread` is printed, and the test still reports OK. pytest turns it into a warning only, so also run with `-W error::pytest.PytestUnhandledThreadExceptionWarning`.
- Repeating a test many times is weak evidence. State the count and do not call it proof.

### Free-threaded builds

- Use a free-threaded interpreter only if the project claims support. Name it in the report.
- Check inside the test run: `import sys, sysconfig; print(sysconfig.get_config_var("Py_GIL_DISABLED"), sys._is_gil_enabled())`. The build is right when the first is 1, and the GIL is off when the second is False.
- Importing an extension that does not declare support turns the GIL back on, with a warning. The rest of the run then proves nothing about free threading. Make that check an assertion after all imports.
- `-X gil=0` or `PYTHON_GIL=0` forces it off. That can crash an extension that is not ready.
- Sharing one iterator between threads is not safe.
- `pytest-run-parallel` runs each test in several threads at once with `--parallel-threads=N`. `pytest-xdist` uses processes and finds no thread races.

## asyncio

Every `await` lets another task run. Test the order check, await, act.

```python
import asyncio
import unittest

class BookingTest(unittest.IsolatedAsyncioTestCase):
    async def test_one_seat_one_owner(self):
        async def check():
            await asyncio.sleep(0)

        seat = Seat(check=check)
        async with asyncio.TaskGroup() as group:
            tasks = [group.create_task(seat.book(name)) for name in ("a", "b")]
        self.assertEqual(sorted(task.result() for task in tasks), [False, True])
```

- `TaskGroup` (3.11 or later) raises when a child fails. On 3.10, use `await asyncio.gather(...)` without `return_exceptions`. With `return_exceptions=True`, `gather` returns the exception as a value: check each result.
- A task that nobody awaits reports "Task exception was never retrieved" on standard error, and the test passes.
- With pytest-asyncio in its default strict mode, a test needs `@pytest.mark.asyncio`, and an async fixture needs `@pytest_asyncio.fixture`. Know which plugin owns the test: pytest-asyncio or AnyIO.
- Test cancellation. Cancel the task while it holds the resource, then assert that the lock is free and the connection is closed.
- Run once with `RUN python -X dev -W error -m pytest PATH`. It reports coroutines that were never awaited and blocked loops. If third-party warnings fail the run, narrow the filter and report that.

## Processes

- `subprocess.run(...)` without `check=True` ignores a failing child. Search the diff and the tests.
- The start method for `multiprocessing` differs by platform and Python version. Windows and macOS use `spawn`. Pin the method in the test, and guard the entry point with `if __name__ == "__main__":`.

## Fuzzing untrusted input

1. Start with Hypothesis. `st.binary()` and `st.text()` at the boundary run on every platform.
2. If `hypothesis fuzz` is installed (the `fuzz` extra), it adds coverage guidance to the existing tests. The separate `hypofuzz` package is marked inactive.
3. Use Atheris for native extensions or long runs, on Linux or macOS only. A Hypothesis test can be its target:

```python
import sys
import atheris

with atheris.instrument_imports():
    from tests.test_parser import test_parse_never_crashes

atheris.Setup(sys.argv, test_parse_never_crashes.hypothesis.fuzz_one_input)
atheris.Fuzz()
```

- Bounded run: `RUN python fuzz_parser.py corpus -atheris_runs=100000`. Without a bound it does not stop.
- Imports outside `instrument_imports()` give no coverage. If the coverage number does not grow, the target is not instrumented.
- Catch only the documented exception. `except Exception` hides every finding.
- Write down the oracle: no crash, round trip, or agreement with a second parser. "No crash" alone misses wrong answers.
- Keep each failing input as a named test.

## Mutation testing on changed code only

mutmut 3 mutates code inside functions only. Set `source_paths`, and narrow the run with `only_mutate` or a name pattern.

1. `RUN mutmut run --exit-code "package.module*"`.
2. The exit code adds up: 1 mutmut failed, 2 survived or not covered, 4 timeout, 8 suspicious, 16 segfault, 32 pytest failed. 0 means that every mutant died.
3. Read the count. Zero mutants means that the pattern or the paths are wrong.
4. For each survivor, add the assertion that kills it, or write one line on why the change is equivalent.

- Earlier results are reused. After a change to a test helper, delete `mutants/mutmut-stats.json`.
- On Windows each mutant starts a new process, so the run is slower.
- Module-level code, such as constants and class attributes, gets no mutants. Plant one by hand.
- In a Forge project, prepare a `.mutations` row for each mutant that matters, as `.agents/skills/forge-gate/SKILL.md` describes. A human adds the rows.

## Coverage as a map, not a score

```toml
[tool.coverage.run]
branch = true
source = ["src/package"]
parallel = true
patch = ["subprocess"]
```

- Run `RUN coverage run -m pytest`, then `RUN coverage combine`, then `RUN coverage report -m`. Changing this configuration is a proposal.
- Set `concurrency` when the code uses multiprocessing, gevent or greenlet. Otherwise the numbers are wrong.
- `fail_under` exits 2.
- Use the report to find changed lines that no test reaches. A covered line can still have no assertion.

## Public API of a package

1. Build: `RUN python -m build`, or `uv build`.
2. Outside the repository, create an empty environment and install the wheel. This reaches the package index for dependencies.
3. Import each public module and run one real call. A missing data file or dependency shows up here only.
4. Check that `py.typed` is in the wheel if the package promises types. Type check a small consumer against it.
5. Compare public names and signatures with BASE. A removed name, a new required parameter, a narrower argument or a wider return type is a breaking change.
