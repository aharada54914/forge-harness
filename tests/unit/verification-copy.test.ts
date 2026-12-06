import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { harness, put, tempRepo } from './fixtures.ts';

test('linked worktree verification refuses an acceptance check that changes its private dependency copy', { skip: process.platform === 'win32' }, t => {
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
import { readFileSync, writeFileSync } from 'node:fs';
test('load the installed formatter', () => {
  const path = ${JSON.stringify(dep)};
  const mode = readFileSync(path, 'utf8');
  if (mode === 'rewrite') writeFileSync(path, 'modified in the verification copy');
  else assert.equal(mode, 'stable');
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

  // Changing an ignored workspace dependency invalidates the previous proof and runs the check again.
  put(linked, dep, 'rewrite');
  const refused = forge(verify, 2);
  assert.equal(refused.failed_gate_id, 'verification');
  assert.equal(refused.cached_test_execution, false);
  const reason = refused.checks.find((c: {name: string}) => c.name === 'verification').detail;
  assert.match(reason, /Verification copy differs/);
  assert.equal(readFileSync(join(linked, dep), 'utf8'), 'rewrite');
  const persisted = JSON.parse(readFileSync(join(linked, 'changes/CHG-001/evidence/verify.json'), 'utf8'));
  assert.equal(persisted.status, 'FAIL');
});
