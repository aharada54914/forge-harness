import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inVerificationCopy } from '../../src/ledger/quality-evidence.ts';
import { worktreeFingerprint } from '../../src/ledger/worktree-digest.ts';
import { runSandboxedCommand } from '../../src/packs/support.ts';
import { calibrationHarness, put, tempRepo } from './fixtures.ts';

test('linked worktree verification blocks an acceptance check that writes into its private dependency copy', t => {
  const harness = calibrationHarness(t);
  const main = tempRepo(t);
  const linked = tempRepo(t);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd,
    '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', ...args]);
  const forge = (args: string[], expected = 0) => {
    const child = spawnSync(process.execPath, [join(harness, 'bin/forge.mjs'), ...args, '--json'],
      {cwd: linked, encoding: 'utf8', timeout: 60000});
    assert.equal(child.status, expected, child.stdout + child.stderr);
    return JSON.parse(child.stdout);
  };
  git(main, 'init', '-qb', 'main');
  const check = 'node --test test/formatter.test.mjs';
  put(main, 'src/formatter.mjs', 'export const version = 1;');
  const mutant = {path: 'src/formatter.mjs', find: '= 1', gate_id: 'formatter', test: 'test/formatter.test.mjs', title: 'formatter version'};
  put(main, '.mutations', [
    {...mutant, id: 'wrong-version', replace: '= 2', expected: 'KILLED', check_command: check},
    {...mutant, id: 'syntax-control', replace: '=', expected: 'INVALID_MUTANT'},
  ].map(m => JSON.stringify(m)).join('\n'));
  const dep = 'packages/sub/node_modules/formatter/mode.txt';
  put(main, 'test/formatter.test.mjs', `
import assert from 'node:assert/strict';
import test from 'node:test';
import { version } from '../src/formatter.mjs';
test('formatter version', () => assert.equal(version, 1));
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
test('load the installed formatter', () => {
  const path = ${JSON.stringify(dep)};
  const mode = readFileSync(path, 'utf8');
  if (mode === 'rewrite') {
    assert.throws(() => writeFileSync(path, 'modified in the verification copy'), e => ['EPERM','EACCES','EROFS','ERR_ACCESS_DENIED'].includes(e.code));
    assert.equal(readFileSync(path, 'utf8'), 'rewrite');
  } else assert.equal(mode, 'stable');
});
`);
  put(main, '.gitignore', 'node_modules/\n.forge/run/\n.forge/cache/\n.forge/evidence/\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'Order pricing');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', linked);

  forge(['init', linked]);
  forge(['plan', 'Verify the formatter dependency', '--check', check]);
  git(linked, 'add', '-A');
  git(linked, 'commit', '-qm', 'Track the change');
  put(linked, dep, 'stable');
  forge(['gate-calibration']);
  const verify = ['verify', '--change', 'CHG-001'];
  assert.equal(forge(verify).status, 'PASS');
  assert.equal(forge(verify).cached_test_execution, true);

  // A changed dependency first invalidates calibration. After recalibration the check tries to write in its private Git copy.
  put(linked, dep, 'rewrite');
  assert.equal(forge(verify, 2).code, 'UNCALIBRATED_GATE');
  forge(['gate-calibration']);
  const blocked = forge(verify);
  assert.equal(blocked.status, 'PASS');
  assert.equal(blocked.cached_test_execution, false);
  assert.equal(readFileSync(join(linked, dep), 'utf8'), 'rewrite');
});

test('a test runner that keeps its cache in node_modules completes a change and does not void the calibration', t => {
  const harness = calibrationHarness(t);
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', ...args]);
  const forge = (args: string[], expected = 0) => {
    const child = spawnSync(process.execPath, [join(harness, 'bin/forge.mjs'), ...args, '--json'], {cwd: root, encoding: 'utf8', timeout: 60000});
    assert.equal(child.status, expected, child.stdout + child.stderr);
    return JSON.parse(child.stdout);
  };
  const check = 'node --test test/price.test.mjs';
  put(root, 'src/price.mjs', 'export const price = 1;');
  put(root, '.gitignore', 'node_modules/\n.forge/run/\n.forge/cache/\n.forge/evidence/\n');
  const mutant = {path: 'src/price.mjs', find: '= 1', gate_id: 'price', test: 'test/price.test.mjs', title: 'price'};
  put(root, '.mutations', [
    {...mutant, id: 'wrong-price', replace: '= 2', expected: 'KILLED', check_command: check},
    {...mutant, id: 'syntax-control', replace: '=', expected: 'INVALID_MUTANT'},
  ].map(m => JSON.stringify(m)).join('\n'));
  // Like Vitest, it goes on when it cannot write its cache, and stops when an existing one cannot be read.
  put(root, 'test/price.test.mjs', `
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { price } from '../src/price.mjs';
for (const dir of ['node_modules/.vite', 'node_modules/.vitest-cache']) {
  if (existsSync(dir + '/results.json')) readFileSync(dir + '/results.json');
  try { mkdirSync(dir, {recursive: true}); writeFileSync(dir + '/results.json', String(Math.random())); } catch {}
}
test('price', () => assert.equal(price, 1));
`);
  put(root, 'node_modules/dep/index.js', 'export default 1;');
  git('init', '-qb', 'main');
  forge(['init', root]);
  git('add', '-A');
  git('commit', '-qm', 'Price');
  git('switch', '-qc', 'change');
  forge(['change', 'Keep the price', '--change', 'CHG-001', '--kind', 'refactor', '--check', check]);
  forge(['gate-calibration']);
  const verify = ['verify', '--change', 'CHG-001', '--force'];
  assert.equal(forge(verify).code, 'VERIFIED');
  assert.equal(existsSync(join(root, 'node_modules/.vite')), false);

  // A run outside of Forge writes the cache.
  execFileSync(process.execPath, ['--test', 'test/price.test.mjs'], {cwd: root, env: {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot}});
  assert.ok(existsSync(join(root, 'node_modules/.vitest-cache/results.json')));
  assert.equal(worktreeFingerprint(root, true).testCache, true);
  assert.equal(forge(verify).code, 'VERIFIED');
  put(root, 'node_modules/dep/index.js', 'export default 2;');
  assert.equal(forge(verify, 2).code, 'UNCALIBRATED_GATE');
});


