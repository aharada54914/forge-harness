import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { portablePassCount, reverifyMergedTree, verifyDeliveryTree } from '../../src/overdrive/engine.ts';
import { revisePlan } from '../../src/ledger/adaptive-plan.ts';
import { readQualityReceipt, saveQualityReceipt } from '../../src/ledger/quality-evidence.ts';
import { sha256Hex } from '../../src/pure/jcs.ts';
import { put, runFixture, tempRepo } from './fixtures.ts';

const python = 'python3 -m unittest discover -s tests';
const active = process.platform === 'darwin' || existsSync('/usr/bin/bwrap');
const suite = `import unittest, pathlib
class Smoke(unittest.TestCase):
    def test_merge(self):
        self.assertEqual(pathlib.Path("base.txt").read_text() + pathlib.Path("feature.txt").read_text(), "ok")
        with self.assertRaises(OSError):
            pathlib.Path("write-denied").write_text("must not be writable")
`;

function fixture(t: TestContext, commands: string[], code = suite, npm = false) {
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git',['-C',root,'-c','user.name=Fixture','-c','user.email=test@localhost',...args],{encoding:'utf8'}).trim();
  const predicate = {summary:'Run merge checks',check_commands:commands};
  const raw = JSON.stringify({exit_predicate:predicate,playbook:'auto'})+'\n';
  const run = runFixture({exit_predicate:predicate,spec_baseline_sha256:sha256Hex(raw)});
  git('init','-qb','main');
  put(root,'.forge-pb/gates.json',{schema:'forge-pb/gates/v1',required:['app'],gates:[
    {id:'merge.jobs',command:'node --test unit.test.mjs',covers:['app']}
  ]});
  put(root,'.gitignore','changes/*/evidence/\n');
  put(root,'changes/CHG-001/exit-predicate.json',raw);
  if (npm) put(root,'package.json',{scripts:{typecheck:'node --check unit.test.mjs',test:'node --test'}});
  put(root,'tests/test_smoke.py',code);
  put(root,'unit.test.mjs',"import test from 'node:test';test('merged',()=>{});");
  git('add','.'); git('commit','-qm','base');
  run.git_base_sha=git('rev-parse','HEAD');
  git('switch','-qc','feature');
  put(root,'feature.txt','k');
  git('add','.'); git('commit','-qm','feature');
  const verified = git('rev-parse','HEAD');
  git('switch','-q','main');
  put(root,'base.txt','o');
  git('add','.'); git('commit','-qm','other');
  git('merge','--no-ff','-qm','merged','feature');
  const merged = git('rev-parse','HEAD');
  const verify = () => reverifyMergedTree(root,run,merged);
  const deliver = () => verifyDeliveryTree(root,merged,'refs/heads/main',verified,run);
  return {root,run,verify,deliver,merged,tree:git('rev-parse',merged+'^{tree}')};
}

function deniedBroker(e: unknown) {
  return e instanceof Error && 'code' in e && e.code === 'EPERM' && e.message.includes('listen EPERM');
}

test('portable merge runs every declared check in an isolated merge tree', {skip:!active}, async t => {
  const {verify,deliver,root,run} = fixture(t,[python,'node --test']);
  try { await verify(); }
  catch (e) {
    if (!deniedBroker(e)) throw e;
    assert.throws(deliver,{code:'GATE_EVIDENCE_INVALID'});
    return t.skip('This container denies the sandbox broker socket.');
  }
  assert.match(deliver()!,/^[a-f0-9]{64}$/);
  const body = readQualityReceipt(root,run,'merge-reverify');
  const rows = body.checks as {command:string,passed:number}[];
  assert.deepEqual(rows.map(r=>r.command),[python,'node --test']);
  assert.ok(rows.every(r=>r.passed>0));
});

test('portable merge binds the exact pinned command list and the current adaptive revision',t=>{
  const {root,run,deliver,merged,tree}=fixture(t,[python]);
  const fields={status:'PASS',exitCode:0,merged_sha:merged,merged_tree_sha:tree};
  const rows=[python,'node --test unit.test.mjs'].map(command=>({name:'portable-smoke',command,passed:1,exit_code:0,output_sha256:'2'.repeat(64)}));
  saveQualityReceipt(root,run,'merge-reverify',{...fields,checks:rows.slice(0,1)});
  assert.match(deliver()!,/^[a-f0-9]{64}$/);
  run.state='SCOPING';
  Object.assign(run,revisePlan(root,run,{schema:'forge-pb/selection/v1',change:run.change_id,goal:run.exit_predicate!.summary,
    planSha256:'a'.repeat(64),revision:1,parent:null,checks:['merge.jobs'],reason:'Validate queue processing'}));
  assert.throws(deliver,{code:'GATE_EVIDENCE_INVALID'});
  saveQualityReceipt(root,run,'merge-reverify',{...fields,checks:rows});
  assert.match(deliver()!,/^[a-f0-9]{64}$/);
  for (const checks of [rows.slice(0,1),rows.toReversed(),[{...rows[0],passed:0},rows[1]],
    [{...rows[0],command:'python3 -m pytest'},rows[1]],[null,rows[1]]]) {
    saveQualityReceipt(root,run,'merge-reverify',{...fields,checks});
    assert.throws(deliver,{code:'GATE_EVIDENCE_INVALID'});
  }
});

