import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = join(import.meta.dirname, '../..');
const forge = (...args: string[]) => {
  const r = spawnSync(process.execPath, [join(root, 'bin/forge.mjs'), ...args], { cwd: root, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
};
const RENAMED: Array<[string[], string]> = [
  [['arena'], 'compare'],
  [['interrogate'], 'prove-findings'],
  [['hillclimb'], 'measure'],
  [['ketchup'], 'trail-audit'],
  [['comment-sicko'], 'check-comments'],
  [['statechart'], 'domain model-check'],
  [['domain', 'statechart'], 'domain model-check'],
];

test('the help lists the current command names and none of the old ones', () => {
  const names = forge('--help').out.split('\n').map(line => line.trim());
  for (const [old, current] of RENAMED) {
    assert.ok(names.some(line => line.startsWith(current + ' ')), current);
    assert.ok(!names.some(line => line.startsWith(old.join(' ') + ' ')), old.join(' '));
  }
});

test('an old command name runs nothing and points to the current one', () => {
  for (const [old, current] of RENAMED) {
    for (const extra of [[], ['CHG-001', '--metric', 'node -v']]) {
      const { status, out } = forge(...old, ...extra);
      assert.equal(status, 2, old.join(' ') + '\n' + out);
      assert.match(out, new RegExp(`forge ${old.join(' ')} is now forge ${current}\\b`));
    }
  }
});

test('the current names reach their commands', () => {
  assert.match(forge('compare', 'q').out, /--candidates/);
  assert.match(forge('prove-findings').out, /--findings/);
  assert.match(forge('measure').out, /--metric/);
  assert.match(forge('trail-audit', 'nope').out, /CHG-/);
  assert.match(forge('domain', 'model-check').out, /Missing state machine file/);
  const clean = forge('check-comments', 'src/pure/route.ts', '--json');
  assert.equal(clean.status, 0, clean.out);
  assert.equal(JSON.parse(clean.out).command, 'forge check-comments');
});

test('no tracked file calls a command or the comment agent by an old name', () => {
  const words = '(?:arena|interrogate|hillclimb|ketchup|statechart|comment-sicko)\\b';
  const old = new RegExp(`\\b[Ff]orge(?:\\.mjs)? (?:domain )?${words}|\\bforge\\([^)\\n]*?\\[(?:'domain', ?)?'${words}|comment-sicko`);
  for (const call of ['node bin/forge.mjs arena x', 'Invoke-Forge hillclimb', "forge(['ketchup', id])", "forge(root, ['domain', 'statechart'])"])
    assert.match(call, old);
  // Records of past runs, and the three files that map an old name to its replacement.
  const allowed = /^(?:changes|reports)\/|^(?:docs\/reference\.md|src\/cli\.ts|tests\/unit\/command-names\.test\.ts)$/;
  const files = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).stdout.split('\0')
    .filter(file => file && !allowed.test(file) && existsSync(join(root, file)));
  assert.ok(files.includes('README.md') && files.includes('AGENTS.md'));
  for (const file of files) {
    assert.doesNotMatch(file, old);
    assert.doesNotMatch(readFileSync(join(root, file), 'utf8'), old, file);
  }
  assert.doesNotMatch(readFileSync(join(root, 'AGENTS.md'), 'utf8'), new RegExp('\\b' + words));
});
