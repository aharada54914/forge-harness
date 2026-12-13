import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const COMPARATOR = /a < b \? -1 : a > b \? 1 : 0/g;

export const CODE_UNIT_ORDER_RULE =
  'Compare strings with cmpCodeUnit from src/packs/support.ts. ' +
  'A second copy sorts evidence in a different order when only one of them is updated (57afe1f, de324c9).';

export function comparatorLines(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(COMPARATOR)) lines.push(source.slice(0, match.index).split('\n').length);
  return lines;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

test('code-unit order has one implementation', () => {
  const hits = sourceFiles('src').flatMap(file =>
    comparatorLines(readFileSync(file, 'utf8')).map(line => file + ':' + line));
  assert.deepEqual(hits.map(hit => hit.split(':')[0]), [join('src','packs','support.ts')], CODE_UNIT_ORDER_RULE);
});

test('the check flags the copied domain-codegen comparator', () => {
  // Reconstructed from de324c9 src/packs/domain-codegen.ts, added the day after cmpCodeUnit.
  const copy = 'const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);';
  assert.deepEqual(comparatorLines(copy), [1], CODE_UNIT_ORDER_RULE);
});
