import assert from 'node:assert/strict';
import test from 'node:test';
import { WORKFLOW_STATES } from '../../src/contracts.ts';
import type { WorkflowRun, WorkflowState } from '../../src/contracts.ts';
import { classifyRestack, evaluateTransition, isAuthorizedToProceed, recordGateFailure, recordPremiseCheck, validateExitPredicate } from '../../src/pure/transitions.ts';
import { date, evidence, runFixture, sha } from './fixtures.ts';

const opts = { actor: 'kernel', gitSha: sha, evidenceSha256: evidence, now: date };
const hotfix = { change_kind: 'hotfix', risk_tier: 'tier-2', hotfix_justification: 'Reconcile failed order commits' } as const;

function advance(run: WorkflowRun, state: WorkflowState, issueFreshGrant = false): WorkflowRun {
  const result = evaluateTransition(run, state, { ...opts, issueFreshGrant });
  assert.ok(result.ok, JSON.stringify(result));
  return result.next;
}
test('every state pair matches the documented graph in both execution modes', () => {
  const graph: Record<WorkflowState, WorkflowState[]> = {
    INIT: ['SCOPING', 'HOTFIX_EXPEDITED'],
    SCOPING: ['SPEC_EVALUATING', 'SPEC_APPROVED', 'BLOCKED', 'FAILED'],
    SPEC_EVALUATING: ['SCOPING', 'SPEC_APPROVED', 'BLOCKED', 'FAILED'],
    SPEC_APPROVED: ['IMPLEMENTING', 'BLOCKED'],
    IMPLEMENTING: ['SELF_CHECKING', 'BLOCKED', 'FAILED'],
    SELF_CHECKING: ['IMPLEMENTING', 'BLOCKED', 'UNKNOWN', 'FAILED', 'EVALUATING', 'READY_TO_SHIP'],
    EVALUATING: ['IMPLEMENTING', 'BLOCKED', 'FAILED', 'READY_TO_SHIP'],
    READY_TO_SHIP: ['DELIVERED', 'IMPLEMENTING', 'BLOCKED'],
    HOTFIX_EXPEDITED: ['RECONCILING', 'BLOCKED', 'UNKNOWN', 'FAILED'],
    RECONCILING: ['RECONCILED', 'BLOCKED', 'FAILED'],
    UNKNOWN: ['SELF_CHECKING', 'RECONCILING', 'BLOCKED', 'FAILED'],
    BLOCKED: ['SCOPING', 'SELF_CHECKING', 'RECONCILING', 'FAILED'],
    FAILED: ['SCOPING'], DELIVERED: [], RECONCILED: [],
  };
  const issuance = new Set(['SCOPING/SPEC_APPROVED', 'SPEC_EVALUATING/SPEC_APPROVED',
    'HOTFIX_EXPEDITED/RECONCILING', 'BLOCKED/SELF_CHECKING', 'BLOCKED/RECONCILING']);
  const hotfixStates: WorkflowState[] = ['HOTFIX_EXPEDITED', 'RECONCILING', 'RECONCILED'];
  for (const execution_mode of ['overdrive', 'governed'] as const) {
    for (const from of WORKFLOW_STATES) {
      for (const to of WORKFLOW_STATES) {
        const edge = from + '/' + to;
        const expedited = hotfixStates.includes(from) || hotfixStates.includes(to);
        const run = runFixture({
          risk_tier: 'tier-0', ...(expedited ? hotfix : {}), state: from, execution_mode,
          coverage_complete: true,
          ...(execution_mode === 'governed'
            ? {approval: {mechanism:'signed-tag', approver:'operator', approved_at:date, target_sha:sha, verified:true}}
            : {autonomy_grant:{mode:'overdrive', granted_at:date, granted_by_invocation:true, irreversible_boundary:'pause-at-apply'}}),
        });
        const result = evaluateTransition(run, to, {...opts, issueFreshGrant: execution_mode === 'overdrive' && issuance.has(edge)});
        assert.equal(result.ok, graph[from].includes(to), execution_mode + ' ' + edge + ' ' + JSON.stringify(result));
      }
    }
  }
});
test('full feature graph records ordered evidence and immutable history', () => {
  const initial = runFixture({ coverage_complete: true });
  let current = initial;
  for (const state of ['SCOPING','SPEC_EVALUATING','SPEC_APPROVED','IMPLEMENTING','SELF_CHECKING','EVALUATING','READY_TO_SHIP','DELIVERED'] as const) {
    const previous = current;
    current = advance(current, state, state === 'SPEC_APPROVED');
    assert.deepEqual(current.history.at(-1), { from: previous.state, to: state, timestamp: date, actor: 'kernel', git_sha: sha, evidence_sha256: evidence });
  }
  assert.equal(initial.history.length, 0);
  const invalid = evaluateTransition(current, 'IMPLEMENTING', opts);
  assert.ok(!invalid.ok && invalid.code === 'ILLEGAL_TRANSITION');
});
test('four grant issuance points require fresh authority, including both blocked recovery targets', () => {
  const edges: [WorkflowState, WorkflowState, Partial<WorkflowRun>][] = [
    ['SCOPING','SPEC_APPROVED',{ risk_tier: 'tier-0' }],
    ['SPEC_EVALUATING','SPEC_APPROVED',{}], ['HOTFIX_EXPEDITED','RECONCILING',hotfix],
    ['BLOCKED','SELF_CHECKING',{}], ['BLOCKED','RECONCILING',hotfix],
  ];
  for (const [from, to, overrides] of edges) {
    const run = runFixture({state: from, ...overrides, autonomy_grant: {
      mode: 'overdrive', granted_at: '2026-01-01T00:00:00Z', granted_by_invocation: true, irreversible_boundary: 'pause-at-apply',
    }});
    const stale = evaluateTransition(run, to, opts);
    assert.ok(!stale.ok && stale.code === 'FRESH_GRANT_REQUIRED');
    const next = advance(run, to, true);
    assert.deepEqual(next.autonomy_grant, { mode: 'overdrive', granted_at: date, head_sha: sha, granted_by_invocation: true, irreversible_boundary: 'pause-at-apply' });
  }
  const denied = evaluateTransition(runFixture(), 'SCOPING', { ...opts, issueFreshGrant: true });
  assert.ok(!denied.ok && denied.code === 'GRANT_ISSUANCE_FORBIDDEN');
});
test('hotfix takes expedited tier-2 lane through fresh grant and reconciliation', () => {
  for (const input of [runFixture(), runFixture({...hotfix, risk_tier:'tier-1'}), runFixture({...hotfix, hotfix_justification:''})])
    assert.equal(evaluateTransition(input, 'HOTFIX_EXPEDITED', opts).ok, false);
  const initial = runFixture({...hotfix, coverage_complete:true});
  assert.equal(evaluateTransition(initial, 'SCOPING', opts).ok, false);
  const expedited = advance(initial, 'HOTFIX_EXPEDITED');
  assert.equal(expedited.autonomy_grant, undefined);
  assert.equal(advance(advance(expedited, 'RECONCILING', true), 'RECONCILED').state, 'RECONCILED');
});
test('authorization enforces mode, HEAD and one-way boundary', () => {
  const run = runFixture({ execution_mode:'governed' });
  assert.equal(isAuthorizedToProceed(run, 'IMPLEMENTING').code, 'APPROVAL_REQUIRED');
  assert.equal(isAuthorizedToProceed(run, 'SCOPING', true).code, 'IRREVERSIBLE_BOUNDARY_PAUSE');
  run.approval = { mechanism:'signed-tag', approver:'operator', approved_at:date, target_sha:sha, verified:true };
  assert.equal(isAuthorizedToProceed(run, 'IMPLEMENTING', false, '2'.repeat(40)).code, 'APPROVAL_STALE');
  assert.equal(isAuthorizedToProceed(run, 'IMPLEMENTING', false, sha).ok, true);
});
test('duration is rejected in summaries and checks', () => {
  for (const predicate of [{summary:'run overnight',check_commands:['node --test']}, {summary:'検証を2時間',check_commands:['node --test']},
    {summary:'checks pass',check_commands:['sleep 60']}, {summary:'checks pass',check_commands:['node --test'],metric_target:'one hour'}]) {
    const result = validateExitPredicate(predicate);
    assert.ok(!result.valid && result.errors.some(s => s.startsWith('INVALID_DURATION_PREDICATE:')));
  }
  assert.equal(validateExitPredicate({summary:'checks pass',check_commands:['node --test'],metric_target:'latency <= 3 seconds'}).valid,true);
});
test('two consecutive failures require an executed probe against the same premise', () => {
  let run = advance(runFixture({state:'SPEC_EVALUATING'}),'SPEC_APPROVED',true);
  run = advance(advance(run, 'IMPLEMENTING'), 'SELF_CHECKING');
  run = recordGateFailure(run, 'order', 'reviewer', sha);
  assert.equal(evaluateTransition(run,'IMPLEMENTING',opts).ok,true);
  run = recordGateFailure(run, 'order', 'reviewer', sha);
  const probe = {gate_id:'order',shared_premise:'Unique id',probe_command:'node --test',probe_result:'duplicate confirmed',falsified:true,timestamp:date};
  for (const candidate of [run,recordPremiseCheck(run,{...probe,gate_id:'another'})]) {
    const result = evaluateTransition(candidate,'IMPLEMENTING',opts);
    assert.ok(!result.ok && result.code === 'PREMISE_ATTACK_REQUIRED');
  }
  assert.equal(evaluateTransition(recordPremiseCheck(run,probe),'IMPLEMENTING',opts).ok,true);
});
test('restack classification checks overlap, merge cleanliness and stable patch identity', () => {
  const base = {touchedPaths:['./src/order.ts'],upstreamDeltaPaths:['README.md'],mergeTreeClean:true,oldPatchId:sha,newPatchId:sha,contractOverlap:false};
  assert.equal(classifyRestack(base),'case-1-disjoint');
  const overlap = {...base,upstreamDeltaPaths:['src/order.ts']};
  assert.equal(classifyRestack(overlap),'case-2-patch-id-identical');
  for (const change of [{...overlap,newPatchId:'2'.repeat(40)}, {...base,contractOverlap:true}, {...base,mergeTreeClean:false}])
    assert.equal(classifyRestack(change),'case-3-full-reverify');
});
