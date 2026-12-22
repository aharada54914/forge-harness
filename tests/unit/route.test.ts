import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { route } from '../../src/commands/route.ts';
import { selectRoute } from '../../src/pure/route.ts';
import { harness, ledgerThrough, put, runFixture, tempRepo } from './fixtures.ts';

const cases = readFileSync(join(harness, 'tests/fixtures/route-cases.jsonl'), 'utf8').trim().split('\n');
for (const line of cases) {
  const { id, request, paths, workflow, skills, note } = JSON.parse(line);
  test(`route ${id} ${note}`, t => {
    const result = route(tempRepo(t), request, paths);
    assert.equal(result.workflow, workflow);
    assert.deepEqual(result.skills, skills.map((name: string) => ({ name, path: `.agents/skills/${name}/SKILL.md` })));
    if (result.status !== 'NEEDS_SCOPE') assert.ok(result.reasons.length);
    if (['readonly','stop','none'].includes(workflow)) {
      assert.equal(result.change_kind, null);
      assert.equal(result.next_command, null);
    }
  });
}

test('pricing and behavior do not imply PR or CI', t => {
  assert.equal(route(tempRepo(t), 'pricing behavior', []).status, 'NEEDS_SCOPE');
});
test('a shared merge overrides document paths', t => {
  assert.equal(route(tempRepo(t), 'Merge into main', ['docs/start.md']).workflow, 'stop');
});
test('scope questions never load skills', t => {
  for (const request of ['do something', 'fix or refactor', '修正か機能追加']) {
    const result = route(tempRepo(t), request, ['a.ts']);
    assert.equal(result.status, 'NEEDS_SCOPE');
    assert.equal(result.exitCode, 2);
    assert.ok(result.question && result.alternatives.length <= 3);
    assert.deepEqual(result.skills, []);
  }
});
test('route validates requests and paths before reading projects', t => {
  const root = tempRepo(t);
  for (const request of ['', '  ', 'a\0b', '字'.repeat(5462)])
    assert.throws(() => route(root, request, []), { code: 'INVALID_INPUT' });
  for (const paths of [['../a'], ['..\\a'], ['C:\\outside.ts'], ['/outside'], ['a\0b'], [''], Array(257).fill('x')])
    assert.throws(() => route(root, 'fix', paths), { code: 'INVALID_INPUT' });
  assert.equal(route(root, 'fix '.padEnd(16384), Array(256).fill('a.Ts')).workflow, 'bugfix');
});
test('nearest manifest and explicit extensions are scoped per path', t => {
  const root = tempRepo(t);
  put(root, 'package.json', {});
  put(root, 'svc/go.mod', '');
  put(root, 'svc/py/pyproject.toml', '');
  assert.deepEqual(route(root, 'fix', ['svc\\py\\src\\data.json']).stacks, ['python']);
  assert.deepEqual(route(root, 'fix', ['svc/src/config.yaml']).stacks, ['go']);
  assert.deepEqual(route(root, 'fix', ['svc\\a.TsX', 'x.PsM1']).stacks, ['typescript','web','scripts']);
  assert.deepEqual(route(root, 'fix', ['query.SQL']).skills.map(s => s.name), ['forge-workflow','forge-gate','forge-sql']);
  assert.ok(!route(root, 'fix', ['spec/x.cfg']).skills.some(s => s.name === 'forge-domain'));
  put(root, 'spec/y.TLA', '');
  assert.ok(route(root, 'fix', ['spec/x.CfG']).skills.some(s => s.name === 'forge-domain'));
});
test('reject links on the path and ignore linked manifests', t => {
  const root = tempRepo(t);
  const target = tempRepo(t);
  put(target, 'go.mod', '');
  symlinkSync(target, join(root,'alias'), 'junction');
  assert.throws(() => route(root, 'fix', ['alias/x.go']), {code:'INVALID_INPUT'});
  symlinkSync(join(target,'go.mod'), join(root,'go.mod'));
  assert.deepEqual(route(root, 'fix', []).stacks, []);
});
test('only code changes use project fallback and cap verification at three', t => {
  const root = tempRepo(t);
  for (const name of ['package.json','go.mod','Cargo.toml','index.html','pyproject.toml']) put(root, name, '');
  const result = route(root, 'fix errors', []);
  assert.equal(result.stacks.length, 5);
  assert.equal(result.skills.length, 5);
  assert.equal(result.alternatives.length, 2);
  assert.deepEqual(route(root, 'prepare PR', []).stacks, []);
  assert.equal(route(root, 'fix', ['x.tsx','x.py','x.go','x.rs']).skills.length, 7);
});
test('ledger precedence, selection and read-only CLI', t => {
  const root = tempRepo(t);
  ledgerThrough(root,'CHG-001',['SCOPING']);
  function snapshot() {
    return readdirSync(root, { recursive:true, encoding:'utf8' }).sort().map(p => [p,statSync(join(root,p)).mtimeMs]);
  }
  const before = snapshot();
  const run = (...args: string[]) => spawnSync(process.execPath, ['--permission','--allow-fs-read=*',join(harness,'bin/forge.mjs'),'route',...args,'--json'], {cwd:root, encoding:'utf8'});
  const result = run('continue');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).next_command, 'forge overdrive --resume CHG-001');
  assert.equal(route(root,'CHG-001 を続けて',[]).workflow, 'resume');
  assert.equal(run('unclear', '--path', 'one.ts', '--path', 'two.py').status, 2);
  assert.equal(JSON.parse(run('').stdout).code, 'INVALID_INPUT');
  assert.deepEqual(snapshot(), before);
  const open = runFixture({consecutive_same_gate_failures:2, last_failed_gate_id:'tests'});
  const recovery = selectRoute({request:'Deploy to production', paths:[], stacks:[], changes:[open]});
  assert.equal(recovery.workflow, 'recover');
  assert.match(recovery.next_command!, /diagnose .*--attack-premise/);
  ledgerThrough(root,'CHG-002',['SCOPING']);
  assert.equal(route(root,'continue',[]).status, 'NEEDS_SCOPE');
  assert.equal(route(root,'resume CHG-002',[]).next_command, 'forge overdrive --resume CHG-002');
});

test('distinguishes implementation, independent actions and questions', t => {
  const root = tempRepo(t);
  for (const [request, workflow] of [
    ['Write code to deploy to production','feature'],
    ['本番にデプロイするスクリプトを書いて','feature'],
    ['Add a weather widget','feature'],
    ['Fix the CI script','bugfix'],
    ['Fix the deploy script and deploy to production','stop'],
    ['本番DBにレコードを書き込んで','stop'],
    ['Apply the migrations to production','stop'],
    ['Explain how to update production DB records','readonly'],
    ['Open a pull request for review','land'],
    ['Create a pull request template','docs'],
  ]) assert.equal(route(root, request, []).workflow, workflow, request);
  assert.equal(route(root, 'add export and fix login', []).status, 'NEEDS_SCOPE');
});

test('no-path routing respects configured stacks and ignores unrelated manifests', t => {
  const root = tempRepo(t);
  put(root,'forge.config.json',{schema:'forge-config/v1',stacks:['rust-clippy']});
  put(root,'package.json',{});
  const result = route(root,'Optimize lookup',[]);
  assert.equal(result.change_kind,'refactor');
  assert.deepEqual(result.stacks,['rust']);
  assert.ok(result.reasons.some(r => r.signal === 'stack' && r.match === 'rust'));
  assert.deepEqual(route(root,'add tests',['sub/lib.py']).stacks,['python']);
});