test('portable merge refuses unpinned, changed and non-allowlisted commands before execution', async t => {
  const {run,verify} = fixture(t,[python]);
  const digest = run.spec_baseline_sha256;
  run.spec_baseline_sha256 = undefined;
  await assert.rejects(verify,{code:'MERGE_CHECKS_UNAVAILABLE'});
  run.spec_baseline_sha256 = digest;
  run.exit_predicate!.check_commands = ['node --test'];
  await assert.rejects(verify,{code:'MERGE_CHECKS_UNAVAILABLE'});
  for (const commands of [[python,python],['python3 -c "pass"'],['python3 -m unittest discover -s ../tests'],['node --test; true'],[]]) {
    await assert.rejects(fixture(t,commands).verify(),{code:'MERGE_CHECKS_UNAVAILABLE'});
  }
});

test('portable merge rejects empty, skipped-only and failing unittest discovery', {skip:!active}, async t => {
  for (const code of ['',suite.replace('def test_merge', '@unittest.skip("off")\n    def test_merge'),suite.replace('"ok"', '"no"')]) {
    const {verify,deliver} = fixture(t,[python],code);
    try {await verify(); assert.fail('unexpected merge PASS');}
    catch (e) {
      if (deniedBroker(e)) {
        assert.throws(deliver,{code:'GATE_EVIDENCE_INVALID'});
        return t.skip('This container denies the sandbox broker socket.');
      }
      assert.ok(e instanceof Error && 'code' in e && e.code==='MERGE_REVERIFY_FAILED');
    }
    assert.throws(deliver,{code:'GATE_EVIDENCE_INVALID'});
  }
});

test('portable merge requires a nonempty positive suite result and rejects truncated output',()=>{
  const count=(command:string,stdout:string,stderr='',truncated=false)=>portablePassCount(command,{stdout,stderr,truncated});
  assert.equal(count(python,'','Ran 3 tests in 0.001s\n\nOK (skipped=1)\n'),2);
  assert.equal(count(python,'','Ran 0 tests in 0.001s\n\nOK\n'),0);
  assert.equal(count(python,'','Ran 1 test in 0.001s\n\nOK (skipped=1)\n'),0);
  assert.equal(count('python -m pytest -q','4 passed in 1s'),4);
  assert.equal(count('node --test','# pass 4\n'),4);
  assert.equal(count('node --test','# pass 4\n','',true),0);
  assert.ok(!(count('python3 -m pytest','no tests ran in 1s')>0));
  assert.ok(!(count(python,'','Ran 3 tests in 0.001s\n\nFAILED')>0));
});

test('npm merge accepts the original two checks until an adaptive plan adds coverage',t=>{
  const {root,run,deliver,merged,tree}=fixture(t,['npm test'],suite,true);
  const fields={status:'PASS',exitCode:0,merged_sha:merged,merged_tree_sha:tree};
  const rows=[
    {name:'typecheck',command:'npm run typecheck'},
    {name:'unit-smoke',command:'npm test'},
  ].map(check=>({...check,exit_code:0,output_sha256:'2'.repeat(64)}));
  saveQualityReceipt(root,run,'merge-reverify',{...fields,checks:rows});
  assert.match(deliver()!,/^[a-f0-9]{64}$/);
  run.state='SCOPING';
  Object.assign(run,revisePlan(root,run,{schema:'forge-pb/selection/v1',change:run.change_id,goal:run.exit_predicate!.summary,
    planSha256:'a'.repeat(64),revision:1,parent:null,checks:['merge.jobs'],reason:'Validate queue processing'}));
  saveQualityReceipt(root,run,'merge-reverify',{...fields,checks:rows});
  assert.throws(deliver,{code:'GATE_EVIDENCE_INVALID'});
  saveQualityReceipt(root,run,'merge-reverify',{...fields,checks:[...rows,
    {name:'portable-smoke',command:'node --test unit.test.mjs',passed:1,exit_code:0,output_sha256:'3'.repeat(64)}]});
  assert.match(deliver()!,/^[a-f0-9]{64}$/);
});
