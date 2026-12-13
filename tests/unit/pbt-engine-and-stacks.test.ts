import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ForgeError } from '../../src/contracts.ts';
import { effectiveProtectedConfigs, loadProjectStackConfig, STACK_PACKS } from '../../src/packs/stacks.ts';
import { runRepositoryHygiene } from '../../src/verification/hygiene.ts';
import { checkProperty, checkPropertyAsync, forAll, int, PropertyFailure } from '../../src/verification/pbt-engine.ts';
import { harness, put, tempRepo } from './fixtures.ts';

test('sync and async checks replay the same cases and shrink to the exact boundary', async t => {
  t.mock.property(process, 'env', { ...process.env, FORGE_PBT_SEED: '', FORGE_PBT_RUNS: '' });
  const gen = int(0, 100);
  const opts = { runs: 30, seed: 1 };
  const passed = { name: 'threshold', seed: 1, runs: 30, ok: true, passedRuns: 30 };
  assert.deepEqual(checkProperty('threshold', gen, () => true, opts), passed);
  assert.deepEqual(await checkPropertyAsync('threshold', gen, async () => {}, opts), passed);

  const predicate = (n: number) => n < 80;
  const first = checkProperty('threshold', gen, predicate, opts);
  assert.deepEqual(first, { ...passed, ok: false, passedRuns: 2, failure: {
    run: 2, original: 98, minimal: 80, shrinkSteps: 3, error: 'predicate returned false',
  } });
  assert.deepEqual(checkProperty('threshold', gen, predicate, { seed: first.seed, runs: first.runs }), first);
  assert.deepEqual(await checkPropertyAsync('threshold', gen, async n => predicate(n), opts), first);

  const cause = new Error('threshold reached');
  const throwing = (n: number) => { if (!predicate(n)) throw cause; };
  const rejected = await checkPropertyAsync('threshold', gen, async n => throwing(n), opts);
  assert.deepEqual(rejected.failure, { ...first.failure, error: cause.message });
  assert.throws(() => forAll('threshold', gen, throwing, opts), error =>
    error instanceof PropertyFailure && error.cause === cause && error.message.startsWith(
      'Property "threshold" falsified at run 2 (seed 1; reproduce with FORGE_PBT_SEED=1).\n' +
      'Shrunk counterexample (3 steps): 80\nOriginal counterexample: 98\nFailure: Error: threshold reached'));
});

