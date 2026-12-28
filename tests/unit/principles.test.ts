import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { route } from '../../src/commands/route.ts';
import { syncHostAdapters } from '../../src/hostgen/sync.ts';
import { PRINCIPLES, principlesForRun } from '../../src/pure/principles.ts';
import { safeEnv } from '../../src/packs/support.ts';
import { recordGateFailure } from '../../src/pure/transitions.ts';
import { writeStateAtomic } from '../../src/ledger/epoch-store.ts';
import { harness, ledgerThrough, readyToShip, runFixture, sha, tempRepo } from './fixtures.ts';

type Delivered = { name: string; text: string }[];
const names = (list: Delivered) => list.map(p => p.name);
const forge = (root: string, ...args: string[]) => forgeIn(root, process.env, ...args);
const forgeIn = (root: string, env: NodeJS.ProcessEnv, ...args: string[]) => {
  const r = spawnSync(process.execPath, [join(harness, 'bin/forge.mjs'), ...args, '--json'], { cwd: root, encoding: 'utf8', env });
  assert.ok(r.stdout, r.stderr);
  assert.equal(r.stderr, '');
  const body = JSON.parse(r.stdout);
  assert.equal(r.status, body.exitCode ?? body.exit_code, r.stdout);
  return body;
};
const code = ['prove-it-works', 'smallest-change', 'test-behaviour', 'verifiable-steps'];
const expected = {
  bugfix: [...code, 'fix-root-causes', 'test-the-assumption'],
  hotfix: [...code, 'fix-root-causes', 'safe-to-repeat'],
  feature: [...code, 'model-the-domain', 'guard-the-boundary', 'safe-to-repeat'],
  refactor: [...code, 'model-the-domain', 'guard-the-boundary', 'migrate-then-delete', 'explain-the-number'],
  deprecation: [...code, 'safe-to-repeat', 'migrate-then-delete'],
  perf: [...code, 'explain-the-number'],
  docs: ['prove-it-works', 'smallest-change'],
  land: ['prove-it-works', 'fix-root-causes'],
  recover: ['prove-it-works', 'smallest-change', 'fix-root-causes', 'test-the-assumption'],
};
function repository(t: TestContext) {
  const root = tempRepo(t);
  for (const args of [['init', '-qb', 'main'], ['-c', 'user.name=Trial', '-c', 'user.email=trial@localhost', 'commit', '--allow-empty', '-qm', 'Baseline']])
    assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  return root;
}

test('route returns the full text of the principles each workflow needs', t => {
  const root = tempRepo(t);
  for (const [workflow, want] of Object.entries(expected)) {
    if (workflow === 'recover') continue; // It needs a recorded change, as the next test shows.
    const { principles } = route(root, 'adjust the total', [], workflow);
    assert.deepEqual(names(principles), want, workflow);
    for (const { name, text } of principles) {
      const source = PRINCIPLES.find(p => p.name === name);
      assert.equal(text, `${source?.rule} ${source?.detail}`, name);
    }
  }
  for (const workflow of ['readonly', 'none', 'stop']) assert.deepEqual(route(root, 'adjust the total', [], workflow).principles, [], workflow);
});

test('resume follows the state of the recorded change, and recover replaces its principles', t => {
  const root = tempRepo(t);
  ledgerThrough(root, 'CHG-001', ['SCOPING']);
  assert.deepEqual(names(route(root, 'continue', [], 'resume').principles), expected.feature);
  assert.deepEqual(names(route(root, 'it failed again', [], 'recover').principles), expected.recover);
  readyToShip(root, 'CHG-002');
  assert.deepEqual(names(route(root, 'continue CHG-002', [], 'resume').principles), expected.land);
});

