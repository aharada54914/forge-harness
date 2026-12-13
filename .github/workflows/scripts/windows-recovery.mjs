import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

assert.equal(process.platform, 'win32');
const names = ['unblock resumes', 'governed hotfix', 'an irreversible ADR', 'linked worktree verification'];
const child = spawnSync(process.execPath, [
  '--test', '--test-reporter=tap', '--test-name-pattern=^(' + names.join('|') + ')',
  'tests/unit/software-factory.test.ts', 'tests/unit/verification-copy.test.ts',
], {encoding:'utf8', windowsHide:true});
assert.ifError(child.error);
process.stdout.write(child.stdout);
process.stderr.write(child.stderr);
assert.equal(child.status, 0);
assert.match(child.stdout, /^# pass 4\s*$/m);
assert.match(child.stdout, /^# skipped 0\s*$/m);
for (const name of names) assert.match(child.stdout, new RegExp('^ok [0-9]+ - ' + name, 'm'));
