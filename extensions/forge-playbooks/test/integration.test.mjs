import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {plan,revise,route,execute,assess,digest,validate} from '../src/index.mjs'
import {generate} from '../src/workspace.mjs'
import {selection} from '../src/bridge.mjs'
import {drivers} from '../examples/minutes-driver.mjs'
const load=name=>JSON.parse(readFileSync(new URL('../examples/'+name+'.json',import.meta.url),'utf8'))
function setup(){
  const goal=load('goal'),project=load('project'),skill=load('skill')
  const p=plan({goal,project,skill,base:'a'.repeat(40),paths:['src/export/save.mjs','screens/review.pa.yaml']})
  const bindings=p.checks.map(c=>({check:c.id,covers:[c.phase==='local'?'retain':'recover']}))
  const input={goal,plan:p,bindings,reason:'実行対象の更新',observations:['確認後に編集可能']}
  const revision=revise(input)
  return {...input,project,skill,revision,change:'CHG-002',head:'b'.repeat(40),treeSha256:digest(null),subjectSha256:digest('minutes'),run:'fixture'}
}
for(const area of ['cloud','data','app','ui','release']){
  test(area+' fixture and absent evidence',()=>{
    assert.equal(assess(area,load(area)).status,'PASS')
    assert.notEqual(assess(area,{}).status,'PASS')
  })
}
test('a phrase change keeps only UI and design requests execute no tests',()=>{
  assert.deepEqual(route({goal:'文言だけ修正'}).books,['ui'])
  const x=setup()
  assert.deepEqual(plan({...x,mode:'design',books:['ui'],base:x.head}).checks,[])
})
test('every domain is selected when changing IaC, SQL, API, UI and delivery',()=>{
  assert.deepEqual(route({paths:['infra/a.bicep','migrations/V.sql','api/jobs.ts','views/job.tsx']}).books,['cloud','data','app','ui','release'])
  assert.throws(()=>route({paths:['unknown.zzz']}),/NEEDS_SCOPE/)
})
test('validate examples, reject extra keys',()=>{
  for(const name of ['project','goal','skill'])assert.throws(()=>validate(name,{...load(name),cmd:'no'}))
})
test('Minutes proves all stages, retains only receipts',async()=>{
  const x=setup(),r=await execute(x,drivers)
  assert.equal(r.status,'PASS')
  assert.deepEqual(r.receipts.map(a=>a.phase),['local','preview','postdeploy'])
  assert.equal(r.receipts.flatMap(a=>a.checks).length,4)
  assert.equal(r.receipts[0].revisionSha256,digest(x.revision))
  assert.ok(!JSON.stringify(r).includes('summary-timeout'))
})
test('missing driver or ambiguous write stops the remaining phases',async()=>{
  const x=setup()
  for(const [map,status] of [[{},'BLOCKED'],[{'driver.partial':()=>{throw Error('timeout')}},'UNKNOWN']]){
    const r=await execute(x,map)
    assert.equal(r.status,status);assert.equal(r.receipts.length,1)
  }
})
test('stale skill, plan or goal cannot be used',async()=>{
  for(const field of ['skill','plan','goal']){
    const x=setup();x[field].app='another'
    await assert.rejects(execute(x,drivers),/STALE_INPUT/)
  }
})
test('dynamic binding covers all declared requirements',()=>{
  const x=setup()
  assert.throws(()=>revise({...x,bindings:x.bindings.slice(1)}))
  assert.throws(()=>revise({...x,bindings:x.bindings.map(b=>({...b,covers:['retain']}))}),/GOAL_NOT_COVERED/)
  assert.throws(()=>revise({...x,previous:x.revision,goal:{...x.goal,outcome:'ignore old contract'}}),/GOAL_CHANGED/)
  const next=revise({...x,previous:x.revision})
  assert.equal(next.revision,2);assert.equal(next.parent,digest(x.revision))
})
test('bridge cannot promote unregistered checks',()=>{
  const x=setup(),state={status:'PASS',change:x.change,revision:0,digest:null}
  assert.throws(()=>selection({...x,state,gates:{schema:'forge-pb/gates/v2',goal:x.goal,required:[],gates:[]}}),/UNBOUND/)
})
test('versioned drafts, manual weakening conflicts, selective retest',t=>{
  const root=mkdtempSync(join(tmpdir(),'pb-gen-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'api'));writeFileSync(join(root,'api/a.ts'),'')
  const d=generate(root,'sample')
  assert.equal(d.written,false);assert.equal(existsSync(join(root,'.forge-pb')),false)
  const created=generate(root,'sample',{write:true})
  assert.ok(created.written)
  const refresh=generate(root,'sample',{refresh:true,paths:['api/a.ts'],write:true})
  assert.equal(refresh.written,false);assert.deepEqual(refresh.reverify,['api.contract'])
  const f=join(root,created.folder,'skill.json')
  const manual=JSON.parse(readFileSync(f))
  manual.scenarios[0].assertions[0].value=999
  writeFileSync(f,JSON.stringify(manual))
  assert.equal(generate(root,'sample',{refresh:true,write:true}).status,'BLOCKED')
  assert.throws(()=>generate(root,'sample',{write:true}),/EXISTS/)
})
test('installed CLI demo includes all domains',()=>{
  const data=JSON.parse(execFileSync(process.execPath,[join(import.meta.dirname,'../bin/forge-pb.mjs'),'demo']))
  assert.equal(data.synthetic,true);assert.equal(data.status,'PASS');assert.equal(data.domains.length,5)
})
test('independent edits may omit a suggested release review but never a detected rollout',()=>{
  const x={paths:['api/save.ts','view.tsx'],independent:'unrelated changes'}
  assert.deepEqual(route(x).books,['app','ui'])
  assert.deepEqual(route({...x,goal:'段階公開'}).books,['app','ui','release'])
})
test('env outside the goal is rejected before driver dispatch',async()=>{
  const x=setup()
  x.goal.authority=['sandbox']
  x.revision=revise(x)
  let called=0
  await assert.rejects(execute(x,{'driver.partial':()=>called++}),/ENV_OUTSIDE_GOAL/)
  assert.equal(called,0)
})
test('project overrides survive refresh but cannot rewrite a check phase',t=>{
  const root=mkdtempSync(join(tmpdir(),'pb-overrides-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'api'));writeFileSync(join(root,'api/job.ts'),'')
  const d=generate(root,'demo',{write:true})
  const dir=join(root,'.forge-pb','overrides')
  mkdirSync(dir)
  const config=join(dir,'demo.json')
  writeFileSync(config,JSON.stringify({'driver.api':{runner:'local-api'}}))
  const updated=generate(root,'demo',{refresh:true,write:true})
  assert.notEqual(updated.version,d.version)
  assert.equal(updated.project.drivers[0].runner,'local-api')
  assert.equal(generate(root,'demo',{refresh:true,write:true}).written,false)
  writeFileSync(config,JSON.stringify({'driver.api':{phase:'postdeploy'}}))
  assert.throws(()=>generate(root,'demo',{refresh:true}),/INVALID_DRIVER_OVERRIDE/)
})
test('Japanese screen names remain visible to the Power Apps skill',t=>{
  const root=mkdtempSync(join(tmpdir(),'pb-jp-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'画面'))
  writeFileSync(join(root,'画面','保存 確認.pa.yaml'),'')
  const candidate=generate(root,'minutes')
  assert.ok(candidate.project.surfaces.includes('powerapps'))
  assert.ok(candidate.skill.scenarios.some(x=>x.source.includes('画面/保存 確認.pa.yaml')))
})
