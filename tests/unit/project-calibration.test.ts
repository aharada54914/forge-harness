import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { computeDependencyDigest } from '../../src/ledger/worktree-digest.ts';
import { put, tempRepo } from './fixtures.ts';

const harness = join(import.meta.dirname, '../..');
const pricing = "export function lineCents(unitCents, quantity) {\n  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new RangeError('Invalid quantity');\n  return unitCents * quantity;\n}\n";
const suite = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { lineCents } from '../src/pricing.mjs';\n\n" +
  "test('prices every unit', () => {\n  assert.equal(lineCents(250, 3), 750);\n});\n\n" +
  "test('rejects empty lines', () => {\n  assert.throws(() => lineCents(250, 0), RangeError);\n});\n";
const catalog = [
  {id:'add-instead-of-multiply',path:'src/pricing.mjs',find:'unitCents * quantity',replace:'unitCents + quantity',test:'tests/pricing.test.mjs',title:'prices every unit',expected:'KILLED',gate_id:'pricing'},
  {id:'pricing-syntax-control',path:'src/pricing.mjs',find:"throw new RangeError('Invalid quantity');",replace:"throw new RangeError('Invalid quantity';",test:'tests/pricing.test.mjs',title:'rejects empty lines',expected:'INVALID_MUTANT',gate_id:'pricing'},
];

test('verify needs the project catalog calibration and reruns tests when installed dependencies change', {skip: process.platform !== 'darwin'}, t => {
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', ...args]);
  const forge = (args: string[], expected = 0) => {
    const result = spawnSync(process.execPath, [join(harness, 'bin/forge.mjs'), ...args, '--json'], {cwd: root, encoding: 'utf8', timeout: 240000});
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  git('init', '-qb', 'main');
  put(root, '.gitignore', 'node_modules/\n.forge/run/\n.forge/cache/\n.forge/evidence/\n');
  put(root, 'src/pricing.mjs', pricing);
  put(root, 'tests/pricing.test.mjs', suite);
  put(root, 'node_modules/dep/index.js', 'export const rate = 1;\n');
  forge(['init', root]);
  git('add', '-A');
  git('commit', '-qm', 'Pricing fixture');
  forge(['plan', 'Price every unit', '--check', 'node --test tests/pricing.test.mjs']);
  git('add', '-A');
  git('commit', '-qm', 'Track the change');
  const verify = (expected = 0) => forge(['verify', '--change', 'CHG-001'], expected);

  // Without its own catalog a project cannot calibrate, even holding the Harness's receipt.
  assert.equal(forge(['gate-calibration'], 2).code, 'MUTATION_CATALOG_REQUIRED');
  const harnessReceipt = join(harness, '.forge/evidence/gate-calibration.json');
  if (existsSync(harnessReceipt)) {
    mkdirSync(join(root, '.forge/evidence'), {recursive: true});
    copyFileSync(harnessReceipt, join(root, '.forge/evidence/gate-calibration.json'));
  }
  put(root, '.mutations', catalog.map(row => JSON.stringify(row)).join('\n') + '\n');
  git('add', '.mutations');
  git('commit', '-qm', 'Pricing mutants');
  assert.equal(verify(2).failed_gate_id, 'gate-calibration');

  const calibration = forge(['gate-calibration']);
  assert.equal(calibration.killed, 1);
  assert.equal(calibration.total_valid_mutants, 1);
  assert.deepEqual(calibration.gates.map((g: {gate_id: string}) => g.gate_id), ['pricing']);
  const fresh = verify();
  assert.equal(fresh.status, 'PASS');
  assert.equal(fresh.cached_test_execution, false);
  assert.equal(fresh.dependency_digest, computeDependencyDigest(root));
  assert.equal(verify().cached_test_execution, true);

  // Installed dependencies sit outside the worktree fingerprint but still invalidate the proof.
  appendFileSync(join(root, 'node_modules/dep/index.js'), 'export const extra = 2;\n');
  const rerun = verify();
  assert.equal(rerun.status, 'PASS');
  assert.equal(rerun.cached_test_execution, false);
  assert.notEqual(rerun.dependency_digest, fresh.dependency_digest);
  assert.equal(rerun.worktree_digest, fresh.worktree_digest);
  assert.equal(verify().cached_test_execution, true);
  put(root, 'node_modules/.cache/tool/state', 'scratch');
  assert.equal(verify().cached_test_execution, true);

  // A calibrated pricing test cannot vouch for a newly selected acceptance suite.
  put(root, 'tests/unrelated.test.mjs', "import test from 'node:test'; test('another gate', () => {});");
  put(root, 'package.json', JSON.stringify({scripts:{test:'node --test tests/unrelated.test.mjs'}}));
  const unrelated = verify(2);
  assert.equal(unrelated.failed_gate_id, 'gate-calibration');
  assert.equal(unrelated.gate_calibration_verified, false);
  rmSync(join(root, 'package.json'));
  rmSync(join(root, 'tests/unrelated.test.mjs'));
  assert.equal(verify().status, 'PASS');

  // A changed calibrated source needs a new measurement instead of reusing the old receipt.
  const source = join(root, 'src/pricing.mjs');
  writeFileSync(source, readFileSync(source, 'utf8').replace('quantity < 1', 'quantity <= 0'));
  git('commit', '-qam', 'Equivalent guard');
  assert.equal(verify(2).failed_gate_id, 'gate-calibration');
});
