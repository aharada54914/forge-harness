// Reproducible end-to-end check, only writes a fresh temporary Git repository.
import {digest} from '../src/index.mjs'
import {strict as assert} from 'node:assert'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,mkdirSync,readFileSync,rmSync} from 'node:fs'
import {join,resolve,dirname} from 'node:path'
import {tmpdir} from 'node:os'
const forge=resolve(process.argv[2]??'../forge-harness','bin/forge.mjs')
const pb=resolve(import.meta.dirname,'../bin/forge-pb.mjs')
const cwd=mkdtempSync(join(tmpdir(),'forge-pb-bridge-'))
function call(exe,...args){return execFileSync(exe,args,{cwd,encoding:'utf8',stdio:'pipe'}).trim()}
function cli(tool,...args){
  try{return JSON.parse(call(process.execPath,tool,...args,...(tool===forge?['--json']:[])))}
  catch(e){throw Error(String(e.stdout)+' '+String(e.stderr))}
}
function put(path,value){
  const f=join(cwd,path)
  mkdirSync(dirname(f),{recursive:true})
  writeFileSync(f,typeof value==='string'?value:JSON.stringify(value,null,2)+'\n')
  return path
}
const git=(...args)=>call('git','-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args)
try{
  git('init','-qb','main')
  put('api/orders.mjs','export const save = () => 1')
  put('test/save.test.mjs',"import test from 'node:test';import {strictEqual} from 'node:assert';import {save} from '../api/orders.mjs';test('save',()=>strictEqual(save(),1))")
  const goal={schema:'forge-pb/goal/v1',app:'orders',outcome:'Save orders using the API',authority:['sandbox'],limits:['Test only'],obligations:[{id:'save',rule:'No duplicates',origin:'Requirement'}]}
  const gates={schema:'forge-pb/gates/v2',goal,required:['save'],gates:[
    {id:'check.api.contract',driver:'driver.api',phase:'local',env:'sandbox',command:'node --test test/save.test.mjs',covers:['save']},
    {id:'check.job.retry',driver:'driver.job',phase:'local',env:'sandbox',command:'node --test test/retry.test.mjs',covers:['save','retry']}]}
  put('.forge-pb/gates.json',gates)
  git('add','.');git('commit','-qm','Fixture')
  const base=git('rev-parse','HEAD')

  const id=cli(forge,'plan',goal.outcome,'--check','node --test').changeId
  const show=()=>cli(forge,'plan','show','--change',id)
  let previous
  function round(action){
    const d=cli(pb,'skill',action,'--app','orders','--write')
    assert.equal(d.status,'DRAFT')
    assert.equal(d.deliverable,false)
    for(const host of ['.cursor','.claude','.agents','.github']){
      const md=readFileSync(join(cwd,host,'skills','verify-orders','SKILL.md'),'utf8')
      for(const section of ['## Launch','## Doctor','## Drive','## Evidence','## Cleanup','## Helpers'])
        assert.match(md,new RegExp(section))
      assert.doesNotMatch(md,/4173/)
      const features=readFileSync(join(cwd,host,'skills','verify-orders','features','README.md'),'utf8')
      assert.match(features,/## Features/)
    }
    assert.equal(JSON.parse(readFileSync(join(cwd,'.forge-pb/skills/orders/current.json'),'utf8')).version,d.version)
    const plan=cli(pb,'plan','--input',put('input.json',{goal,base,project:d.project,skill:d.skill}))
    const bindings=plan.checks.map(c=>({check:c.id,covers:['save']}))
    const revision=cli(pb,'revise','--input',put('proposal.json',{goal,plan,previous,bindings,observations:['API integration'],reason:action}))
    const state=show()
    const selection=cli(pb,'bridge','--input',put('link.json',{state,goal,plan,revision,gates,project:d.project,skill:d.skill}))
    const altered=structuredClone(selection)
    altered.bundle.goal.authority.push('production')
    assert.throws(()=>cli(forge,'plan','revise','--change',id,'--file',put('bad.json',altered)),/PLAN_GOAL_CHANGED/)
    const stale=structuredClone(selection)
    stale.bundle.plan.base='a'.repeat(40)
    assert.throws(()=>cli(forge,'plan','revise','--change',id,'--file',put('bad.json',stale)),/PLAN_PAYLOAD_INVALID/)
    const forced=structuredClone(selection)
    forced.bundle.revision.parent='e'.repeat(64)
    forced.revisionSha256=digest(forced.bundle.revision)
    assert.throws(()=>cli(forge,'plan','revise','--change',id,'--file',put('bad.json',forced)),/PLAN_STALE/)
    const receipt=cli(forge,'plan','revise','--change',id,'--file',put('selection.json',selection))
    assert.equal(receipt.revision,state.revision+1)
    assert.equal(receipt.digest,show().digest)
    assert.throws(()=>cli(forge,'plan','revise','--change',id,'--file','selection.json'),/PLAN_STALE/)
    previous=revision
    return receipt
  }
  const first=round('draft')
  assert.equal(first.checks.length,2)
  put('jobs/queue.mjs','export const attempts = 1')
  put('test/retry.test.mjs',"import test from 'node:test';import {strictEqual} from 'node:assert';import {attempts} from '../jobs/queue.mjs';test('retry',()=>strictEqual(attempts,1))")
  const second=round('refresh')
  assert.equal(second.active.selection.parent,first.digest)
  assert.equal(second.checks.length,3)
  assert.match(call(process.execPath,'--test','test/save.test.mjs','test/retry.test.mjs'),/pass 2/)
  console.log('PASS: API discovery, host skill publication, job drift, 2 planning revisions, stale-writer rejection, 2 fixture tests. No Overdrive grant or deployment.')
}finally{rmSync(cwd,{recursive:true,force:true})}
