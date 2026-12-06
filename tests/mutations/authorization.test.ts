import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkflowRun } from '../../src/contracts.ts';
import { isAuthorizedToProceed } from '../../src/pure/transitions.ts';

test('a governed run requires verified approval', () => {
  const run = { execution_mode: 'governed', risk_tier: 'tier-1' } as WorkflowRun;
  assert.deepEqual(isAuthorizedToProceed(run, 'SPEC_APPROVED').ok, false);
  assert.equal(isAuthorizedToProceed(run, 'SCOPING').ok, true);
});

test('a one-way boundary pauses even before approval is due', () => {
  const run = { execution_mode: 'governed', risk_tier: 'tier-1' } as WorkflowRun;
  assert.equal(isAuthorizedToProceed(run, 'SCOPING', true).code, 'IRREVERSIBLE_BOUNDARY_PAUSE');
});
