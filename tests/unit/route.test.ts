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
  const { id, request, paths, requested_workflow, workflow, stacks, skills, note } = JSON.parse(line);
  test(`route ${id} ${note}`, t => {
    const result = route(tempRepo(t), request, paths, requested_workflow);
    assert.equal(result.requested_workflow, requested_workflow);
    assert.equal(result.workflow, workflow);
    assert.deepEqual(result.stacks, stacks);
    assert.equal(result.status, workflow === 'stop' ? 'STOP' : 'OK');
    if (requested_workflow !== workflow) assert.ok(result.reasons.some(r => r.signal === 'stop' && r.chose === 'stop'));
    assert.deepEqual(result.skills, skills.map((name: string) => ({ name, path: `.agents/skills/${name}/SKILL.md` })));
    if (['readonly','stop','none'].includes(workflow)) {
      assert.equal(result.change_kind, null);
      assert.equal(result.next_command, null);
    }
  });
}

test('route validates requests and paths before reading projects', t => {
  const root = tempRepo(t);
  for (const request of ['', '  ', 'a\0b', '字'.repeat(5462)])
    assert.throws(() => route(root, request, [], 'bugfix'), { code: 'INVALID_INPUT' });
  for (const paths of [['../a'], ['..\\a'], ['C:\\outside.ts'], ['/outside'], ['a\0b'], [''], Array(257).fill('x')])
    assert.throws(() => route(root, 'fix', paths, 'bugfix'), { code: 'INVALID_INPUT' });
  assert.equal(route(root, 'fix '.padEnd(16384), Array(256).fill('a.Ts'), 'bugfix').workflow, 'bugfix');
});
test('nearest manifest and explicit extensions are scoped per path', t => {
  const root = tempRepo(t);
  put(root, 'package.json', {});
  put(root, 'svc/go.mod', '');
  put(root, 'svc/py/pyproject.toml', '');
  assert.deepEqual(route(root, 'fix', ['svc\\py\\src\\data.json'], 'bugfix').stacks, ['python']);
  assert.deepEqual(route(root, 'fix', ['svc/src/config.yaml'], 'bugfix').stacks, ['go']);
  assert.deepEqual(route(root, 'fix', ['svc\\a.TsX', 'x.PsM1'], 'bugfix').stacks, ['typescript','web','scripts']);
  assert.deepEqual(route(root, 'fix', ['query.SQL'], 'bugfix').skills.map(s => s.name), ['forge-workflow','forge-gate','forge-sql']);
  assert.ok(!route(root, 'fix', ['spec/x.cfg'], 'bugfix').skills.some(s => s.name === 'forge-domain'));
  put(root, 'spec/y.TLA', '');
  assert.ok(route(root, 'fix', ['spec/x.CfG'], 'bugfix').skills.some(s => s.name === 'forge-domain'));
});
test('every file kind a skill names reaches that skill', t => {
  const root = tempRepo(t);
  const names = (path: string, workflow = 'bugfix') => route(root, 'fix', [path], workflow).skills.map(s => s.name);
  for (const path of ['bicepconfig.json','infra/azure/api/cloud-intent.yaml']) assert.ok(names(path).includes('forge-cloud-azure'), path);
  for (const path of ['a.bats','a.psd1','action.yml','.github/actions/x/action.yaml']) assert.ok(names(path).includes('forge-verify-scripts'), path);
  for (const path of ['docs/a.md','docs/db/a.md','docs/db/erd.png','.github/ISSUE_TEMPLATE/bug.yml','.github/PULL_REQUEST_TEMPLATE']) {
    assert.deepEqual(names(path,'docs'), ['forge-workflow'], path);
  }
  assert.deepEqual(names('.github/ISSUE_TEMPLATE/validate.sh','docs'), ['forge-workflow','forge-gate','forge-verify-scripts']);
  assert.deepEqual(names('.github/pull_request_template_gen.ts','docs'), ['forge-workflow','forge-gate','forge-verify-typescript']);
  assert.deepEqual(names('docs/build.sh','docs'), ['forge-workflow','forge-gate','forge-verify-scripts']);
  assert.deepEqual(names('docs/schema.sql','docs'), ['forge-workflow','forge-gate','forge-sql']);
  assert.deepEqual(names('docs/a.ts','docs'), ['forge-workflow','forge-gate','forge-verify-typescript']);
  assert.deepEqual(names('src/lib.ts','docs'), ['forge-workflow','forge-gate','forge-verify-typescript']);
});
test('reject links on the path and ignore linked manifests', t => {
  const root = tempRepo(t);
  const target = tempRepo(t);
  put(target, 'go.mod', '');
  symlinkSync(target, join(root,'alias'), 'junction');
  assert.throws(() => route(root, 'fix', ['alias/x.go'], 'bugfix'), {code:'INVALID_INPUT'});
  // A standard Windows user can create junctions but not links to files.
  if (process.platform === 'win32') symlinkSync(target, join(root,'go.mod'), 'junction');
  else symlinkSync(join(target,'go.mod'), join(root,'go.mod'));
  assert.deepEqual(route(root, 'fix', [], 'bugfix').stacks, []);
});
test('only code changes use project fallback and cap verification at three', t => {
  const root = tempRepo(t);
  for (const name of ['package.json','go.mod','Cargo.toml','index.html','pyproject.toml']) put(root, name, '');
  const result = route(root, 'fix errors', [], 'bugfix');
  assert.equal(result.stacks.length, 5);
  assert.equal(result.skills.length, 5);
  assert.equal(result.alternatives.length, 2);
  assert.deepEqual(route(root, 'prepare PR', [], 'land').stacks, []);
  assert.equal(route(root, 'fix', ['x.tsx','x.py','x.go','x.rs'], 'bugfix').skills.length, 7);
});
test('CLI requires a valid workflow and runs without writes or child processes', t => {
  const root = tempRepo(t);
  ledgerThrough(root,'CHG-001',['SCOPING']);
  const snapshot = () => readdirSync(root, {recursive:true, encoding:'utf8'}).sort().map(p => [p,statSync(join(root,p)).mtimeMs]);
  const before = snapshot();
  const run = (...args: string[]) => spawnSync(process.execPath, ['--permission','--allow-fs-read=*',join(harness,'bin/forge.mjs'),'route',...args,'--json'], {cwd:root, encoding:'utf8'});
  for (const args of [[], ['--workflow'], ['--workflow',''], ['--workflow','--path','x.ts'], ['--workflow','auto']]) {
    const result = run('continue', ...args);
    assert.equal(result.status, 2, result.stderr);
    const error = JSON.parse(result.stdout);
    assert.equal(error.code, 'INVALID_INPUT');
    for (const name of 'bugfix feature refactor deprecation hotfix perf docs land resume recover readonly stop none'.split(' '))
      assert.ok(error.message.includes(name));
  }
  const result = run('continue','--workflow','resume');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).next_command, 'forge overdrive --resume CHG-001');
  assert.deepEqual(JSON.parse(run('continue','--workflow','feature','--path','a.ts','--path','b.py').stdout).stacks,['typescript','python']);
  assert.deepEqual(snapshot(), before);
});
test('scope questions never load skills', t => {
  const root = tempRepo(t);
  for (const ids of [[],['CHG-001','CHG-002']]) {
    for (const id of ids) ledgerThrough(root,id,['SCOPING']);
    for (const workflow of ['resume','recover']) {
      for (const request of ['continue','Deploy to production','CHG-003','CHG-001 and CHG-002']) {
        const result = route(root,request,['a.ts'],workflow);
        assert.equal(result.status,'NEEDS_SCOPE');
        assert.ok(result.question && result.exitCode === 2);
        assert.deepEqual(result.alternatives,ids);
        assert.deepEqual(result.skills,[]);
        assert.equal(result.next_command,null);
      }
      if (ids.length) assert.match(route(root,'chg-002 を続けて',[],workflow).next_command!, /CHG-002/);
    }
  }
});
test('a waiting premise attack overrides the agent and veto', () => {
  const open = runFixture({consecutive_same_gate_failures:2, last_failed_gate_id:'tests'});
  const input = {request:'Deploy to production', paths:[], stacks:[], changes:[open]};
  const recovery = selectRoute({...input,workflow:'feature'});
  assert.equal(recovery.workflow,'recover');
  assert.equal(recovery.requested_workflow,'feature');
  assert.ok(recovery.reasons.some(r => r.signal === 'ledger' && r.match.includes('CHG-001') && r.chose === 'recover'));
  assert.match(recovery.next_command!, /diagnose .*--attack-premise --change CHG-001 --gate tests/);
  const changes = [open, {...open,change_id:'CHG-002'}];
  const ambiguous = selectRoute({...input,workflow:'resume',changes});
  assert.equal(ambiguous.status,'NEEDS_SCOPE');
  assert.deepEqual(ambiguous.alternatives,['CHG-001','CHG-002']);
  assert.match(selectRoute({...input,workflow:'resume',changes,request:'CHG-002'}).next_command!, /--change CHG-002/);
  for (const workflow of ['readonly','stop','none'] as const) {
    const result = selectRoute({...input,workflow});
    assert.equal(result.workflow,workflow);
    assert.deepEqual(result.skills,[]);
  }
});
test('the agent owns intent and next commands have only quoted placeholders', t => {
  const root = tempRepo(t);
  const request = 'continue CHG-123 or fix "$(bad)"?';
  for (const [workflow,kind] of Object.entries({perf:'refactor',docs:'spec-amendment',feature:'feature',bugfix:'bugfix',refactor:'refactor',deprecation:'deprecation'})) {
    const result = route(root,request,['src/lib.ts'],workflow);
    assert.equal(result.workflow,workflow);
    assert.equal(result.change_kind,kind);
    assert.equal(result.next_command,'forge change "GOAL" --kind '+kind+' --check "CHECK"');
    if (workflow === 'docs') assert.ok(result.reasons.some(r => r.signal === 'path' && r.match === 'src/lib.ts'));
  }
  assert.match(route(root,request,[],'hotfix').next_command!, /^forge hotfix start "INCIDENT".*--check "CHECK"/);
  assert.equal(route(root,request,[],'land').next_command,'forge ship --dry-run');
  put(root,'forge.config.json',{schema:'forge-config/v1',stacks:['rust-clippy']});
  put(root,'package.json',{});
  assert.deepEqual(route(root,request,[],'perf').stacks,['rust']);
  assert.deepEqual(route(root,request,['sub/lib.py'],'feature').stacks,['python']);
});
