import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { listBuiltinFuzzTargets } from '../../src/verification/fuzz-targets.ts';
import { fuzzGen, loadFuzzTargets, runFuzzSuite, runFuzzTarget, type FuzzTarget } from '../../src/verification/fuzzer.ts';
import { constant, int, mulberry32 } from '../../src/verification/pbt-engine.ts';
import { harness, put, tempRepo } from './fixtures.ts';

test('six built-in boundaries accept 50 cases each without prototype pollution', async t => {
  const targets = listBuiltinFuzzTargets();
  assert.deepEqual(targets.map(t => t.name).sort(), ['anti-alibi', 'hook-guard', 'jcs-canonical', 'schema-validator', 'windows-path', 'yaml-parser']);
  const result = await runFuzzSuite(targets, { repoRoot: tempRepo(t), runs: 50, seed: 42 });
  assert.deepEqual(result.crashes, []);
  assert.equal(result.status, 'PASS');
  assert.equal(result.totalRuns, 300);
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
});

const buggy: FuzzTarget<string> = {
  name: 'traversal',
  generate: constant('prefix../suffix'),
  check: async value => !value.includes('../'),
};

test('a false predicate yields a minimized crash and a failing exit code', async t => {
  const options = { repoRoot: tempRepo(t), runs: 10, seed: 91, saveCorpus: true, corpusDir: 'cases' };
  const first = await runFuzzTarget(buggy, options);
  assert.equal(first.exitCode, 1);
  assert.equal(first.status, 'FAIL');
  assert.equal(first.crashes.length, 1);
  const [crash] = first.crashes;
  assert.equal(crash.originalInput, 'prefix../suffix');
  assert.equal(crash.minimalInput, '../');
  assert.ok(crash.shrinkSteps > 0);
  assert.match(crash.signature, /^[0-9a-f]{64}$/);
  const second = await runFuzzTarget(buggy, options);
  assert.deepEqual(second.crashes.map(c => c.signature), [crash.signature]);
  const dir = join(options.repoRoot, 'cases', 'traversal');
  const file = crash.signature.slice(0, 16) + '.json';
  assert.deepEqual(readdirSync(dir), [file]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, file), 'utf8')), crash);
});

test('saved regressions replay before generation and pass only after repair', async t => {
  const repoRoot = tempRepo(t);
  const options = { repoRoot, runs: 1, saveCorpus: true };
  const initial = await runFuzzTarget(buggy, options);
  const replay = { repoRoot, replayOnly: true };
  const result = await runFuzzTarget(buggy, replay);
  assert.equal(result.status, 'FAIL');
  assert.equal(result.corpusReplayed, 1);
  assert.equal(result.totalRuns, 0);
  assert.equal(result.crashes[0].signature, initial.crashes[0].signature);
  const order: string[] = [];
  const repaired = { ...buggy, generate: constant('random').map(s => { order.push('generate'); return s; }),
    check: (s: string) => { order.push(s); } };
  put(repoRoot, '.forge/fuzz-corpus/traversal/another.json', { ...initial.crashes[0], minimalInput: 'second' });
  const fixed = await runFuzzTarget(repaired, replay);
  assert.equal(fixed.exitCode, 0);
  assert.equal(fixed.corpusReplayed, 2);
  assert.deepEqual([...order].sort(), ['../', 'second']);
  const expected = order.slice();
  order.length = 0;
  await runFuzzTarget(repaired, options);
  assert.deepEqual(order, [...expected, 'generate', 'random']);
  const bases: string[] = [];
  await runFuzzTarget({ ...repaired, mutate: value => { bases.push(value); return value; } },
    { repoRoot, seed: 1, runs: 40 });
  assert.ok(bases.some(value => expected.includes(value)));
});

test('rose shrinking, mutation and the CLI run budget are deterministic', async t => {
  t.mock.property(process, 'env', { ...process.env, FORGE_PBT_SEED: '2', FORGE_PBT_RUNS: '1' });
  const options = { repoRoot: tempRepo(t), seed: 1, runs: 30 };
  const threshold = await runFuzzTarget({ name: 'threshold', generate: int(0, 100), check: n => n < 80 }, options);
  assert.equal(threshold.crashes[0].minimalInput, 80);
  assert.equal(threshold.totalRuns, 3);
  const target: FuzzTarget<string[]> = {
    name: 'arrays', generate: constant(['ok']), mutate: (a, rng) => [...a, '\0', String(rng.next())],
    check: a => !a.includes('\0'),
  };
  const first = await runFuzzTarget(target, options);
  const second = await runFuzzTarget(target, options);
  assert.deepEqual(first.crashes[0].minimalInput, ['\0']);
  assert.deepEqual(first.crashes[0].originalInput, second.crashes[0].originalInput);
  assert.equal(first.totalRuns, second.totalRuns);
});

