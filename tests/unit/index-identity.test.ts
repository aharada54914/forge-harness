import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { worktreeFingerprint } from '../../src/ledger/worktree-digest.ts';
import { put, tempRepo } from './fixtures.ts';

test('receipts survive index cache refresh, format conversion and split-index storage', t => {
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  git('init', '-qb', 'main');
  const file = put(root, 'tracked', 'same bytes');
  git('add', '--', 'tracked');
  const raw = () => readFileSync(join(root, '.git/index'));
  const before = raw();
  const fingerprint = worktreeFingerprint(root, true);
  utimesSync(file, 1000000000, 1000000000);
  git('update-index', '--refresh');
  assert.notDeepEqual(raw(), before);
  assert.deepEqual(worktreeFingerprint(root, true), fingerprint);
  for (const args of [['--index-version', '4'], ['--split-index'], ['--no-split-index']]) {
    git('update-index', ...args);
    assert.equal(worktreeFingerprint(root).digest, fingerprint.digest, args.join(' '));
  }
});

for (const format of ['sha1', 'sha256']) test(`index-only changes invalidate receipts with ${format} objects`, t => {
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  git('init', '--object-format=' + format, '-qb', 'main');
  const name = process.platform === 'win32' ? 'odd name' : 'odd\tname\n';
  put(root, name, '');
  const digest = () => worktreeFingerprint(root).digest;
  const untracked = digest();
  git('read-tree', '--empty');
  assert.equal(digest(), untracked, 'absent and empty index');
  git('add', '-N', '--', name);
  const intent = digest();
  git('add', '--', name);
  const staged = digest();
  assert.equal(new Set([untracked, intent, staged]).size, 3);
  git('config', 'diff.orderFile', 'nonexistent-order-file');
  assert.equal(digest(), staged, 'local diff ordering must not affect empty staged files');
  for (const flag of ['skip-worktree', 'assume-unchanged']) {
    git('update-index', '--' + flag, '--', name);
    assert.notEqual(digest(), staged, flag);
    git('update-index', '--no-' + flag, '--', name);
    assert.equal(digest(), staged);
  }
  git('update-index', '--chmod=+x', '--', name);
  assert.notEqual(digest(), staged, 'mode');
  const blob = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], {input:'other'}).toString().trim();
  git('update-index', '--cacheinfo', '100644', blob, name);
  const content = digest();
  assert.notEqual(content, staged);
  git('update-index', '--force-remove', '--', name);
  const stages = [1, 2, 3].map(stage => {
    git('update-index', '--force-remove', '--', name);
    execFileSync('git', ['-C', root, 'update-index', '-z', '--index-info'], {input:`100644 ${blob} ${stage}\t${name}\0`});
    return digest();
  });
  assert.equal(new Set([content, ...stages]).size, 4);
  git('update-index', '--force-remove', '--', name);
  git('update-index', '--add', '--cacheinfo', '100644', blob, 'another path');
  assert.notEqual(digest(), content, 'path');
});

test('sparse-index directories and their expanded entries give the same receipt', t => {
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  git('init', '-qb', 'main');
  put(root, 'inside/data', 'kept');
  put(root, 'outside/data', 'omitted');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'data');
  git('sparse-checkout', 'set', '--cone', '--sparse-index', 'inside');
  assert.match(git('ls-files', '--sparse').toString(), /outside\/\n/);
  const before = worktreeFingerprint(root);
  git('sparse-checkout', 'reapply', '--no-sparse-index');
  assert.deepEqual(worktreeFingerprint(root), before);
});
