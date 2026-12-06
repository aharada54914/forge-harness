// P3 — workflow kernel (653d4a3 transitions.ts), single-vendor degradation (c1ee933/046c987 quality-evidence.ts),
// one-way doors, Attack-the-Premise gate-failure accounting, and the hotfix genesis edge (epoch-store.ts encode()).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { WORKFLOW_STATES, type WorkflowRun, type WorkflowState } from '../../src/contracts.ts';
import { initChangeLedger, readState } from '../../src/ledger/epoch-store.ts';
import { evaluatorIndependence, requireIndependentEvaluations } from '../../src/ledger/quality-evidence.ts';
import { sha256Hex } from '../../src/pure/jcs.ts';
import { modelFamily } from '../../src/pure/model-family.ts';
import { evaluateTransition, isAuthorizedToProceed, recordGateFailure, recordPremiseCheck } from '../../src/pure/transitions.ts';
import { date, evidence, runFixture, sha, tempRepo } from '../unit/fixtures.ts';
import {
  array, bool, constant, elements, frequency, int, oneOf, property, record, stringOf, subarray, tuple, unicode,
} from './shrinking-pbt.ts';

/** Independent copy of 01-core-kernel §3.1. */
const GRAPH: Record<WorkflowState, readonly WorkflowState[]> = {
  INIT: ['SCOPING', 'HOTFIX_EXPEDITED'],
  SCOPING: ['SPEC_EVALUATING', 'SPEC_APPROVED', 'BLOCKED', 'FAILED'],
  SPEC_EVALUATING: ['SPEC_APPROVED', 'SCOPING', 'BLOCKED', 'FAILED'],
  SPEC_APPROVED: ['IMPLEMENTING', 'BLOCKED'],
  IMPLEMENTING: ['SELF_CHECKING', 'BLOCKED', 'FAILED'],
  SELF_CHECKING: ['EVALUATING', 'READY_TO_SHIP', 'IMPLEMENTING', 'BLOCKED', 'FAILED', 'UNKNOWN'],
  EVALUATING: ['READY_TO_SHIP', 'IMPLEMENTING', 'BLOCKED', 'FAILED'],
  READY_TO_SHIP: ['DELIVERED', 'IMPLEMENTING', 'BLOCKED'],
  HOTFIX_EXPEDITED: ['RECONCILING', 'BLOCKED', 'FAILED', 'UNKNOWN'],
  RECONCILING: ['RECONCILED', 'BLOCKED', 'FAILED'],
  UNKNOWN: ['SELF_CHECKING', 'RECONCILING', 'BLOCKED', 'FAILED'],
  BLOCKED: ['SCOPING', 'SELF_CHECKING', 'RECONCILING', 'FAILED'],
  FAILED: ['SCOPING'],
  DELIVERED: [],
  RECONCILED: [],
};

const state = elements(...WORKFLOW_STATES);
const grant = { mode: 'overdrive', granted_at: date, granted_by_invocation: true, irreversible_boundary: 'pause-at-apply' } as const;
const runArb = record({
  state,
  risk_tier: elements<WorkflowRun['risk_tier']>('tier-0', 'tier-1', 'tier-2'),
  execution_mode: elements<WorkflowRun['execution_mode']>('overdrive', 'governed'),
  change_kind: elements<NonNullable<WorkflowRun['change_kind']>>('feature', 'bugfix', 'hotfix', 'refactor', 'spec-amendment', 'deprecation'),
  coverage_complete: bool(),
  hasGrant: bool(),
  staleGrant: bool(),
  hasApproval: bool(),
  justification: elements('', '   ', 'Outage INC-42 on checkout'),
  failures: int(0, 3),
}).map(r => runFixture({
  state: r.state, risk_tier: r.risk_tier, execution_mode: r.execution_mode, change_kind: r.change_kind,
  coverage_complete: r.coverage_complete,
  ...(r.hasGrant ? { autonomy_grant: { ...grant, ...(r.staleGrant ? { head_sha: '2'.repeat(40) } : {}) } } : {}),
  ...(r.hasApproval ? { approval: { mechanism: 'signed-tag', approver: 'operator', approved_at: date, target_sha: sha, verified: true } } : {}),
  ...(r.justification ? { hotfix_justification: r.justification } : {}),
  ...(r.failures ? { consecutive_same_gate_failures: r.failures, last_failed_gate_id: 'acceptance' } : {}),
}));
const optsArb = record({
  evidence: bool(),
  fresh: bool(),
  door: bool(),
  gate: elements<string | undefined>(undefined, 'acceptance', 'lint'),
  passed: elements<boolean | undefined>(undefined, true, false),
});
const options = (o: { evidence: boolean; fresh: boolean; door: boolean; gate?: string; passed?: boolean }) => ({
  actor: 'kernel', gitSha: sha, now: date,
  ...(o.evidence ? { evidenceSha256: evidence } : {}),
  issueFreshGrant: o.fresh, crossesIrreversibleDoor: o.door,
  ...(o.gate !== undefined ? { gateId: o.gate } : {}), ...(o.passed !== undefined ? { gatePassed: o.passed } : {}),
});

