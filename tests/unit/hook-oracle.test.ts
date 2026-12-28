import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const ENVELOPE = /result\.stdout, host === 'antigravity' \? '\{"decision":"allow"\}\\n' : ''/g;

export const HOOK_ORACLE_RULE =
  'Assert the advisory hook envelope with checkedAdvisoryHook from src/verification/hook-oracle.ts. ' +
  'A second copy lets the fuzz target and the test helper drift apart (PR #43 added both).';

export function envelopeAssertionLines(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(ENVELOPE)) lines.push(source.slice(0, match.index).split('\n').length);
  return lines;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

test('advisory hook envelope assertions have one implementation', () => {
  const files = [...sourceFiles('src'), 'tests/adversarial/check-hook.ts'];
  const hits = files.flatMap(file =>
    envelopeAssertionLines(readFileSync(file, 'utf8')).map(line => file + ':' + line));
  assert.deepEqual(hits.map(hit => hit.split(':')[0]), [join('src', 'verification', 'hook-oracle.ts')], HOOK_ORACLE_RULE);
});

test('the check flags the copied fuzz-target envelope assertion', () => {
  const copy = "  assert.equal(result.stdout, host === 'antigravity' ? '{\"decision\":\"allow\"}\\n' : '');";
  assert.deepEqual(envelopeAssertionLines(copy), [1], HOOK_ORACLE_RULE);
});
