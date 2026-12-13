import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { defineOracle, extractReadmeSpecs, loadOracleSpecs, runOracleGaps, runOracleSpec, runReadmeSpecs } from '../../src/packs/oracle.ts';
import { constant, elements } from '../../src/verification/pbt-engine.ts';
import { harness, put, tempRepo } from './fixtures.ts';

type Action = 'add' | 'remove' | 'clear';
const cart = defineOracle<Action, number, string[]>({
  name: 'cart',
  initModel: () => 0,
  initSystem: async () => [],
  actions: elements('add', 'remove', 'clear'),
  applyModel: (n, action) => {
    const next = action === 'add' ? n + 1 : action === 'clear' ? 0 : Math.max(0, n - 1);
    return { next, output: { quantity: next } };
  },
  applySystem: async (items, action) => {
    if (action === 'add') items.push('item');
    if (action === 'remove') items.pop();
    if (action === 'clear') items.length = 0;
    return { quantity: items.length };
  },
});

test('each random history starts fresh and checks laws at every step and at completion', async () => {
  let steps = 0, checks = 0, closed = 0;
  const result = await runOracleSpec({ ...cart,
    applySystem: (items, action) => { steps++; return cart.applySystem(items, action); },
    laws: [{ name: 'consistent quantity', check: async (trace, n, items) => {
      checks++;
      assert.equal(trace.at(-1)?.step, trace.length);
      return items.length === n;
    } }],
    teardown: async items => { items.push('closed'); closed++; },
  });
  assert.equal(result.status, 'PASS');
  assert.equal(result.exitCode, 0);
  assert.equal(result.maxSteps, 16);
  assert.equal(result.passedRuns, 60);
  assert.equal(closed, 60);
  assert.equal(checks, steps + 60);
});

test('a divergent cart shrinks to the first two additions and replays by seed', async () => {
  let opened = 0, closed = 0;
  const broken = { ...cart, actions: constant<Action>('add'),
    initSystem: () => { opened++; return new Array<string>(); },
    applySystem: (items: string[]) => ({ quantity: Math.min(items.push('item'), 1) }),
    teardown: () => { closed++; },
  };
  const first = await runOracleSpec(broken, { seed: 42 });
  assert.equal(first.status, 'FAIL');
  assert.equal(first.exitCode, 1);
  const w = first.witness;
  assert.ok(w);
  assert.equal(w.run, 0);
  assert.ok(w.shrinkSteps > 0);
  assert.deepEqual(w.minimalHistory, ['add', 'add']);
  assert.equal(w.divergingStep, 2);
  assert.deepEqual(w.modelOutput, { quantity: 2 });
  assert.deepEqual(w.systemOutput, { quantity: 1 });
  assert.match(w.replayHint, /--seed 42/);
  assert.deepEqual(await runOracleSpec(broken, { seed: w.seed }), first);
  assert.ok(opened > 2);
  assert.equal(opened, closed);
});

test('custom comparisons and thrown or false laws preserve the failure reason', async () => {
  const spec = { ...cart, actions: constant<Action>('add'), compare: () => {} };
  for (const check of [async () => false, () => { throw new Error('too many'); }]) {
    const result = await runOracleSpec({ ...spec, laws: [{ name: 'capacity', check }] });
    assert.equal(result.witness?.failedLaw, 'capacity');
    assert.match(result.witness!.error, /capacity|too many/);
  }
  const result = await runOracleSpec({ ...spec, compare: () => 'wrong price' });
  assert.match(result.witness!.error, /wrong price/);
});

test('README promises run as TypeScript and report the failing fence location', async t => {
  const root = tempRepo(t);
  const file = 'docs/cart.md';
  const markdown = [
    '# Cart', '```ts forge-spec order-total',
    'import assert from "node:assert/strict";',
    'import { pathToFileURL } from "node:url";',
    'const { total } = await import(pathToFileURL(process.env.FORGE_SPEC_ROOT + "/cart.mjs").href);',
    'const actual: number = total(2);', 'assert.equal(actual, 10);', '```',
    '<!-- forge-spec: checkout -->', '```js', 'import { total } from "../cart.mjs";', '```',
    '````md', '```ts forge-spec example', 'throw Error();', '```', '````',
    '```mjs forge-spec', 'export const paid = true;', '```',
  ].join('\r\n');
  const blocks = extractReadmeSpecs(markdown, file);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[1], { name: 'checkout', lang: 'js', file, line: 10, code: 'import { total } from "../cart.mjs";' });
  put(root, file, markdown);
  put(root, 'cart.mjs', 'export const total = n => 5 * n;');
  const pass = await runReadmeSpecs(root, file);
  assert.equal(pass.passed, 3);
  assert.equal(pass.status, 'PASS');
  put(root, 'cart.mjs', 'export const total = n => 4 * n;');
  const fail = await runReadmeSpecs(root, file);
  assert.equal(fail.exitCode, 1);
  assert.equal(fail.failed, 1);
  const [failure] = fail.results;
  assert.equal(failure.name, 'order-total');
  assert.equal(failure.file, file);
  assert.equal(failure.line, 2);
  assert.match(failure.error!, /AssertionError/);
});