test('nested secrets and thrown messages are scrubbed in the report and corpus', async t => {
  const repoRoot = tempRepo(t);
  const secret = 'AKIA' + 'B'.repeat(16);
  const other = 'ghp_' + 'q'.repeat(36);
  const input = { nested: [secret, { password: 'private-value', [other]: 1 }] };
  const result = await runFuzzTarget({
    name: 'redact', generate: constant(input),
    check: async () => { throw new TypeError('bad ' + secret + ' ' + other); },
  }, { repoRoot, saveCorpus: true });
  const [crash] = result.crashes;
  const file = join(repoRoot, '.forge/fuzz-corpus/redact', crash.signature.slice(0, 16) + '.json');
  for (const text of [JSON.stringify(result), readFileSync(file, 'utf8')]) {
    for (const value of [secret, other, 'private-value']) assert.ok(!text.includes(value));
    assert.match(text, /TypeError: bad \[REDACTED\] \[REDACTED\]/);
  }
});

test('raw bytes and negative zero retain their type during replay', async t => {
  const repoRoot = tempRepo(t);
  const targets: FuzzTarget[] = [
    { name: 'bytes', generate: constant(Uint8Array.of(255, 0, 128)), check: v => !(v instanceof Uint8Array && v.includes(255)) },
    { name: 'json', generate: constant({ $forgeBytes: [42] }),
      check: v => !(v && typeof v === 'object' && '$forgeBytes' in v) },
    { name: 'zero', generate: constant(-0), check: v => !Object.is(v, -0) },
  ];
  const generated = await runFuzzSuite(targets, { repoRoot, saveCorpus: true });
  const replay = await runFuzzSuite(targets, { repoRoot, replayOnly: true });
  assert.equal(replay.crashes.length, targets.length);
  assert.deepEqual(replay.crashes.map(c => c.minimalInput), generated.crashes.map(c => c.minimalInput));
});

test('bounded adversarial generators and mutation streams reproduce from the seed', () => {
  function sample() {
    const rng = mulberry32(81);
    return Array.from({ length: 40 }, () => {
      const s = fuzzGen.adversarialString(12).generate(rng, 20).value;
      const bytes = fuzzGen.adversarialBytes(8).generate(rng, 20).value;
      const value = fuzzGen.adversarialJson(2).generate(rng, 20).value;
      assert.ok(s.length <= 12 && bytes.length <= 8);
      return [s, bytes, fuzzGen.mutateString(s, rng), fuzzGen.mutateJson(value, rng)];
    });
  }
  assert.deepEqual(sample(), sample());
});

function cli(cwd: string, ...args: string[]) {
  const child = spawnSync(process.execPath, [join(harness, 'bin/forge.mjs'), 'fuzz', ...args, '--json'], { cwd, encoding: 'utf8' });
  assert.ifError(child.error);
  const report = JSON.parse(child.stdout);
  assert.equal(child.status, report.exitCode);
  return report;
}

test('CLI reports built-in success and rejects missing targets and invalid budgets', t => {
  const root = tempRepo(t);
  const result = cli(root, '--target', 'jcs-canonical', '--runs', '40');
  assert.equal(result.exitCode, 0);
  assert.equal(result.totalRuns, 40);
  for (const args of [['--target', 'missing'], ['--runs', '0'], ['--runs', '100001'], ['--seed', 'NaN']]) {
    assert.equal(cli(root, ...args).exitCode, 2);
  }
});

const moduleTarget = "{name:'project',generate:{generate:()=>({value:'a!b',children:()=>[]})},check:s=>!s.includes('!')}";

test('CLI loads trusted project modules and replays custom regressions', async t => {
  const root = tempRepo(t);
  put(root, 'custom.mjs', 'export default ' + moduleTarget);
  put(root, 'many.ts', 'export const targets = [' + moduleTarget + ']');
  put(root, 'single.ts', 'export const target = ' + moduleTarget);
  for (const file of ['single.ts', 'many.ts']) assert.equal((await loadFuzzTargets(root, file))[0].name, 'project');
  const args = ['--target', 'custom.mjs', '--corpus', 'cases'];
  const first = cli(root, ...args, '--runs', '3', '--seed', '0', '--save-corpus');
  assert.equal(first.exitCode, 1);
  assert.equal(first.seed, 0);
  assert.equal(first.crashes[0].minimalInput, '!');
  const replay = cli(root, ...args, '--replay-only');
  assert.equal(replay.exitCode, 1);
  assert.equal(replay.corpusReplayed, 1);
  assert.equal(replay.totalRuns, 0);
});

test('module and corpus paths reject escapes and redirected components', async t => {
  const repoRoot = tempRepo(t);
  const outside = tempRepo(t);
  const file = put(outside, 'target.mjs', 'export default ' + moduleTarget);
  await assert.rejects(loadFuzzTargets(repoRoot, file));
  await assert.rejects(runFuzzTarget(buggy, { repoRoot, corpusDir: '../escape', saveCorpus: true }));
  const dir = join(repoRoot, 'redirect');
  symlinkSync(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(loadFuzzTargets(repoRoot, 'redirect/target.mjs'));
  await assert.rejects(runFuzzTarget(buggy, { repoRoot, corpusDir: dir, saveCorpus: true }));
  assert.deepEqual(readdirSync(outside), ['target.mjs']);
});
