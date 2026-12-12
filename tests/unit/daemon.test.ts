import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { initChangeLedger } from '../../src/ledger/epoch-store.ts';
import { date, put, runFixture, schema, sha } from './fixtures.ts';

const harness = resolve(import.meta.dirname, '../..');
const cli = join(harness, 'bin/forge.mjs');
function project(t: import('node:test').TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'forge-integration-')));
  t.after(() => rmSync(root, {force: true, recursive: true}));
  return root;
}
function call(root: string, executable: string, args: string[], expected = 0, input?: string) {
  const p = spawnSync(executable, args, {cwd: root, encoding: 'utf8', timeout: 15000, input});
  assert.equal(p.error, undefined);
  assert.equal(p.status, expected, p.stdout + p.stderr);
  return JSON.parse(p.stdout);
}

function assertIncomplete(receipt: {status:string; code:string; gate_calibration_verified:boolean;
    checks: {name:string; exitCode:number; detail:unknown}[]}) {
  assert.equal(receipt.status, 'FAIL');
  assert.equal(receipt.code, 'UNCALIBRATED_GATE');
  assert.equal(receipt.gate_calibration_verified, false);
  assert.equal(receipt.checks.find(c => c.name === 'gate-calibration')?.detail, 'UNCALIBRATED_GATE');
  assert.match(String(receipt.checks.find(c => c.name === 'verification')?.detail), /VERIFY_INCOMPLETE.*Git worktree/);
}

test('manifest check leaves a foreign read-only directory empty', t => {
  const root = project(t);
  chmodSync(root, 0o555);
  try {
    assert.equal(call(root, process.execPath, [cli, 'manifest', 'sync', '--check', '--json'], 1).ok, false);
    assert.deepEqual(readdirSync(root), []);
  } finally { chmodSync(root, 0o755); }
});

test('native batch preserves ordered verdicts on the warm socket and cold CLI fallback', {skip: process.platform === 'win32'}, t => {
  const root = project(t);
  const forge = (...args: string[]) => call(root, process.execPath, [cli, ...args, '--json']);
  const fast = forge('init').native.binPath;
  const operations = [
    {op: 'sync-check'}, {op: 'doctor'},
    {op: 'hook', host: 'antigravity', payload: {toolCall: {name: 'read_file', args: {Path: 'README.md'}}}},
    {op: 'hook', host: 'antigravity', payload: {}}, {op: 'verify'},
  ];
  const input = JSON.stringify(operations, null, 2);
  const cold = call(root, fast, ['batch', root], 2, input);
  assert.equal(cold.length, operations.length);
  assert.deepEqual(cold.map((r: {exitCode: number}) => r.exitCode), [0, 0, 0, 0, 2]);
  assert.equal(JSON.parse(cold[0].stdout).ok, true);
  assert.equal(JSON.parse(cold[1].stdout).project, root);
  assert.equal(JSON.parse(cold[2].stdout).decision, 'allow');
  assert.equal(JSON.parse(cold[3].stdout).decision, 'deny');
  assert.match(cold[3].stdout, /HOOK_FAIL_CLOSED/);
  assertIncomplete(JSON.parse(cold[4].stdout));
  forge('daemon', 'start');
  try {
    const before = forge('daemon', 'status');
    assert.deepEqual(call(root, fast, ['batch', root], 2, input), cold);
    assert.deepEqual(call(root, process.execPath, [cli, 'batch', root], 2, input), cold);
    const after = forge('daemon', 'status');
    assert.equal(after.pid, before.pid);
    assert.equal(after.requests - before.requests, 3);
    const invalid = spawnSync(fast, ['batch', root], {input: JSON.stringify([{op: 'shutdown'}]), encoding: 'utf8'});
    assert.equal(invalid.status, 2);
    assert.equal(forge('daemon', 'status').pid, before.pid);
    writeFileSync(join(root, '.codex/hooks.json'), '{}');
    const changed = call(root, fast, ['batch', root], 1, JSON.stringify([{op:'sync-check'}, {op:'verify'}]));
    assert.equal(JSON.parse(changed[0].stdout).ok, false);
    const receipt = JSON.parse(changed[1].stdout);
    assertIncomplete(receipt);
    assert.ok(receipt.checks.find((c: {name:string}) => c.name === 'manifest').detail.driftedFiles.includes('.codex/hooks.json'));
  } finally { forge('daemon', 'stop'); }
});