test('untagged fences are inert and failing blocks are bounded, scrubbed and removed', async t => {
  const root = tempRepo(t);
  put(root, 'README.md', '```js\nthrow Error()\n```');
  assert.deepEqual(await runReadmeSpecs(root), {
    status: 'PASS', exitCode: 0, file: 'README.md', total: 0, passed: 0, failed: 0, results: [],
  });
  put(root, 'README.md', [
    '```js forge-spec', 'import { writeFileSync } from "node:fs";',
    'writeFileSync("location", import.meta.filename);',
    'console.error("password=" + "unprinted"); process.exitCode = 1;', '```',
  ].join('\n'));
  const { results } = await runReadmeSpecs(root);
  assert.match(results[0].error!, /REDACTED/);
  assert.doesNotMatch(results[0].error!, /unprinted/);
  assert.equal(existsSync(readFileSync(join(root, 'location'), 'utf8')), false);
  put(root, 'README.md', '```mjs forge-spec\nawait new Promise(r => setTimeout(r, 10000));\n```');
  assert.match((await runReadmeSpecs(root, undefined, { timeoutMs: 100 })).results[0].error!, /ETIMEDOUT/);
});

const source = 'export const price = n => ({ subtotal: 5 * n, tax: n });';
const mutations = [
  { id: 'price', path: 'price.mjs', find: '5 * n', replace: '4 * n' },
  { id: 'tax', path: 'price.mjs', find: 'tax: n', replace: 'tax: 0' },
  { id: 'missing', path: 'price.mjs', find: 'unused', replace: '0' },
  { id: 'syntax', path: 'price.mjs', find: '5 * n', replace: ')', expected: 'INVALID_MUTANT' },
];

function project(t: TestContext) {
  const repoRoot = tempRepo(t);
  const engine = pathToFileURL(join(harness, 'src/verification/pbt-engine.ts')).href;
  const pack = pathToFileURL(join(harness, 'src/packs/oracle.ts')).href;
  put(repoRoot, 'price.mjs', source);
  put(repoRoot, 'strong.ts', `
    import { price } from './price.mjs';
    import { int } from '${engine}';
    import { defineOracle } from '${pack}';
    export const oracle = defineOracle({
      name: 'price', actions: int(1, 10), initModel: () => 0, initSystem: () => ({}),
      applyModel: (state: number, n: number) => ({ next: state + n, output: { subtotal: n * 5, tax: n } }),
      applySystem: (_, n) => price(n),
    });
  `);
  put(repoRoot, 'weak.mjs', `
    import { oracle } from './strong.ts';
    export default { ...oracle, compare: (a, b) => a.subtotal === b.subtotal };
  `);
  put(repoRoot, 'suite.mjs', `
    import { oracle } from './strong.ts';
    export const oracles = [oracle, { ...oracle, name: 'second' }];
  `);
  put(repoRoot, '.mutations', mutations.map(m => JSON.stringify(m)).join('\n'));
  return { repoRoot, specPath: 'strong.ts', mutationsPath: '.mutations', runs: 5, maxSteps: 3, seed: 0 };
}

test('isolated oracles kill both valid mutations and exclude invalid trials from sensitivity', async t => {
  const options = project(t);
  const report = await runOracleGaps(options);
  assert.equal(report.baselinePassed, true, report.baselineError);
  assert.equal(report.status, 'PASS');
  assert.equal(report.survived, 0);
  assert.equal(report.killed, 2);
  assert.equal(report.invalid, 2);
  assert.equal(report.sensitivity, 1);
  assert.deepEqual(report.trials.map(m => m.classification), ['KILLED', 'KILLED', 'INVALID_MUTANT', 'INVALID_MUTANT']);
  assert.deepEqual(report.trials[1].witness?.systemOutput, { subtotal: 5, tax: 0 });
  assert.equal(readFileSync(join(options.repoRoot, 'price.mjs'), 'utf8'), source);
});

test('one surviving gap fails even when another mutant is killed', async t => {
  const report = await runOracleGaps({ ...project(t), specPath: 'weak.mjs' });
  assert.equal(report.killed, 1);
  assert.equal(report.survived, 1);
  assert.equal(report.sensitivity, 0.5);
  assert.equal(report.gaps.length, 1);
  assert.equal(report.gaps[0].id, 'tax');
  assert.equal(report.gaps[0].gapKind, 'GENERATOR_OR_COMPARISON_GAP');
  assert.match(report.gaps[0].remediation!, /tax/);
  assert.equal(report.status, 'FAIL');
  assert.equal(report.exitCode, 1);
});