test('verification copies relocate absolute workspace links and enforce the fingerprinted input scope', async t => {
  const root = join(realpathSync(tempRepo(t)), 'project.1 [orders]');
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', ['-C',root,...args]);
  git('init','-qb','main');
  put(root, 'packages/pkg/index.mjs', 'export default 1');
  git('add','packages');
  git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','Package');
  const head = git('rev-parse','HEAD').toString().trim();
  mkdirSync(join(root,'node_modules/@scope'),{recursive:true});
  const depLink = join(root,'node_modules/@scope/pkg');
  symlinkSync(join(root,'packages/pkg'), depLink, 'junction');
  const windows = process.platform === 'win32';
  if (windows) symlinkSync(join(root,'packages/pkg'), join(root,'entry'), 'junction');
  else symlinkSync(join(root,'packages/pkg/index.mjs'), join(root,'entry'));
  const hidden = [
    'packages/pkg/.git/private', 'packages/pkg/.DS_Store',
    'node_modules/module/.git', 'node_modules/module/.DS_Store', 'node_modules/module/.env.test',
    '.forge/evidence/gate-calibration.json', '.forge/cache/cached', '.forge/bin/tool', '.forge/run/worker', '.forge/staged-plugins/pkg',
    'changes/CHG-098/evidence/result', 'changes/CHG-098/.epochs/epoch',
  ];
  for (const file of hidden) put(root,file,'fixture');
  const snapshot = worktreeFingerprint(root,true);
  for (const file of hidden) put(root,file,'excluded');
  assert.deepEqual(worktreeFingerprint(root,true), snapshot);
  await inVerificationCopy(root, head, async cwd => {
    const copy = realpathSync(cwd);
    assert.equal(existsSync(join(copy,'.git')),false);
    assert.equal(existsSync(join(copy,'.git/HEAD')),false);
    assert.deepEqual(worktreeFingerprint(copy,true), snapshot);
    assert.equal(readlinkSync(join(copy,'node_modules/@scope/pkg')), windows ? join(copy,'packages/pkg') : '../../packages/pkg');
    assert.equal(realpathSync(join(copy,'node_modules/@scope/pkg')), join(copy,'packages/pkg'));
    assert.equal(realpathSync(join(copy, windows ? 'entry/index.mjs' : 'entry')), join(copy,'packages/pkg/index.mjs'));
    for (const file of hidden) assert.equal(existsSync(join(copy,file)),false,file);
  });
  rmSync(depLink);
  symlinkSync(windows ? join(root,'packages/pkg') : '../../packages/pkg',depLink,'junction');
  assert.deepEqual(worktreeFingerprint(root,true),snapshot);
  put(root, 'packages/pkg/index.mjs', 'export default 2');
  const edited = worktreeFingerprint(root,true);
  assert.notEqual(edited.digest, snapshot.digest);
  assert.notEqual(edited.dependencyDigest, snapshot.dependencyDigest);
  if (process.platform === 'darwin') {
    const check = 'for file do if cat "$file" >/dev/null 2>&1; then echo "$file"; exit 1; fi; done; cat packages/pkg/index.mjs';
    const result = await runSandboxedCommand(['/bin/sh','-c',check,'check',...hidden,'.git/HEAD'], {
      cwd:root, isolatedInputs:true, readOnlyWorktree:true,
    });
    assert.equal(result.exitCode,0,result.stderr + result.stdout);
    assert.equal(result.stdout,'export default 2');
  }
  const outside = realpathSync(tempRepo(t));
  symlinkSync(outside,join(root,'outside'),'junction');
  assert.throws(() => worktreeFingerprint(root,true), {code:'EXTERNAL_WORKTREE_SYMLINK'});
  await assert.rejects(inVerificationCopy(root,head,async () => {}), {code:'EXTERNAL_WORKTREE_SYMLINK'});
  rmSync(join(root,'outside'));
  symlinkSync(outside,join(root,'node_modules/outside'),'junction');
  assert.throws(() => worktreeFingerprint(root,true), {code:'EXTERNAL_DEPENDENCY_DIRECTORY'});
  await assert.rejects(inVerificationCopy(root,head,async () => {}), {code:'EXTERNAL_DEPENDENCY_DIRECTORY'});
});