test('P3: illegal edges are always denied and no call ever mutates its input run', t => {
  let accepted = 0;
  property(t, tuple(runArb, state, optsArb), ([run, to, o]) => {
    const before = structuredClone(run);
    const result = evaluateTransition(run, to, options(o));
    assert.deepEqual(run, before, 'evaluateTransition is pure');
    if (!GRAPH[run.state].includes(to)) {
      assert.equal(result.ok, false);
      if (!result.ok) assert.ok(['ILLEGAL_TRANSITION', 'UNKNOWN_STATE'].includes(result.code), result.code);
    } else if (result.ok) {
      accepted++;
      assert.equal(result.next.state, to);
      assert.equal(result.next.history.length, run.history.length + 1);
      assert.equal(result.next.history.at(-1)?.from, run.state);
      if (to === 'BLOCKED') assert.equal(result.next.autonomy_grant, undefined, 'BLOCKED revokes the grant');
    }
  }, { runs: 2000 });
  assert.ok(accepted > 50, 'the generator reaches accepted transitions');
});

test('P3: a one-way door always pauses with IRREVERSIBLE_BOUNDARY_PAUSE regardless of autonomy_grant or mode', t => {
  property(t, tuple(runArb, state, optsArb), ([run, to, o]) => {
    const auth = isAuthorizedToProceed(run, to, true, sha);
    assert.equal(auth.ok, false);
    assert.equal(auth.code, 'IRREVERSIBLE_BOUNDARY_PAUSE');
    const open = evaluateTransition(run, to, options({ ...o, door: false }));
    const door = evaluateTransition(run, to, options({ ...o, door: true }));
    assert.equal(door.ok, false, 'a door is never crossed by the kernel');
    if (open.ok && !door.ok) {
      assert.equal(door.code, 'IRREVERSIBLE_BOUNDARY_PAUSE');
      assert.equal(door.exitCode, 2);
    }
  }, { runs: 1500 });
});

// ---------------------------------------------------------------------------------------------------
// Single-vendor degradation: DEGRADED_SINGLE_VENDOR evidence never satisfies delivery.
// ---------------------------------------------------------------------------------------------------

const models = ['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-5.4', 'codex-1', 'o3-mini', 'gemini-3-pro', 'google-palm'] as const;
const evaluatorRows = array(elements(...models), { minLength: 1, maxLength: 4 }).map(list => list.map((model, i) => ({
  role: 'gate-evaluator-' + 'abcd'[i], evaluator_id: 'eval-' + i, model_id: model, model_family: modelFamily(model),
})));

test('P3: evaluator independence is INDEPENDENT, DEGRADED_SINGLE_VENDOR or refused exactly per the author family', t => {
  property(t, tuple(evaluatorRows, elements('anthropic', 'openai', 'google' as const), bool()), ([rows, author, allowSingle]) => {
    const withAuthor = rows.map(r => ({ ...r, author_model_family: author }));
    const shared = withAuthor.some(r => r.model_family === author);
    if (shared && !allowSingle) {
      assert.throws(() => evaluatorIndependence(withAuthor, author, allowSingle), { code: 'EVALUATOR_NOT_INDEPENDENT' });
    } else {
      assert.equal(evaluatorIndependence(withAuthor, author, allowSingle), shared ? 'DEGRADED_SINGLE_VENDOR' : 'INDEPENDENT');
    }
    // An evaluator that misreports its family or omits the author family is never trusted.
    const forged = [{ ...withAuthor[0], model_family: withAuthor[0].model_family === 'openai' ? 'google' : 'openai' }];
    assert.throws(() => evaluatorIndependence(forged, author, true), { code: 'EVALUATOR_IDENTITY_REQUIRED' });
    assert.throws(() => evaluatorIndependence([{ ...withAuthor[0], author_model_family: undefined }], author, true),
      { code: 'EVALUATOR_IDENTITY_REQUIRED' });
  }, { runs: 600 });
});

