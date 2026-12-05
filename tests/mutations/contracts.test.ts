import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { renderStatechart } from '../../src/packs/ddd.ts';
import { isAuthorizedToProceed, validateExitPredicate } from '../../src/pure/transitions.ts';
import { evaluatePreToolHook, scanAntiAlibi } from '../../src/security/hook-guard.ts';
import type { WorkflowRun } from '../../src/contracts.ts';

const fixtures = join(import.meta.dirname, 'fixtures');

test('a governed run requires verified approval', () => {
  const run = { execution_mode: 'governed', risk_tier: 'tier-1' } as WorkflowRun;
  assert.deepEqual(isAuthorizedToProceed(run, 'SPEC_APPROVED').ok, false);
  assert.equal(isAuthorizedToProceed(run, 'SCOPING').ok, true);
});

test('a one-way boundary pauses even before approval is due', () => {
  const run = { execution_mode: 'governed', risk_tier: 'tier-1' } as WorkflowRun;
  assert.equal(isAuthorizedToProceed(run, 'SCOPING', true).code, 'IRREVERSIBLE_BOUNDARY_PAUSE');
});

test('the Antigravity denial uses a successful exit and an explicit deny', () => {
  const payload = JSON.stringify({ toolCall: { name: 'write_to_file', args: { TargetFile: '.agents/hooks.json', CodeContent: '{}' } } });
  const result = evaluatePreToolHook(payload);
  assert.equal(result.code, 'CONTROL_PLANE_TAMPERING');
  assert.equal(result.exitCode, 0);
  assert.equal(JSON.parse(result.stdout).decision, 'deny');
});

test('a duration alone cannot finish a workflow', () => {
  const result = validateExitPredicate({ summary: 'Run for 4 hours', check_commands: ['node --test'] });
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /INVALID_DURATION_PREDICATE/);
});

test('order safety detects each invalid state-machine step', async () => {
  const result = await renderStatechart(join(fixtures, 'Order.tla'), { mutationsPath: join(fixtures, 'Order.mutations') });
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.gateCalibrationVerified, true);
  assert.equal(result.mutants.length, 3);
  for (const mutant of result.mutants) {
    assert.equal(mutant.status, 'KILLED');
    assert.notEqual(mutant.exit_code, 0);
    assert.ok(mutant.violated.includes('OrderSafety'));
  }
});

test('order-service source has no unapproved suppression', () => {
  const file = join(fixtures, 'order-service.ts');
  assert.deepEqual(scanAntiAlibi(file, readFileSync(file, 'utf8')), []);
});