test('a failing baseline stops trials and invalid mutants alone cannot pass', async t => {
  const options = project(t);
  put(options.repoRoot, '.mutations', mutations[2]);
  const invalid = await runOracleGaps(options);
  assert.equal(invalid.exitCode, 1);
  assert.equal(invalid.invalid, 1);
  assert.equal(invalid.sensitivity, 0);
  put(options.repoRoot, 'price.mjs', source.replace('5 * n', '4 * n'));
  const baseline = await runOracleGaps(options);
  assert.equal(baseline.baselinePassed, false);
  assert.equal(baseline.status, 'FAIL');
  assert.deepEqual(baseline.trials, []);
});

test('baseline and trials run in the copy and reject invalid syntax even outside the import graph', async t => {
  const options = project(t);
  const root = options.repoRoot;
  put(root, 'changes/marker', 'ledger');
  put(root, '.forge/worktrees/marker', 'worktree');
  put(root, 'unused.mjs', source);
  put(root, 'isolated.mjs', `
    import { existsSync, writeFileSync } from 'node:fs';
    if (['changes', '.forge/worktrees', '.git'].some(p => existsSync(p))) throw Error('unexpected control files');
    writeFileSync('marker', 'ran');
    console.log('spec output');
    export { oracle } from './strong.ts';
  `);
  put(root, '.mutations', { ...mutations[3], path: 'unused.mjs' });
  const report = await runOracleGaps({ ...options, specPath: 'isolated.mjs' });
  assert.equal(report.baselinePassed, true, report.baselineError);
  assert.equal(report.invalid, 1);
  assert.equal(report.survived, 0);
  assert.equal(existsSync(join(root, 'marker')), false);
});

test('project inputs reject traversal, symlinks and malformed oracle exports', async t => {
  const options = project(t);
  const root = options.repoRoot;
  await assert.rejects(loadOracleSpecs(root, 'docs/../strong.ts'));
  await assert.rejects(runReadmeSpecs(root, '../README.md'));
  await assert.rejects(runOracleGaps({ ...options, mutationsPath: '../.mutations' }));
  put(root, '.mutations', { ...mutations[0], path: '../price.mjs' });
  await assert.rejects(runOracleGaps(options));
  put(root, 'bad.mjs', 'export default [{}]');
  await assert.rejects(loadOracleSpecs(root, 'bad.mjs'), /oracle specs/);
  if (process.platform !== 'win32') {
    symlinkSync('strong.ts', join(root, 'link.ts'));
    await assert.rejects(loadOracleSpecs(root, 'link.ts'), /symlinks/);
    await assert.rejects(runReadmeSpecs(root, 'link.ts'), /symlinks/);
  }
});

test('oracle CLI runs suites, README blocks and gap trials with distinct exit codes', t => {
  const { repoRoot } = project(t);
  const cli = (exit: number, ...args: string[]) => {
    const child = spawnSync(process.execPath, [join(harness, 'bin/forge.mjs'), 'oracle', ...args, '--json'],
      { cwd: repoRoot, encoding: 'utf8', timeout: 30000 });
    assert.equal(child.status, exit, child.stderr + child.stdout);
    return JSON.parse(child.stdout);
  };
  const suite = cli(0, 'run', 'suite.mjs', '--seed', '0', '--runs', '4', '--max-steps', '2');
  assert.equal(suite.results.length, 2);
  assert.equal(suite.results[1].passedRuns, 4);
  assert.equal(suite.results[0].seed, 0);
  assert.equal(suite.results[1].maxSteps, 2);
  put(repoRoot, 'README.md', '```ts forge-spec\nconst n: number = 2;\n```');
  assert.equal(cli(0, 'readme').passed, 1);
  put(repoRoot, 'doc.md', '```js forge-spec\nthrow Error("stale");\n```');
  assert.equal(cli(1, 'readme', 'doc.md').failed, 1);
  assert.equal(cli(0, 'gaps', 'strong.ts', '--mutations', '.mutations').killed, 2);
  assert.equal(cli(1, 'gaps', 'weak.mjs', '--mutations', '.mutations').survived, 1);
  put(repoRoot, 'price.mjs', source.replace('5 * n', '0'));
  assert.equal(cli(1, 'run', 'strong.ts').witness.divergingStep, 1);
  cli(2, 'run', 'missing.ts');
  cli(2, 'gaps', 'strong.ts');
  cli(2, 'run', 'strong.ts', '--max-steps', '0');
  cli(2, 'readme', 'missing.md');
});