test('P3: delivery refuses any degraded evaluation, both as latest receipts and inside committed history', t => {
  const root = realpathSync(tempRepo(t));
  const evidenceDir = join(root, 'changes/CHG-001/evidence');
  const verdict = elements('INDEPENDENT', 'DEGRADED_SINGLE_VENDOR', 'UNKNOWN');
  property(t, tuple(subarray(['eval-spec', 'eval-gate', 'eval-visual']), array(verdict, { minLength: 3, maxLength: 3 }), verdict, bool()),
    ([names, verdicts, historic, recordHistory]) => {
      rmSync(evidenceDir, { recursive: true, force: true });
      mkdirSync(evidenceDir, { recursive: true });
      names.forEach((name, i) => writeFileSync(join(evidenceDir, name + '.json'), JSON.stringify({ independence: verdicts[i] })));
      const history: WorkflowRun['history'] = [];
      if (recordHistory) {
        const review = JSON.stringify({ independence: historic });
        const reviewHash = sha256Hex(review);
        writeFileSync(join(evidenceDir, reviewHash + '.json'), review);
        const decision = JSON.stringify({ gate_receipts: { 'eval-spec': reviewHash } });
        const decisionHash = sha256Hex(decision);
        writeFileSync(join(evidenceDir, decisionHash + '.json'), decision);
        history.push({ from: 'SPEC_EVALUATING', to: 'SPEC_APPROVED', timestamp: date, actor: 'kernel', git_sha: sha, evidence_sha256: decisionHash });
      }
      const run = runFixture({ state: 'READY_TO_SHIP', risk_tier: 'tier-1', history });
      const degraded = names.some((_, i) => verdicts[i] !== 'INDEPENDENT') || (recordHistory && historic !== 'INDEPENDENT');
      if (degraded) assert.throws(() => requireIndependentEvaluations(root, run), { code: 'EVALUATOR_NOT_INDEPENDENT' });
      else assert.doesNotThrow(() => requireIndependentEvaluations(root, run));
    }, { runs: 250 });
});

// ---------------------------------------------------------------------------------------------------
// Attack-the-Premise accounting
// ---------------------------------------------------------------------------------------------------

type GateEvent = { kind: 'fail' | 'premise'; gate: string } | { kind: 'pass' };
const gate = elements('acceptance', 'lint', 'typecheck');
const gateEvent = frequency<GateEvent>(
  [5, gate.map(g => ({ kind: 'fail' as const, gate: g }))],
  [2, constant({ kind: 'pass' as const })],
  [1, gate.map(g => ({ kind: 'premise' as const, gate: g }))],
);

test('P3: the same-gate failure streak counts only consecutive failures of one gate and blocks the third attempt', t => {
  const base = runFixture({ state: 'IMPLEMENTING', autonomy_grant: grant });
  property(t, tuple(array(gateEvent, { maxLength: 12 }), gate), ([events, retryGate]) => {
    let run = base;
    let count = 0;
    let last: string | undefined;
    for (const event of events) {
      if (event.kind === 'fail') {
        run = recordGateFailure(run, event.gate, 'kernel', sha);
        count = last === event.gate ? count + 1 : 1;
        last = event.gate;
      } else if (event.kind === 'pass') {
        const result = evaluateTransition(run, 'SELF_CHECKING',
          { actor: 'kernel', gitSha: sha, evidenceSha256: evidence, now: date, gateId: 'acceptance', gatePassed: true });
        assert.ok(result.ok, JSON.stringify(result));
        run = { ...result.next, state: 'IMPLEMENTING', history: [] };
        count = 0;
        last = undefined;
      } else {
        run = recordPremiseCheck(run, { gate_id: event.gate, shared_premise: 'fixture premise', probe_command: 'node --test',
          probe_result: 'exit 1', falsified: true, timestamp: date });
        if (last === event.gate) count = 0;
      }
      assert.equal(run.consecutive_same_gate_failures ?? 0, count);
      assert.equal(run.last_failed_gate_id, last);
    }
    const next = last === retryGate ? count + 1 : 1;
    const retry = evaluateTransition({ ...run, state: 'SELF_CHECKING' }, 'IMPLEMENTING',
      { actor: 'kernel', gitSha: sha, now: date, gateId: retryGate, gatePassed: false });
    if (next >= 2) {
      assert.ok(!retry.ok && retry.code === 'PREMISE_ATTACK_REQUIRED' && retry.exitCode === 2, JSON.stringify(retry));
    } else {
      assert.ok(retry.ok, JSON.stringify(retry));
      assert.equal(retry.next.consecutive_same_gate_failures, next);
    }
  }, { runs: 800 });
});

