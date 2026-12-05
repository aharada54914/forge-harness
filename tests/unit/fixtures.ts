import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type { WorkflowRun } from '../../src/contracts.ts';

export const harness = resolve(import.meta.dirname, '../..');
export const sha = '1'.repeat(40);
export const date = '2026-12-05T00:00:00Z';
export const evidence = 'a'.repeat(64);

export function tempRepo(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'forge-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
export function put(root: string, name: string, content: unknown) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}
export const schema = (name: string) => JSON.parse(readFileSync(join(harness, 'schemas', name + '.schema.json'), 'utf8'));
export function runFixture(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    schema: 'forge-workflow-ledger/v1', run_id: 'run-unit', change_id: 'CHG-001', change_kind: 'feature',
    state: 'INIT', risk_tier: 'tier-1', execution_mode: 'overdrive', git_base_sha: sha,
    fencing_token: 1, coverage_complete: false, open_questions_count: 0,
    exit_predicate: { summary: 'Orders pass the acceptance suite', check_commands: ['node --test'] },
    history: [], ...overrides,
  };
}
