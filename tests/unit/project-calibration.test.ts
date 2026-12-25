import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runSandboxedCommand } from '../../src/packs/support.ts';
import { calibrationReceipt, verifiedCalibration } from '../../src/ledger/gate-calibration.ts';
import { computeDependencyDigest } from '../../src/ledger/worktree-digest.ts';
import { calibrationHarness, put, tempRepo } from './fixtures.ts';

const harness = join(import.meta.dirname, '../..');
const pricing = "export function lineCents(unitCents, quantity) {\n  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new RangeError('Invalid quantity');\n  return unitCents * quantity;\n}\n";
const suite = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { lineCents } from '../src/pricing.mjs';\n\n" +
  "test('prices every unit', () => {\n  assert.equal(lineCents(250, 3), 750);\n});\n\n" +
  "test('rejects empty lines', () => {\n  assert.throws(() => lineCents(250, 0), RangeError);\n});\n";
const catalog = [
  {id:'add-instead-of-multiply',check_command:'node --test tests/pricing.test.mjs',path:'src/pricing.mjs',find:'unitCents * quantity',replace:'unitCents + quantity',test:'tests/pricing.test.mjs',title:'prices every unit',expected:'KILLED',gate_id:'pricing'},
  {id:'pricing-syntax-control',path:'src/pricing.mjs',find:"throw new RangeError('Invalid quantity');",replace:"throw new RangeError('Invalid quantity';",test:'tests/pricing.test.mjs',title:'rejects empty lines',expected:'INVALID_MUTANT',gate_id:'pricing'},
];