test('an agent that skips route still receives them when it opens a change', t => {
  const root = repository(t);
  for (const [kind, want] of [['bugfix', expected.bugfix], ['spec-amendment', expected.docs]] as const) {
    const opened = forge(root, 'change', 'Repair the total', '--kind', kind, '--check', 'node --version');
    assert.equal(opened.status, 'PASS', JSON.stringify(opened));
    assert.deepEqual(names(opened.principles), want, kind);
  }
  const started = forge(root, 'hotfix', 'start', 'INC-1', '--commander', 'Ada', '--severity', 'SEV1', '--check', 'node --version');
  assert.deepEqual(names(started.principles), expected.hotfix);
});

test('a resume that stops with an error still delivers them', t => {
  const root = repository(t);
  ledgerThrough(root, 'CHG-001', ['SCOPING', 'SPEC_APPROVED', 'IMPLEMENTING'], { change_kind: 'bugfix' });
  for (const args of [['--resume', 'CHG-001'], ['--resume', 'CHG-001', '--goal', 'Orders pass the acceptance suite']]) {
    const stopped = forge(root, 'overdrive', ...args);
    assert.ok(stopped.status === 'BLOCKED' && stopped.code && stopped.message, JSON.stringify(stopped));
    assert.deepEqual(names(stopped.principles), expected.bugfix, args.join(' '));
  }
  const text = spawnSync(process.execPath, [join(harness, 'bin/forge.mjs'), 'overdrive', '--resume', 'CHG-001'], { cwd: root, encoding: 'utf8' });
  assert.deepEqual([text.status, text.stdout], [2, '']);
  assert.match(text.stderr, /^fix-root-causes: Fix the first wrong step.*Reproduce the failure/m);
  const unknown = forge(root, 'overdrive', '--resume', 'CHG-404');
  assert.deepEqual([unknown.code, unknown.exitCode, unknown.principles], ['LEDGER_NOT_FOUND', 1, undefined]);
});

test('every command that advances a change delivers them when it stops with an error', t => {
  const root = repository(t);
  const env = safeEnv(tempRepo(t));
  const stops = (want: string[], ...args: string[]) => {
    const stopped = forgeIn(root, env, ...args);
    assert.ok(stopped.status === 'BLOCKED' && stopped.code && stopped.message, JSON.stringify(stopped));
    assert.deepEqual(names(stopped.principles), want, args.join(' '));
  };
  stops(expected.feature, 'overdrive', 'Add the search', '--check', 'node --version');
  stops(expected.bugfix, 'overdrive', 'Repair the total', '--kind', 'bugfix', '--change', 'CHG-009', '--check', 'node --version');
  ledgerThrough(root, 'CHG-001', ['SCOPING', 'BLOCKED'], { change_kind: 'bugfix' });
  stops(expected.bugfix, 'unblock', 'CHG-001', '--reverify');
  stops(expected.bugfix, 'overdrive', '--resume', 'CHG-001', '--change-request', 'missing.yaml');
  ledgerThrough(root, 'CHG-002', ['SCOPING']);
  writeStateAtomic(root, 'CHG-002', ({ exit_predicate: _, ...withoutGoal }) => withoutGoal);
  const goalless = forge(root, 'overdrive', '--resume', 'CHG-002');
  assert.equal(goalless.code, 'INVALID_ARGUMENT', JSON.stringify(goalless));
  assert.deepEqual(names(goalless.principles), expected.feature);
  assert.equal(forge(root, 'unblock', 'CHG-404', '--reverify').principles, undefined);
});

