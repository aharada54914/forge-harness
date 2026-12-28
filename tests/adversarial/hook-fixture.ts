import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { checkedHook } from './check-hook.ts';

export function hookProject(t: TestContext, prefix: string, suite: string) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['src', 'tests', 'scripts', '.forge', 'changes/CHG-001']) mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(join(cwd, 'tests/order.test.ts'), suite);
  writeFileSync(join(cwd, 'src/order.ts'), 'export const total = 1;\n');
  return cwd;
}

export function hookDecide(cwd: string, tool: string, input: Record<string, unknown>) {
  const verdict = checkedHook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input }), { cwd, env: {} });
  return verdict.code;
}