test('verify needs the project catalog calibration and invalidates calibration when execution inputs change', {skip: process.platform !== 'darwin' && process.platform !== 'win32' && !existsSync('/usr/bin/bwrap')}, t => {
  const harness = calibrationHarness(t);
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
  put(root, 'src/helper.mjs', 'export const factor = 1;\n');
  put(root, 'tests/pricing.test.mjs', "import {factor} from '../src/helper.mjs';\n" + suite.replace('250, 3','250 * factor, 3'));
  put(root, 'packages/sub/node_modules/dep/index.js', 'export const rate = 1;\n');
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
  if (!process.env.FORGE_OS_SANDBOX_PROTECTED_ROOT && existsSync(harnessReceipt)) {
    mkdirSync(join(root, '.forge/evidence'), {recursive: true});
    copyFileSync(harnessReceipt, join(root, '.forge/evidence/gate-calibration.json'));
  }
  put(root, '.mutations', catalog.map(row => JSON.stringify(row)).join('\n') + '\n');
  git('add', '.mutations');
  git('commit', '-qm', 'Pricing mutants');
  const unmeasured = verify(2);
  assert.equal(unmeasured.failed_gate_id, 'gate-calibration', JSON.stringify(unmeasured));

  const calibration = forge(['gate-calibration']);
  assert.equal(calibration.trials[0].executed_command, catalog[0].check_command);
  const receiptPath = join(root,'.forge/evidence/gate-calibration.json');
  const originalReceipt = readFileSync(receiptPath);
  put(root,'.forge/evidence/gate-calibration.json',{...calibration,trials:calibration.trials.map((row: {id:string}) =>
    row.id === catalog[0].id ? {...row,executed_command:'node --version'} : row)});
  assert.equal(verifiedCalibration(root,harness,[catalog[0].check_command!]), undefined);
  writeFileSync(receiptPath,originalReceipt);
  assert.equal(calibration.killed, 1);
  assert.equal(calibration.total_valid_mutants, 1);
  assert.deepEqual(calibration.gates.map((g: {gate_id: string}) => g.gate_id), ['pricing']);
  for (const uncalibrated of ['/usr/bin/true','python3 verify.py','sh verify.sh','sqlite3 orders.db']) {
    assert.equal(verifiedCalibration(root,harness,[uncalibrated]), undefined, uncalibrated);
  }
  assert.equal(verifiedCalibration(root,harness,['node --test tests/pricing.test.mjs'])?.commands.get('node --test tests/pricing.test.mjs'), 'pricing');
  for (const input of ['src/pure/jcs.ts','.forge/bin/fixture-artifact']) {
    const file = join(harness,input);
    const original = existsSync(file) ? readFileSync(file) : undefined;
    mkdirSync(join(harness,'.forge/bin'),{recursive:true});
    assert.equal(verify().status,'PASS');
    appendFileSync(file,'\n// changed runtime\n');
    assert.equal(verify(2).code,'UNCALIBRATED_GATE');
    if (original) writeFileSync(file,original);
    else rmSync(file);
  }
  const fresh = forge(['verify','--change','CHG-001','--force']);
  assert.equal(fresh.checks.find((c: {name: string}) => c.name === 'test').gate_id,'pricing');
  assert.equal(fresh.status, 'PASS');
  assert.equal(fresh.cached_test_execution, false);
  assert.equal(fresh.dependency_digest, computeDependencyDigest(root));
  assert.equal(verify().cached_test_execution, true);

  // Installed dependencies sit outside the worktree fingerprint but still invalidate the proof.
  appendFileSync(join(root, 'packages/sub/node_modules/dep/index.js'), 'export const extra = 2;\n');
  assert.notEqual(computeDependencyDigest(root), fresh.dependency_digest);
  const stale = () => {
    assert.equal(verifiedCalibration(root,harness),undefined);
    assert.equal(verify(2).code,'UNCALIBRATED_GATE');
  };
  stale();
  forge(['gate-calibration']);
  const rerun = verify();
  assert.equal(rerun.status, 'PASS');
  assert.equal(rerun.cached_test_execution, false);
  assert.notEqual(rerun.dependency_digest, fresh.dependency_digest);
  assert.equal(rerun.worktree_digest, fresh.worktree_digest);
  assert.equal(verify().cached_test_execution, true);
  appendFileSync(join(root,'src/helper.mjs'),'// Equivalent implementation.\n');
  stale();
  forge(['gate-calibration']);
  assert.equal(verify().status,'PASS');
  // A commit of the measured files keeps the calibration, and verify still runs again on the new commit.
  git('add', '-A');
  git('commit', '-qm', 'Record the measured files');
  assert.notEqual(verifiedCalibration(root,harness),undefined);
  assert.equal(verify().cached_test_execution, false);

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

test('in-place Seatbelt reads exactly fingerprinted cache and linked workspace inputs', {skip:process.platform !== 'darwin'}, async t => {
  const root = tempRepo(t);
  const cache = 'node_modules/.cache/item';
  put(root, cache, 'cache-data');
  put(root, 'packages/dep/index', 'workspace-data');
  symlinkSync('../packages/dep', join(root,'node_modules/dep'));
  put(root, '.git/aux/node_modules/private/index', 'synthetic metadata');
  const receiptDependency = '.forge/evidence/verify.json/node_modules/private/index';
  put(root, receiptDependency, 'synthetic receipt');
  const read = (file: string) => runSandboxedCommand(['/bin/cat', file], {cwd:root, isolatedInputs:true, readOnlyWorktree:true});
  assert.equal((await read(cache)).stdout, 'cache-data');
  assert.equal((await read('node_modules/dep/index')).stdout, 'workspace-data');
  assert.notEqual((await read('.git/aux/node_modules/private/index')).exitCode, 0);
  assert.notEqual((await read(receiptDependency)).exitCode, 0);
  const before = computeDependencyDigest(root);
  put(root, 'packages/dep/index', 'updated');
  assert.notEqual(computeDependencyDigest(root), before);
});

test('native acceptance commands kill their own semantic mutants and reject unrelated errors', {skip: process.platform !== 'darwin' && !existsSync('/usr/bin/bwrap')}, t => {
  const root = tempRepo(t);
  const harness = calibrationHarness(t);
  const python = 'python3 check.py';
  const shell = 'sh check.sh';
  put(root, 'total.sql', 'SELECT 3 * 5;\n');
  put(root, 'check.py', [
    'import sqlite3, sys',
    'query = open("total.sql").read()',
    'if sqlite3.connect(":memory:").execute(query).fetchone()[0] != 15:',
    '    print("price assertion failed")',
    '    sys.exit(1)',
  ].join('\n') + '\n');
  put(root, 'price.sh', 'price=15\n');
  put(root, 'check.sh', '. ./price.sh\nif [ "$price" != 15 ]; then echo "shell price assertion failed"; exit 1; fi\n');
  const price = {id:'sql-total', gate_id:'sql-price', check_command:python, path:'total.sql', test:'check.py', title:'sql computes price',
    failure_marker:'price assertion failed', find:'3 * 5', replace:'3 + 5', expected:'KILLED'};
  const rows = [price,
    {id:'shell-total', gate_id:shell, path:'price.sh', test:'check.sh', title:'shell computes price',
      failure_marker:'shell price assertion failed', find:'price=15', replace:'price=10', expected:'KILLED'},
    {...price, id:'invalid-python', path:'check.py', find:'import sqlite3, sys', replace:'import )', expected:'INVALID_MUTANT'},
  ];
  const measure = () => spawnSync(process.execPath,[join(harness,'tests/mutations/run-mutations.ts'),'--root',root,'--write-receipt'],{encoding:'utf8'});
  put(root,'.mutations',rows.map(row => JSON.stringify(row)).join('\n'));
  const git = (...args: string[]) => execFileSync('git',['-C',root,'-c','user.name=Test','-c','user.email=test@localhost',...args]);
  const forge = (...args: string[]) => spawnSync(process.execPath,[join(harness,'bin/forge.mjs'),...args,'--json'],{cwd:root,encoding:'utf8'});
  git('init','-qb','main');
  put(root,'.gitignore','.forge/cache/\n.forge/run/\n.forge/evidence/\n');
  assert.equal(forge('init').status,0);
  git('add','.');
  git('commit','-qm','Native acceptance fixture');
  assert.equal(forge('plan','Observe pricing','--check',python,'--check',shell).status,0);
  git('add','.');
  git('commit','-qm','Track pricing goals');
  const verify = () => forge('verify','--change','CHG-001');
  const measured = measure();
  assert.equal(measured.status,0,measured.stderr);
  assert.equal(JSON.parse(measured.stdout).killed,2);
  const calibrated = verifiedCalibration(root,harness,[python,shell]);
  assert.equal(calibrated?.commands.get(python),'sql-price');
  assert.equal(calibrated?.commands.get(shell),shell);
  assert.equal(verifiedCalibration(root,harness,['/usr/bin/true']),undefined);
  const complete = verify();
  assert.equal(complete.status,0,complete.stdout + complete.stderr);
  assert.deepEqual(JSON.parse(complete.stdout).checks.filter((row:{name:string}) => row.name === 'test')
    .map((row:{gate_id:string}) => row.gate_id), ['sql-price',shell]);

  rows[0] = {...price, replace:'missing_column'};
  put(root,'.mutations',rows.map(row => JSON.stringify(row)).join('\n'));
  const broken = measure();
  assert.notEqual(broken.status,0);
  assert.match(broken.stderr,/Unexpected test failure for sql-total/);
  assert.equal(verifiedCalibration(root,harness,[python]),undefined);
  const stale = verify();
  assert.equal(stale.status,2,stale.stdout);
  assert.equal(JSON.parse(stale.stdout).code,'UNCALIBRATED_GATE');
});

test('read-only verification can run a mutation catalog without creating repository evidence', async t => {
  const root = tempRepo(t);
  put(root,'src/pricing.mjs',pricing);
  put(root,'tests/pricing.test.mjs',suite);
  put(root,'.mutations',catalog.map(row => JSON.stringify(row)).join('\n'));
  const runner = join(harness,'tests/mutations/run-mutations.ts');
  put(root,'package.json',{scripts:{test:'node ' + JSON.stringify(runner.replaceAll('\\','/')) + ' --root .'}});
  const commands = [['npm','test']];
  if (process.platform === 'linux') commands.push([process.execPath, runner, '--root', '.']);
  for (const command of commands) {
    const result = await runSandboxedCommand(command,{cwd:root, readOnlyWorktree:true,
      requireOsSandbox:true, isolatedInputs:true, allowedReadDirs:[harness]});
    if (process.platform === 'win32' && result.exitCode !== 0) {
      assert.match(result.stderr,/SANDBOX_UNAVAILABLE: Windows refused nested MXC isolation \(0x800706D9\)/);
      assert.doesNotMatch(result.stdout,/"killed":/);
    } else {
      assert.equal(result.exitCode,0,result.stdout + result.stderr);
      assert.match(result.stdout,/"killed": 1/);
      assert.ok(result.stdout.includes(JSON.stringify(catalog[0].check_command)));
    }
    assert.equal(existsSync(join(root,'.forge')),false);
  }
  if (process.platform === 'win32') {
    // On Windows the coordinator runs on the desktop. Both the baseline and the
    // planted command must run in fresh read-only MXC containers.
    put(root,'package.json',{scripts:{test:catalog[0].check_command}});
    put(root,'.mutations',catalog.map((row,i)=>JSON.stringify(i === 0 ? {...row,check_command:'npm test'} : row)).join('\n'));
    const measured = spawnSync(process.execPath,[runner,'--root',root],{encoding:'utf8'});
    assert.equal(measured.status,0,measured.stderr);
    const proof = JSON.parse(measured.stdout);
    assert.equal(proof.killed,1);
    assert.equal(proof.trials[0].executed_command,'npm test');
    assert.equal(proof.trials[0].classification,'KILLED');
    assert.equal(existsSync(join(root,'.forge')),false);
  }
  put(root,'.mutations',catalog.map(row => JSON.stringify({...row,check_command:'node --version'})).join('\n'));
  const unrelated = spawnSync(process.execPath,[runner,'--root',root],{encoding:'utf8'});
  assert.notEqual(unrelated.status,0);
  assert.match(unrelated.stderr,/Unproven mutant/);
});

test('external calibration binds transitive Harness sources, packages and every native artifact', t => {
  const project = tempRepo(t), runtime = tempRepo(t);
  for (const dir of [project,runtime]) execFileSync('git',['-C',dir,'init','-qb','main']);
  put(project,'src/pricing.mjs',pricing);
  put(project,'tests/pricing.test.mjs',suite);
  put(project,'.mutations',catalog.map(row => JSON.stringify(row)).join('\n'));
  const trials = catalog.map(m => ({id:m.id, classification:m.expected as 'KILLED'|'INVALID_MUTANT',
    ...(m.check_command && {executed_command:m.check_command}), exit:1, baseline_output_sha256:'1'.repeat(64), mutant_output_sha256:'2'.repeat(64)}));
  const inputs = ['src/pure/jcs.ts','node_modules/util/index.js','.forge/bin/peer'];
  for (const input of inputs) put(runtime,input,'original');
  mkdirSync(join(project,'.forge/evidence'),{recursive:true});
  put(project,'.forge/evidence/gate-calibration.json',calibrationReceipt(project,trials,runtime));
  for (const input of inputs) {
    assert.ok(verifiedCalibration(project,runtime));
    put(runtime,input,'modified');
    assert.equal(verifiedCalibration(project,runtime),undefined,input);
    put(runtime,input,'original');
  }
  assert.ok(verifiedCalibration(project,runtime));
  const alias = join(runtime,'.forge/bin/alias');
  if (process.platform === 'win32') symlinkSync(tempRepo(t), alias, 'junction');
  else symlinkSync('peer',alias);
  assert.equal(verifiedCalibration(project,runtime),undefined);
});
