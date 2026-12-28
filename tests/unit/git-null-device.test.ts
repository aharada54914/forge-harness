import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const IDENTIFIER = /\bdevNull\b/g;
const SKIP = new Set(['.git', 'node_modules']);
const SELF = join('tests', 'unit', 'git-null-device.test.ts');

export const GIT_NULL_DEVICE_RULE =
  'Pass Git the path /dev/null. os.devNull is \\\\.\\nul on Windows, and Git for Windows does not accept that as an order file or hooks path (82cb0b9).';

export function devNullLines(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(IDENTIFIER)) lines.push(source.slice(0, match.index).split('\n').length);
  return lines;
}

function files(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    if (SKIP.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (path === SELF) return [];
    if (entry.isDirectory()) return files(path);
    return /\.(?:[cm]?[jt]s|mjs)$/.test(entry.name) ? [path] : [];
  });
}

test('Git arguments use /dev/null rather than os.devNull', () => {
  const hits = files('.').flatMap(file => devNullLines(readFileSync(file, 'utf8')).map(line => file + ':' + line));
  assert.deepEqual(hits, [], GIT_NULL_DEVICE_RULE);
});

test('the check flags the pre-fix staged-diff order file', () => {
  // Reconstructed from 90fa89f src/ledger/worktree-digest.ts. Node's devNull
  // made `git diff -O` follow a Windows NUL path instead of Git's null device.
  const preFix = [
    "import { devNull } from 'node:os';",
    "git('diff', '--cached', '-O' + devNull, empty.tree, '--');",
  ].join('\n');
  assert.deepEqual(devNullLines(preFix), [1, 2], GIT_NULL_DEVICE_RULE);
});
