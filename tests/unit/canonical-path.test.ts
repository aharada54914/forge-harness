import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const BARE = /realpathSync(?!\.native)\s*\(/g;

export const CANONICAL_PATH_RULE =
  'Canonicalize with fs.realpathSync.native, not fs.realpathSync. ' +
  'The JavaScript realpath keeps Windows 8.3 short names and some symlink spellings distinct, ' +
  'so a containment check can accept one spelling and miss the other (c869aa5, ff85e35).';

export function bareRealpathLines(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(BARE)) lines.push(source.slice(0, match.index).split('\n').length);
  return lines;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

test('repository sources resolve existing paths with realpathSync.native', () => {
  const hits = sourceFiles('src').flatMap(file =>
    bareRealpathLines(readFileSync(file, 'utf8')).map(line => file + ':' + line));
  assert.deepEqual(hits, [], CANONICAL_PATH_RULE);
});

test('the check flags the pre-fix verification-copy canonicalization', () => {
  // Reconstructed from c869aa5^ src/ledger/quality-evidence.ts. The JavaScript realpath
  // left the private Git directory and the checkout root in different spellings.
  const preFix = [
    'export function copyWorkingInputs(root: string, copyRoot: string) {',
    '  root = realpathSync(root);',
    '  copyRoot = realpathSync(copyRoot);',
    '  if (realpathSync(out) !== out) blocked(rel);',
    '}',
  ].join('\n');
  assert.deepEqual(bareRealpathLines(preFix), [2, 3, 4], CANONICAL_PATH_RULE);
});
