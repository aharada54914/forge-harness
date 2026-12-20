import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ALLOWED_WORKFLOW_TRANSITIONS } from '../../src/pure/transitions.ts';

function edges(path: string, start: string, end: string) {
  const text = readFileSync(new URL('../../' + path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const section = text.split(start)[1]?.split(end)[0];
  assert.ok(section, path);
  const found = new Set<string>();
  for (const [, body] of section.matchAll(/^```mermaid\n([\s\S]*?)^```/gm)) {
    const [chart, ...lines] = body.trim().split('\n');
    assert.match(chart, /^flowchart (TD|LR)$/);
    for (const line of lines.filter(l => l.trim())) {
      const edge = line.match(/^\s*([A-Z_]+) -->(?:\|[^|]+\|)? ([A-Z_]+)\s*$/);
      assert.ok(edge, line);
      found.add(edge[1] + '/' + edge[2]);
    }
  }
  return found;
}

test('Overdrive overview covers all states, and detailed diagrams preserve every legal edge', () => {
  const canonical = new Set(Object.entries(ALLOWED_WORKFLOW_TRANSITIONS)
    .flatMap(([from, targets]) => targets.map(to => from + '/' + to)));
  const overview = edges('README.md', '## Overdrive の進み方', '### 同じゲート');
  for (const edge of overview) assert.ok(canonical.has(edge), edge);
  assert.deepEqual(new Set([...overview].flatMap(edge => edge.split('/'))), new Set(Object.keys(ALLOWED_WORKFLOW_TRANSITIONS)));
  assert.deepEqual(edges('docs/spec/specs/01-core-kernel.md', '**通常の遷移**', '### 3.1'), canonical);
});
