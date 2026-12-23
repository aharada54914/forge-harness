# Deep recipes for TypeScript and JavaScript

Read on 2026-12-23. The examples use fast-check. They ran on fast-check 3.23.2 and Node 26.13.1, and use only calls that the version 5 migration guide keeps. Recheck after a major upgrade or six months.

## Property-based tests

Use for a function with an invariant: round trip, idempotence, ordering, conservation of a total, agreement with a slower reference.

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';

test('decode reverses encode', async () => {
  let runs = 0;
  await fc.assert(fc.asyncProperty(fc.string(), async (text) => {
    runs += 1;
    assert.equal(decode(encode(text)), text);
  }));
  assert.ok(runs >= 100, `only ${runs} runs`);
});
```

- Always `await fc.assert(...)`. Version 5 makes every assertion asynchronous. Version 4 needs it for `asyncProperty`. The runner reports a missed `await` as an error outside the test, and `--dangerouslyIgnoreUnhandledErrors` hides even that.
- Version 5 deprecates `asyncProperty` in favour of `property`. Both work there. Default imports are gone: use named or namespace imports.
- A predicate that returns nothing passes. `n => { n < 0; }` is always green. Assert inside the predicate.
- A generator that is too narrow proves little. Count interesting cases once: how many were empty, unicode, negative or duplicated.
- `fc.pre` discards inputs. Prefer a generator that builds valid input.
- In version 5, `interruptAfterTimeLimit` without `failOnInterrupt: true` is a pass when at least one run succeeded.
- On failure, record the seed and path from the message. Add the shrunk value as an ordinary example test, then fix the code.
- Do not derive the expected value with the code under test. Use an inverse, an algebraic law, or a naive reference.

## Stateful tests with a model

Use for a cache, queue, session, cart or any object whose bugs need a sequence of calls. Write one command class per operation. `check` says when the operation is legal. `run` applies it to a simple model and the real object, then compares them.

```js
class Put {
  constructor(key, value) { this.key = key; this.value = value; }
  check() { return true; }
  run(model, real) {
    model.set(this.key, this.value);
    real.set(this.key, this.value);
    assert.equal(real.get(this.key), model.get(this.key));
  }
  toString() { return `put(${this.key}, ${this.value})`; }
}

await fc.assert(fc.asyncProperty(fc.commands([
  fc.tuple(fc.nat(5), fc.nat()).map(([key, value]) => new Put(key, value)),
]), async (commands) => {
  fc.modelRun(() => ({ model: new Map(), real: new Cache() }), commands);
}));
```

- Use `await fc.asyncModelRun(...)` when `run` is asynchronous.
- Keep the key space small, so that commands collide. With `fc.string()` keys, two commands rarely touch the same entry.
- If `check` is too strict, sequences are short. Count executed commands once.
- To replay, pass `seed` and `path` to `assert` and `replayPath` to `commands`. All three are needed.

## Race conditions

JavaScript has one thread per realm, but every `await` lets other work run. The common defect is check, await, act.

First, find interleavings with the scheduler:

```js
await fc.assert(fc.asyncProperty(fc.scheduler(), async (s) => {
  const fetchResults = s.scheduleFunction(async (query) => query);
  const box = createSearchBox(fetchResults);
  const both = Promise.all([box.search('a'), box.search('ab')]);
  await s.waitAll();
  await both;
  assert.equal(box.result(), 'ab');
}));
```

- Only calls wrapped by the scheduler are reordered. A real timer or socket inside the code keeps its own order, so inject the dependency.
- Then pin each race you found with a deterministic test. Hold the first caller on a promise that you resolve after the second caller arrives. Never use a fixed sleep as the barrier.
- Remove the guard (mutex, version check, abort) and confirm that the test fails. A race test that passes without the guard tests nothing.
- For `worker_threads` and `SharedArrayBuffer`, the scheduler sees nothing. Repeat with real workers and record the count. Repetition is evidence, not proof.
- Across processes, the database or queue decides. Test the constraint there.

## Fuzzing untrusted input

Use for parsers, decoders, template and path handling, and anything that receives bytes from outside.

```js
// fuzz/parse.fuzz.js
module.exports.fuzz = function (data) {
  const text = data.toString('utf8');
  try {
    const value = parse(text);
    if (parse(print(value)) === undefined) throw new Error('round trip lost the value');
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
  }
};
```

- Bounded run: `npx --no-install jazzer fuzz/parse.fuzz.js corpus -- -max_total_time=60`. pwsh may remove a bare `--`; write it as `'--'` there, and confirm that the limit appears in the output.
- Replay the corpus in ordinary CI: `npx --no-install jazzer fuzz/parse.fuzz.js corpus --mode=regression`. An empty corpus makes this a no-op.
- Proof is the executions count and a growing coverage number. If coverage stays flat from the start, the target is not instrumented or rejects everything early.
- Catch only the documented error type. A broad `catch` hides every finding.
- Keep each crash file as a named regression test before you fix the code.
- Where Jazzer.js does not run, use a property over `fc.uint8Array()` and `fc.string({ unit: 'binary' })` and say that it has no coverage feedback.
- In a Forge project, `forge fuzz --target FILE` runs a target file. The built-in targets test Forge itself, not your project.

## Mutation testing on changed code only

1. List the changed ranges with `git diff --unified=0 BASE...HEAD -- src`.
2. Run `npx --no-install stryker run --mutate "src/price.ts:40-72"`. Repeat the path with commas for more ranges.
3. Read the counts. Zero mutants means that the range or the ignore list is wrong.
4. For each survivor, add the assertion that kills it, or write one line on why the change is equivalent.

- `thresholds.break` is null by default. The exit code then says only that StrykerJS ran.
- The default runner is `command`. It runs the whole test script for each mutant and has no coverage data. Use the runner that matches the project.
- With node:test, the tap runner treats each file as one test and cannot see static mutants. Give each behaviour its own file, or expect coarse results.
- `--incremental` does not notice changed dependencies, environment or snapshots. Add `--force` for final proof.
- `ignoreStatic` and `disableTypeChecks` change what is counted. Report them.
- In a Forge project, prepare a `.mutations` row for each mutant that matters, as `.agents/skills/forge-gate/SKILL.md` describes. A human adds the rows.

## Public API of a package

1. Pack what you will publish: `npm pack`, or the project's pnpm or yarn equivalent. Note the file name.
2. `npx --no-install publint PACKED_FILE.tgz --strict`.
3. `npx --no-install attw PACKED_FILE.tgz`. A `--profile` or `--ignore-rules` option hides failures. Report it.
4. In an empty folder outside the workspace, install the tarball. Import each entry point from an ES module and from CommonJS if both are promised, and compile a small consumer with `skipLibCheck` off. This step reaches the registry for dependencies.
5. Compare the emitted `.d.ts` files with those from BASE. A removed export, a narrower parameter, a wider return type or a new required property is a breaking change.

Testing `src` inside the workspace proves nothing about `exports`, missing files or undeclared dependencies.