test('verify checks the committed exit predicate independently of the declared spec references', t => {
  const root = project(t);
  call(root, process.execPath, [cli, 'manifest', 'sync', '--json']);
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const dir = 'changes/CHG-001/';
  const spec = 'Accept an order.\n';
  put(root, 'orders.md', spec);
  const run = runFixture({state: 'SCOPING',
    history: [{from: 'INIT', to: 'SCOPING', actor: 'kernel', timestamp: date, git_sha: sha}]});
  const original = JSON.stringify({exit_predicate: run.exit_predicate, playbook: 'auto'});
  initChangeLedger(root, {...run, spec_baseline_sha256: digest(original)});
  const predicate = put(root, dir + 'exit-predicate.json', original);
  put(root, dir + 'change.yaml', {...schema('change-request').examples[0],
    change_id: run.change_id, risk_tier: run.risk_tier, decision_trail_path: dir + 'decisions.tsv',
    living_spec_refs: [{layer: 'system-spec', path: 'orders.md', baseline_sha256: digest(spec)}]});
  const args = [cli, 'verify', '--json'];
  const initial = call(root, process.execPath, args, 2);
  assertIncomplete(initial);
  assert.equal(initial.checks.find((c: {name:string}) => c.name === 'ledger:CHG-001').exitCode, 0);
  writeFileSync(predicate, original + '\n');
  const failure = call(root, process.execPath, args, 1).checks.find((c: {name: string}) => c.name === 'ledger:CHG-001');
  assert.match(failure.detail.replaceAll('\\','/'), /SPEC_DRIFT: changes\/CHG-001\/exit-predicate\.json/);
});

test('warm RPC observes in-place changes, file creation and deletion', {skip: process.platform === 'win32'}, t => {
  const root = project(t);
  const forge = (...args: string[]) => call(root, process.execPath, [cli, ...args, '--json']);
  const fast = forge('init').native.binPath;
  const file = join(root, 'src/example.ts');
  mkdirSync(join(root, 'src'));
  writeFileSync(file, 'export const value = 1;\n');
  forge('daemon', 'start');
  try {
    const rpc = (op: string, status = 0) => call(root, fast, ['rpc', op], status);
    const sync = () => assert.deepEqual(rpc('sync-check'), {ok: true, driftedFiles: [], writtenFiles: []});
    const scan = (expected = 2) => {
      const receipt = rpc('verify', expected);
      assertIncomplete(receipt);
      return receipt.checks.find((c: {name: string}) => c.name === 'comments').detail;
    };
    const verify = () => scan().files;
    sync(); sync();
    const count = verify();
    assert.equal(verify(), count);
    const generated = join(root, '.claude/agents/spec-reviewer-a.md');
    const old = readFileSync(generated, 'utf8');
    const size = statSync(generated).size;
    writeFileSync(generated, '!' + old.slice(1));
    assert.equal(statSync(generated).size, size);
    assert.ok(rpc('sync-check', 1).driftedFiles.includes('.claude/agents/spec-reviewer-a.md'));
    assert.equal(rpc('verify', 1).status, 'FAIL');
    writeFileSync(generated, old);
    sync();
    assert.equal(verify(), count);
    const second = join(root, 'src/second.ts');
    writeFileSync(second, 'export {};\n');
    assert.equal(verify(), count + 1);
    writeFileSync(second, '// @ts-ignore\nexport {};\n');
    assert.ok(scan(1).findings.some((f: {file:string; line:number}) => f.file === 'src/second.ts' && f.line === 1));
    rmSync(second);
    assert.equal(verify(), count);
  } finally { forge('daemon', 'stop'); }
});
