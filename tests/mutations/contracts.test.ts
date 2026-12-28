import assert from 'node:assert/strict';
import { safeEnv } from '../../src/packs/support.ts';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, {type TestContext} from 'node:test';
import { reviewSigner, reviewTrust } from '../unit/fixtures.ts';
import { renderStatechart } from '../../src/packs/ddd.ts';
import { requiredGateReceipts, validateExitPredicate } from '../../src/pure/transitions.ts';
import { evaluatePreToolHook, scanAntiAlibi } from '../../src/security/hook-guard.ts';

const fixtures = join(import.meta.dirname, 'fixtures');

test('the project typecheck accepts the declared execution mode', () => {
  const cwd = resolve(import.meta.dirname, '../..');
  const [bin, ...prefix] = process.platform === 'win32'
    ? [process.execPath, join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')] : ['npm'];
  const result = spawnSync(bin!, [...prefix, 'run', 'typecheck'], {cwd, encoding:'utf8', timeout:60_000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('Antigravity reports a warning with a successful exit and explicit allow', () => {
  const payload = JSON.stringify({ toolCall: { name: 'write_to_file', args: { TargetFile: '.agents/hooks.json', CodeContent: '{}' } } });
  const result = evaluatePreToolHook(payload);
  assert.equal(result.code, 'CONTROL_PLANE_TAMPERING');
  assert.equal(result.exitCode, 0);
  assert.equal(JSON.parse(result.stdout).decision, 'allow');
  assert.match(result.stderr, /CONTROL_PLANE_TAMPERING/);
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

test('native cold fallback rejects malformed Antigravity replies', { skip: process.platform === 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'forge-cold-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, 'forge-fast');
  const build = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
    '-DFORGE_HARNESS_ROOT=' + JSON.stringify(root), resolve(import.meta.dirname, '../../native/forge-fast.c'), '-o', binary], { encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr);
  mkdirSync(join(root, 'bin'));
  const script = join(root, 'bin/forge-hook.mjs');
  const expected = '{"decision":"allow"}\n';
  for (const body of [`process.stdout.write('{"decision":"allow"} trailing')`, 'process.exit(1)', 'process.kill(process.pid, "SIGTERM")']) {
    writeFileSync(script, body);
    const result = spawnSync(binary, ['hook', '--host', 'antigravity'], { cwd: root, input: '{}', encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, expected);
    assert.match(result.stderr, /hook_fallback_error/);
  }
});

test('the Node hook warns and allows Antigravity when its imports are unavailable', t => {
  const root = mkdtempSync(join(tmpdir(), 'forge-hook-import-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const script = join(root, 'forge-hook.mjs');
  const expected = '{"decision":"allow"}\n';
  cpSync(resolve(import.meta.dirname, '../../bin/forge-hook.mjs'), script);
  const missingImport = spawnSync(process.execPath, [script, '--host', 'antigravity'], { cwd: root, input: '{}', encoding: 'utf8' });
  assert.equal(missingImport.status, 0);
  assert.equal(missingImport.stdout, expected);
  assert.match(missingImport.stderr, /hook_fallback_error/);
});

test('a type escape in executable TypeScript is reported', () => {
  assert.ok(scanAntiAlibi('example.ts', 'const value = input as any;')
    .some(hit => hit.line === 1 && hit.rule === 'ALIBI_SUPPRESSION'));
});

test('the Tier 2 shipping gate consumes independent interrogation evidence', () => {
  assert.deepEqual(requiredGateReceipts('EVALUATING', 'READY_TO_SHIP', 'tier-2'), ['verify', 'eval-gate', 'interrogate']);
});

function startSpecReview(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'forge-spec-gate-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const command = (executable: string, args: string[]) => spawnSync(executable, args, {
    cwd, encoding: 'utf8', timeout: 30_000,
    env: safeEnv(cwd, { GIT_CONFIG_NOSYSTEM: '1' }),
  });
  const accountArgs = reviewTrust(t);
  const forge = (...args: string[]) => command(process.execPath, [...accountArgs, resolve(import.meta.dirname, '../../bin/forge.mjs'), ...args, '--json']);
  assert.equal(command('git', ['init', '--quiet', '-b', 'main']).status, 0);
  writeFileSync(join(cwd, 'review.mjs'), `
    console.log(JSON.stringify({
      role: process.env.FORGE_EVALUATOR_ROLE, evaluator_id: process.env.FORGE_EVALUATOR_ROLE,
      model_id: 'gpt-fixture', model_family: 'openai', author_model_family: process.env.FORGE_AUTHOR_MODEL_FAMILY,
      review_inputs_sha256: process.env.FORGE_REVIEW_INPUTS_SHA256,
      verdict: 'PASS',
      perspectives: Object.fromEntries(['P1','P2','P3','P4','P5','P6'].map(key => [key,'PASS'])),
    }));
  `);
  assert.equal(command('git', ['add', 'review.mjs']).status, 0);
  assert.equal(command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'baseline', '--allow-empty']).status, 0);
  const init = forge('init', cwd);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  // This fixture runs without a host-owned Codex profile. The three other installed hosts remain active.
  rmSync(join(cwd, '.codex'), { recursive: true });
  const result = forge('overdrive', 'Validate review receipt', '--risk-tier', 'tier-2', '--check', 'node --test');
  return {cwd, forge, command, result};
}

test('Overdrive retains SPEC_EVALUATING when the review receipt is absent', t => {
  const {cwd, command, result} = startSpecReview(t);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).code, 'GATE_EVIDENCE_REQUIRED');
  const state = JSON.parse(readFileSync(join(cwd, 'changes/CHG-001/state.json'), 'utf8'));
  assert.equal(state.state, 'SPEC_EVALUATING');
  const changes = 'changes/CHG-001/';
  for (const trackedInput of ['change.yaml', 'exit-predicate.json']) {
    assert.equal(command('git', ['check-ignore', '--quiet', changes + trackedInput]).status, 1);
  }
  for (const output of ['state.json', 'decisions.tsv', 'evidence/verify.json']) {
    assert.equal(command('git', ['check-ignore', '--quiet', changes + output]).status, 0);
  }
});

test('Overdrive resumes implementation after both signed spec reviews pass', t => {
  const {cwd, forge} = startSpecReview(t);
  const signReview = reviewSigner(t,cwd);
  const inputs = JSON.parse(forge('eval','--change','CHG-001','--phase','spec','--print-inputs').stdout);
  for (const suffix of ['a','b']) {
    const row = spawnSync(process.execPath,['review.mjs',suffix],{cwd,encoding:'utf8',env:{
      FORGE_EVALUATOR_ROLE:'spec-reviewer-'+suffix,FORGE_AUTHOR_MODEL_FAMILY:'anthropic',FORGE_REVIEW_INPUTS_SHA256:inputs.inputs_sha256,
    }});
    signReview(JSON.parse(row.stdout));
  }
  const evaluate = forge('eval', '--change', 'CHG-001', '--phase', 'spec', '--author-model', 'claude-fixture',
    '--evaluator-command', 'node review.mjs a', '--evaluator-command', 'node review.mjs b');
  assert.equal(evaluate.status, 0, evaluate.stdout + evaluate.stderr);
  const resumed = forge('overdrive', '--resume', 'CHG-001');
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).state, 'IMPLEMENTING');
});
