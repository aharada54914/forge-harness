import test, {type TestContext} from 'node:test';
import {execFileSync} from 'node:child_process';
import {resolve,join} from 'node:path';
import assert from 'node:assert/strict';
import {put,tempRepo} from './fixtures.ts';
import {readState,writeStateAtomic} from '../../src/ledger/epoch-store.ts';
import {activePlan,effectiveChecks,revisePlan} from '../../src/ledger/adaptive-plan.ts';
import {readQualityReceipt,saveQualityReceipt} from '../../src/ledger/quality-evidence.ts';
import {recordGateFailure} from '../../src/pure/transitions.ts';

function setup(t:TestContext){
  const root=tempRepo(t);
  const cli=resolve(import.meta.dirname,'../../bin/forge.mjs');
  const invoke=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args,'--json'],{cwd:root,encoding:'utf8',stdio:'pipe'}));
  const git=(...args:string[])=>execFileSync('git',['-c','user.name=Sample','-c','user.email=sample@localhost',...args],{cwd:root,stdio:'pipe'});
  git('init','-qb','main');
  const gates=[['save','save'],['replacement','save'],['async','retry']].map(([id,k])=>({id,command:'node --test test/'+id+'.mjs',covers:[k]}));
  put(root,'.forge-pb/gates.json',JSON.stringify({schema:'forge-pb/gates/v1',required:['save'],gates}));
  git('add','.');git('commit','-qm','base');
  const change=invoke('plan','store record','--check','node --test').changeId;
  const read=()=>readState(root,change);
  const first={schema:'forge-pb/selection/v1',change,goal:'store record',reason:'test storage',parent:null,revision:1,planSha256:'3'.repeat(64),checks:['save']};
  const apply=(req:unknown)=>writeStateAtomic(root,change,current=>revisePlan(root,current,req));
  const next=()=>({...first,parent:read().plan_revision_sha256,revision:2,checks:['replacement','async']});
  return {root,invoke,change,read,apply,first,next};
}
test('plan CLI keeps initial checks, replaces equivalent tests and reloads the ledger',t=>{
  const {root,invoke,change,read,first,next}=setup(t);
  put(root,'request.json',JSON.stringify(first));
  const opened=invoke('plan','revise','--change',change,'--file','request.json');
  assert.equal(opened.revision,1);
  put(root,'request.json',JSON.stringify(next()));
  invoke('plan','revise','--change',change,'--file','request.json');
  const info=invoke('plan','show','--change',change);
  assert.equal(info.revision,2);
  assert.equal(info.active.selection.parent,opened.digest);
  assert.deepEqual(effectiveChecks(root,read()),['node --test','node --test test/replacement.mjs','node --test test/async.mjs']);
  assert.deepEqual(read().exit_predicate?.check_commands,['node --test']);
});
test('adoption fences concurrent proposals and invalidates prior verification',t=>{
  const {root,apply,first,next,read}=setup(t);
  const one=apply(first), two=next();
  saveQualityReceipt(root,one,'verify',{status:'PASS'});
  apply(two);
  assert.throws(()=>apply(two),{code:'PLAN_STALE'});
  assert.throws(()=>readQualityReceipt(root,read(),'verify'),{code:'GATE_EVIDENCE_INVALID'});
});
test('reject unsupported commands, dropped coverage, changed goal, unregistered and empty checks',t=>{
  const {root,apply,first,next,read}=setup(t);
  put(root,'.forge-pb/gates.json','{}');
  for(const edit of [{goal:'other'},{checks:[]},{checks:['async']},{checks:['unknown']},{command:'npm test'}])
    assert.throws(()=>apply({...first,...edit}),/PLAN_/);
  apply(first);apply(next());
  assert.throws(()=>apply({...first,revision:3,parent:read().plan_revision_sha256}),{code:'PLAN_COVERAGE_LOST'});
});
test('cannot retire a failing check',t=>{
  const {root,apply,first,next,read,change}=setup(t);
  apply(first);
  writeStateAtomic(root,change,run=>recordGateFailure(run,'save','kernel',run.git_base_sha!,'observed'));
  assert.throws(()=>apply(next()),{code:'PLAN_UNRESOLVED_FAILURE'});
  assert.equal(activePlan(root,read())?.selection.revision,1);
});
test('corrupted parent is never replayed',t=>{
  const {root,apply,first,next,read,change}=setup(t);
  const initial=apply(first);
  apply(next());
  put(root,join('changes',change,'evidence','plans',initial.plan_revision_sha256+'.json'),'{}');
  assert.throws(()=>activePlan(root,read()),/PLAN_DIGEST_INVALID/);
});
test('project skill init requires verified local data, leaves default smoke flow available',t=>{
  const {root,invoke}=setup(t);
  assert.throws(()=>invoke('verify-skill','init','orders','--project'));
  const smoke=invoke('verify-skill','init','orders');
  assert.equal(smoke.files.length,6);
  assert.ok(smoke.files.some((k:string)=>k.endsWith('smoke.md')));
  assert.throws(()=>invoke('verify-skill','init','../escape'));
});
test('a plan change after completion cannot reopen delivery',t=>{
  const {root,first,read}=setup(t);
  for(const state of ['READY_TO_SHIP','DELIVERED','BLOCKED','UNKNOWN'] as const)
    assert.throws(()=>revisePlan(root,{...read(),state},first),{code:'PLAN_PHASE_CLOSED'});
});
