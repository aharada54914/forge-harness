import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const PROJECT = /for \(const dir of \['src', 'tests', 'scripts', '\.forge', 'changes\/CHG-001'\]\)/g;
const DECIDE = /checkedHook\(JSON\.stringify\(\{ hook_event_name: 'PreToolUse', tool_name: tool, tool_input:/g;

export const HOOK_FIXTURE_RULE =
  'Build the shared hook fixture with hookProject and hookDecide from tests/adversarial/hook-fixture.ts. ' +
  'A second copy lets one hook test keep an old project layout or payload after the other is updated (PR #23).';

export function fixtureCopyLines(source: string): number[] {
  const lines: number[] = [];
  for (const pattern of [PROJECT, DECIDE]) {
    for (const match of source.matchAll(pattern)) lines.push(source.slice(0, match.index).split('\n').length);
  }
  return lines.sort((a, b) => a - b);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

test('shared hook fixture helpers have one implementation', () => {
  const hits = sourceFiles('tests').filter(file => file !== join('tests', 'unit', 'hook-fixture.test.ts')).flatMap(file =>
    fixtureCopyLines(readFileSync(file, 'utf8')).map(line => file + ':' + line));
  assert.deepEqual([...new Set(hits.map(hit => hit.split(':')[0]))], [join('tests', 'adversarial', 'hook-fixture.ts')], HOOK_FIXTURE_RULE);
});

test('the check flags the copied hook-dev-commands project helper', () => {
  const copy = "  for (const dir of ['src', 'tests', 'scripts', '.forge', 'changes/CHG-001']) mkdirSync(join(cwd, dir), { recursive: true });";
  assert.deepEqual(fixtureCopyLines(copy), [1], HOOK_FIXTURE_RULE);
});