test('stack markers compose and project configuration can override or retain detection', t => {
  const root = tempRepo(t);
  assert.deepEqual(loadProjectStackConfig(root, harness).stacks, []);
  for (const file of ['tsconfig.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'vite.config.ts']) put(root, file, '');
  const auto = loadProjectStackConfig(root, harness);
  assert.equal(auto.configSource, 'auto-detected');
  assert.deepEqual(auto.stacks, Object.keys(STACK_PACKS));
  assert.equal(auto.adrRulesDir, 'docs/adr');
  assert.deepEqual(STACK_PACKS['python-ruff'].formatters.map(f => f.args('a.py')), [['format', 'a.py'], ['check', '--fix', 'a.py']]);
  const config = { schema: 'forge-config/v1', protectedConfigs: ['.mutations', 'tools/*.lock'],
    plankton: { enabled: false }, adrRulesDir: 'decisions' };
  put(root, 'forge.config.json', config);
  assert.deepEqual(loadProjectStackConfig(root, harness).stacks, auto.stacks);
  put(root, 'forge.config.json', { ...config, stacks: ['python-ruff'] });
  const explicit = loadProjectStackConfig(root, harness);
  assert.equal(explicit.configSource, 'forge.config.json');
  assert.equal(explicit.plankton?.enabled, false);
  assert.equal(explicit.adrRulesDir, 'decisions');
  assert.deepEqual(explicit.stacks, ['python-ruff']);
  const protectedFiles = effectiveProtectedConfigs(explicit);
  assert.ok(protectedFiles.includes('forge.config.json') && protectedFiles.includes('tools/*.lock') && protectedFiles.includes('pyproject.toml'));
  assert.ok(!protectedFiles.includes('tsconfig.json'));
  assert.equal(protectedFiles.filter(name => name === '.mutations').length, 1);
  put(root, 'forge.config.json', { ...config, stacks: [] });
  assert.deepEqual(loadProjectStackConfig(root, harness).stacks, []);
});

test('invalid project configuration is rejected by its schema', t => {
  const root = tempRepo(t);
  for (const input of [{ schema: 'forge-config/v1', stacks: ['unregistered'] }, { schema: 'old' }, {},
    { schema: 'forge-config/v1', plankton: { autoFormat: 'true' } },
    { schema: 'forge-config/v1', hygiene: { maxPointerDocLines: -1 } },
    { schema: 'forge-config/v1', adrRulesDir: '../outside' }, '{']) {
    put(root, 'forge.config.json', input);
    assert.throws(() => loadProjectStackConfig(root, harness), error =>
      error instanceof ForgeError && error.code === 'INVALID_CONFIG' && error.exitCode === 2);
  }
});

test('clean repository hygiene resolves documents, rules and protected filenames', t => {
  const root = tempRepo(t);
  put(root, 'forge.config.json', { schema: 'forge-config/v1', stacks: ['python-ruff'],
    protectedConfigs: ['tooling/*.lock'], adrRulesDir: 'decisions', hygiene: { pointerDocs: ['guides/start.md'] } });
  put(root, 'guides/start.md', [
    '[ADR](../decisions/one.md#status) and `decisions/one.rules.mjs`',
    '[external](https://example.org/guide) [mail](mailto:a@b.test) [section](#here)',
    '`src/*.ts` `changes/CHG-NNN/example.md` `node src/example.ts`',
    '```sh', '[example](missing.txt)', '```',
  ].join('\n'));
  put(root, 'decisions/one.md', '## Status\n\nAccepted\n\nrules: one.rules.mjs');
  put(root, 'decisions/one.rules.mjs', '');
  put(root, 'changes/CHG-001/assumptions.yaml', 'items:\n  - status: provisional\n  - status: accepted\n  - status: overridden\n  - status: blocked');
  put(root, 'nested/pyproject.toml', '');
  put(root, 'tooling/deps.lock', '');
  const report = runRepositoryHygiene(root, harness);
  assert.equal(report.status, 'PASS');
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.protectedConfigsPresent, ['forge.config.json', 'nested/pyproject.toml', 'tooling/deps.lock']);
});

test('a stale Markdown link produces a broken pointer error', t => {
  const root = tempRepo(t);
  put(root, 'AGENTS.md', '[instructions](docs/missing.md#examples)');
  const report = runRepositoryHygiene(root, harness);
  assert.equal(report.exitCode, 1);
  assert.equal(report.status, 'FAIL');
  assert.deepEqual(report.summary, { errors: 1, warnings: 0 });
  const [finding] = report.findings;
  assert.equal(finding.code, 'BROKEN_POINTER');
  assert.equal(finding.file, 'AGENTS.md');
  assert.match(finding.message, /docs\/missing\.md/);
  assert.ok(finding.why && finding.fix);
});

test('pointers cannot escape through parent directories or directory symlinks', t => {
  const root = tempRepo(t);
  const outside = tempRepo(t);
  put(outside, 'outside.md', '');
  symlinkSync(outside, join(root, 'linked'), 'junction');
  put(root, 'CLAUDE.md', '[up](../) and `linked/outside.md`');
  const report = runRepositoryHygiene(root, harness);
  assert.deepEqual(report.findings.map(f => f.code), ['BROKEN_POINTER', 'BROKEN_POINTER']);
});

test('hygiene detects missing companion rules and invalid ADR statuses', t => {
  const root = tempRepo(t);
  put(root, 'docs/adr/one.md', 'Status: Proposed\nrules: missing.rules.ts');
  put(root, 'docs/adr/two.md', 'Accepted in principle.');
  put(root, 'changes/CHG-001/assumptions.yaml', 'items:\n  - status: pending\n  - status: accepted');
  const report = runRepositoryHygiene(root, harness);
  assert.equal(report.exitCode, 1);
  assert.deepEqual(report.findings.map(f => f.code).sort(), ['INVALID_ADR_STATUS', 'INVALID_ADR_STATUS', 'MISSING_ADR_RULE']);
});

test('doctor hygiene CLI returns JSON and exits according to finding severity', t => {
  const root = tempRepo(t);
  const run = () => spawnSync(process.execPath, [join(harness, 'bin/forge.mjs'), 'doctor', '--hygiene', '--json'],
    { cwd: root, encoding: 'utf8' });
  put(root, 'forge.config.json', { schema: 'forge-config/v1', hygiene: { maxPointerDocLines: 1 } });
  put(root, 'AGENTS.md', 'line one\nline two\n');
  const warned = run();
  assert.equal(warned.status, 0, warned.stderr);
  assert.deepEqual(JSON.parse(warned.stdout).summary, { warnings: 1, errors: 0 });
  put(root, 'AGENTS.md', '`src/stale.ts`');
  const failed = run();
  assert.equal(failed.status, 1);
  assert.deepEqual(JSON.parse(failed.stdout), runRepositoryHygiene(root, harness));
  put(root, 'forge.config.json', { schema: 'wrong' });
  const invalid = run();
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).findings[0].code, 'INVALID_CONFIG');
});