test('a first run that lacks its review evidence, and a reconcile, deliver them too', t => {
  const root = repository(t);
  assert.equal(forge(root, 'init', root).exitCode, 0);
  for (const dir of ['.claude', '.codex', '.github/hooks']) rmSync(join(root, dir), { recursive: true, force: true });
  const env = safeEnv(tempRepo(t)); // Only the fixture's own hook and sandbox count, not the developer's editor.
  const first = forgeIn(root, env, 'overdrive', 'Add the search', '--check', 'node --version');
  assert.equal(first.code, 'GATE_EVIDENCE_REQUIRED', JSON.stringify(first));
  assert.deepEqual(names(first.principles), expected.feature);
  const fix = forgeIn(root, env, 'hotfix', 'start', 'INC-1', '--commander', 'Ada', '--severity', 'SEV1', '--check', 'node --version');
  assert.deepEqual(names(fix.principles), expected.hotfix);
  assert.equal(forgeIn(root, env, 'overdrive', '--resume', fix.run.change_id).code, 'GATE_EVIDENCE_REQUIRED');
  const reconcile = forgeIn(root, env, 'reconcile', fix.run.change_id);
  assert.equal(reconcile.code, 'GATE_EVIDENCE_REQUIRED', JSON.stringify(reconcile));
  assert.deepEqual(names(reconcile.principles), expected.hotfix);
  rmSync(join(root, 'changes', fix.run.change_id, 'change.yaml'));
  const undeclared = forgeIn(root, env, 'reconcile', fix.run.change_id);
  assert.equal(undeclared.code, 'ENOENT', JSON.stringify(undeclared));
  assert.deepEqual(names(undeclared.principles), expected.hotfix);
});

test('the diagnosis of a repeated failure delivers the recovery principles', t => {
  const root = repository(t);
  ledgerThrough(root, 'CHG-001', ['SCOPING', 'SPEC_APPROVED', 'IMPLEMENTING']);
  for (let failures = 0; failures < 2; failures++) writeStateAtomic(root, 'CHG-001', run => recordGateFailure(run, 'tests', 'kernel', sha));
  const diagnose = (probe: string, id = 'CHG-001') => forge(root, 'diagnose', 'The total is wrong again', '--attack-premise', '--change', id,
    '--gate', 'tests', '--premise', 'Node runs here', '--probe', probe);
  const refused = diagnose('node --version && node --version');
  assert.ok(refused.status === 'BLOCKED' && refused.message, JSON.stringify(refused));
  assert.deepEqual(names(refused.principles), expected.recover);
  const diagnosis = diagnose('node --version');
  assert.equal(diagnosis.findings?.[0]?.code, 'PREMISE_HELD', JSON.stringify(diagnosis));
  assert.deepEqual(names(diagnosis.principles), expected.recover);
  readyToShip(root, 'CHG-002'); // CI can fail twice while the ledger counts no failure.
  assert.deepEqual(names(diagnose('node --version && node --version', 'CHG-002').principles), expected.recover);
});

test('the state of a change decides what its next step needs', () => {
  const at = (overrides: Parameters<typeof runFixture>[0]) => names(principlesForRun(runFixture(overrides)));
  for (const state of ['SCOPING', 'IMPLEMENTING', 'SELF_CHECKING', 'BLOCKED'] as const) assert.deepEqual(at({ state }), expected.feature, state);
  assert.deepEqual(at({ state: 'BLOCKED', consecutive_same_gate_failures: 1 }), expected.feature);
  assert.deepEqual(at({ state: 'BLOCKED', consecutive_same_gate_failures: 2 }), expected.recover);
  assert.deepEqual(at({ state: 'READY_TO_SHIP' }), expected.land);
  for (const state of ['DELIVERED', 'RECONCILED'] as const) assert.deepEqual(at({ state }), [], state);
});

test('the principles are a declared input of the generated files', t => {
  const watched: string[] = [];
  syncHostAdapters(tempRepo(t), harness, { checkOnly: true, watchInput: path => watched.push(path) });
  assert.ok(watched.includes(join(harness, 'src/pure/principles.ts')), watched.join('\n'));
});

test('the always-loaded rule files state every principle', t => {
  const root = tempRepo(t);
  const all = new Set(Object.keys(expected).flatMap(w => names(route(root, 'adjust the total', [], w).principles)));
  assert.equal(all.size, 11);
  for (const file of ['AGENTS.md', '.github/copilot-instructions.md']) {
    const text = readFileSync(join(harness, file), 'utf8');
    for (const name of all) assert.match(text, new RegExp('^- `' + name + '`: .{20,}\\.$', 'm'), `${file} ${name}`);
  }
});