test('P3: gate failures require a real gate, actor and commit identity', t => {
  property(t, tuple(elements('', ' ', '\t', 'acceptance'), elements('', '  ', 'kernel'), elements(sha, 'abc', sha.toUpperCase(), '')),
    ([gateId, actor, gitSha]) => {
      const valid = gateId.trim() !== '' && actor.trim() !== '' && /^[a-f0-9]{40}$/.test(gitSha);
      if (valid) assert.equal(recordGateFailure(runFixture(), gateId, actor, gitSha).consecutive_same_gate_failures, 1);
      else assert.throws(() => recordGateFailure(runFixture(), gateId, actor, gitSha), TypeError);
    }, { runs: 200 });
});

// ---------------------------------------------------------------------------------------------------
// Hotfix genesis
// ---------------------------------------------------------------------------------------------------

test('P3: INIT enters HOTFIX_EXPEDITED only for a justified tier-2 hotfix, which never starts in SCOPING', t => {
  const kinds = elements<NonNullable<WorkflowRun['change_kind']>>('hotfix', 'feature', 'bugfix', 'refactor');
  const tiers = elements<WorkflowRun['risk_tier']>('tier-2', 'tier-0', 'tier-1');
  const reasons = oneOf(elements('', ' \t '), unicode({ minLength: 1, maxLength: 40 }));
  property(t, tuple(kinds, tiers, reasons, elements<WorkflowState>('HOTFIX_EXPEDITED', 'SCOPING'), elements<WorkflowRun['execution_mode']>('overdrive', 'governed')),
    ([kind, tier, reason, to, mode]) => {
      const run = runFixture({ state: 'INIT', change_kind: kind, risk_tier: tier, execution_mode: mode, hotfix_justification: reason });
      const result = evaluateTransition(run, to, { actor: 'kernel', gitSha: sha, now: date });
      const expected = to === 'HOTFIX_EXPEDITED' ? kind === 'hotfix' && tier === 'tier-2' && reason.trim() !== '' : kind !== 'hotfix';
      assert.equal(result.ok, expected, JSON.stringify(result));
      if (result.ok && to === 'HOTFIX_EXPEDITED') {
        assert.equal(result.next.hotfix_justification, reason);
        assert.deepEqual(result.next.history.at(-1), { from: 'INIT', to: 'HOTFIX_EXPEDITED', timestamp: date, actor: 'kernel', git_sha: sha });
      }
      if (!result.ok) assert.equal(result.exitCode, 2);
    }, { runs: 800 });
});

test('P3: every hotfix genesis epoch persists the expedited edge and its justification', t => {
  const justification = stringOf('abcdefghijklmnopqrstuvwxyz ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.:#/()日本語', { minLength: 1, maxLength: 120 })
    .filter(s => s.trim() !== '');
  property(t, tuple(justification, int(1, 999)), ([reason, n]) => {
    const root = tempRepo(t);
    const id = 'CHG-' + String(n).padStart(3, '0');
    initChangeLedger(root, runFixture({ change_id: id, change_kind: 'hotfix', risk_tier: 'tier-2', hotfix_justification: reason,
      history: [{ from: null, to: 'INIT', timestamp: date, actor: 'kernel', git_sha: sha }] }));
    const projection = JSON.parse(readFileSync(join(root, 'changes', id, 'state.json'), 'utf8'));
    assert.equal(projection.state, 'HOTFIX_EXPEDITED');
    assert.deepEqual([projection.events[0].from, projection.events[0].to], ['INIT', 'HOTFIX_EXPEDITED']);
    assert.equal(projection.hotfix_justification, reason);
    const run = readState(root, id);
    assert.equal(run.state, 'HOTFIX_EXPEDITED');
    assert.equal(run.hotfix_justification, reason);
    rmSync(root, { recursive: true, force: true });
  }, { runs: 25 });
});
