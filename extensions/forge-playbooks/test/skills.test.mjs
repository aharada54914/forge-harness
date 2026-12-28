import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,writeFileSync,rmSync,symlinkSync,existsSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {inspect,draft,maintain,renderSkill} from '../src/skills.mjs'

function fixture(t,files={'api/routes.ts':''}){
  const dir=mkdtempSync(join(tmpdir(),'pb-draft-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  for(const [file,text] of Object.entries(files)){
    const path=join(dir,file)
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,text)
  }
  return dir
}
function triple(t){
  const {skill}=draft(fixture(t),'demo')
  return [skill,structuredClone(skill),structuredClone(skill)]
}

test('discovery does not execute scripts, print manifest content or follow symlinks',t=>{
  const root=fixture(t,{
    'package.json':JSON.stringify({dependencies:{react:'latest'},scripts:{test:'touch DO_NOT_RUN'},privateValue:'never-export-this'}),
    'node_modules/example/worker.js':'','dist/main.sql':'','.env':'','secrets/tenant.json':'','private.key':'',
    'api/routes.ts':'','tests/general.test.mjs':'','ui/Panel.tsx':'','.github/workflows/ci.yml':''})
  if(process.platform!=='win32')symlinkSync(fixture(t,{'main.tf':''}),join(root,'link'),'dir')
  const info=inspect(root)
  assert.deepEqual(info.surfaces,['web','api'])
  assert.deepEqual(info.tests,['package.json','tests/general.test.mjs'])
  assert.deepEqual(info.paths,['api/routes.ts','package.json','tests/general.test.mjs','ui/Panel.tsx'])
  assert.equal(info.ci,true)
  const {project,skill}=draft(root,'demo')
  assert.ok(skill.scenarios.find(x=>x.id==='api.contract').source.includes('tests/general.test.mjs'))
  assert.deepEqual(project.routes.map(x=>x.book),['ui','app','release'])
  assert.doesNotMatch(JSON.stringify({info,project,skill}),/DO_NOT_RUN|never-export/)
  assert.equal(existsSync(join(root,'DO_NOT_RUN')),false)
  assert.deepEqual(draft(root,'demo'),{project,skill})
})
test('unknown, oversized or invalid inputs cannot silently become a web project',t=>{
  assert.throws(()=>draft(fixture(t,{'README.md':''}),'demo'),/NEEDS_SCOPE/)
  assert.throws(()=>draft(fixture(t,{'package.json':' '.repeat(135000),'index.html':''}),'demo'),/NEEDS_SCOPE/)
  assert.throws(()=>draft(fixture(t),'../a'),/INVALID_APP/)
})
test('cloud, jobs, SQL, Power Apps, device and integration are distinct',t=>{
  const root=fixture(t,{'infra/main.bicep':'','jobs/process.cs':'','db/migration.sql':'',
    'mobile/Main.swift':'','screens/Main.pa.yaml':'','integrations/store.py':''})
  const {project,skill}=draft(root,'demo')
  assert.deepEqual(project.surfaces,['job','sql','iac','powerapps','device','integration'])
  assert.equal(project.routes.length,5)
  assert.equal(new Set(project.drivers.map(x=>x.id)).size,skill.scenarios.length)
  assert.deepEqual(project.routes.flatMap(x=>x.scenarios).sort(),skill.scenarios.map(x=>x.id).sort())
  const rendered=renderSkill(skill)
  assert.match(rendered,/powerapps.recover/)
  for(const section of ['## Launch','## Doctor','## Drive','## Evidence','## Cleanup','## Helpers'])
    assert.match(rendered,new RegExp(section.replace('/','\\/')))
  assert.match(rendered,/features\//)
  assert.match(rendered,/draft until Launch/)
})
test('manual strengthening survives independent generated operation changes',t=>{
  const [base,ours,theirs]=triple(t)
  ours.scenarios[0].assertions.push({probe:'latency',op:'lte',value:60})
  theirs.scenarios[0].steps[0].action='send-again'
  const result=maintain(base,ours,theirs)
  assert.deepEqual(result.conflicts,[])
  assert.equal(result.skill.scenarios[0].steps[0].action,'send-again')
  assert.equal(result.skill.scenarios[0].assertions.length,2)
  assert.deepEqual(result.reverify,['api.contract'])
  assert.equal(base.scenarios[0].steps[0].action,'request-twice')
})
test('weakening, divergence and removal retain original obligations',t=>{
  const [base,ours,theirs]=triple(t)
  theirs.scenarios[0].assertions[0].value=2
  theirs.scenarios[0].steps[0].action='different'
  ours.scenarios[0].steps[0].action='manual'
  ours.scenarios[0].forbidden=[]
  const result=maintain(base,ours,theirs)
  assert.equal(result.conflicts.length,3)
  const s=result.skill.scenarios[0]
  assert.equal(s.steps[0].action,'manual')
  assert.equal(s.assertions[0].value,1)
  assert.deepEqual(s.forbidden,['duplicate-write'])
  theirs.scenarios=[]
  const rejected=maintain(base,ours,theirs)
  assert.deepEqual(rejected.conflicts,['api.contract:delete'])
  assert.equal(rejected.skill.scenarios[0].steps[0].action,'manual')
})
test('reverification is selective even when a path stays the same',t=>{
  const docs=triple(t)
  assert.deepEqual(maintain(...docs).reverify,[])
  assert.deepEqual(maintain(...docs,['api/routes.ts']).reverify,['api.contract'])
  assert.deepEqual(maintain(...docs,['other.txt']).reverify,[])
})
test('threshold strengthening permitted, weakening reported',t=>{
  const docs=triple(t)
  for(const doc of docs) doc.scenarios[0].assertions=[{probe:'duration',op:'lte',value:100}]
  docs[2].scenarios[0].assertions[0].value=50
  assert.deepEqual(maintain(...docs).conflicts,[])
  docs[2].scenarios[0].assertions[0].value=150
  assert.deepEqual(maintain(...docs).conflicts,['api.contract:assertions'])
})
test('invalid labels, duplicate IDs and mismatched apps rejected',t=>{
  const docs=triple(t)
  docs[2].app='wrong'
  assert.throws(()=>maintain(...docs),/APP_MISMATCH/)
  docs[0].scenarios[0].driver='bad\n# inject'
  assert.throws(()=>renderSkill(docs[0]),/INVALID_SKILL_LABEL/)
  docs[1].scenarios.push(docs[1].scenarios[0])
  assert.throws(()=>maintain(...docs),/INVALID_OR_DUPLICATE_ID/)
})
test('a declared package CLI generates a command-line probe without invoking a shell',t=>{
  const root=fixture(t,{'package.json':JSON.stringify({bin:{tool:'not-a-command'}})})
  const {project,skill}=draft(root,'demo')
  assert.equal(project.drivers[0].runner,'cli-probe')
  assert.equal(skill.scenarios[0].id,'job.usage')
  assert.doesNotMatch(JSON.stringify(skill),/not-a-command/)
})

test('saved probe reports cannot invent API coverage or become test sources',t=>{
  const root=fixture(t,{'db/schema.sql':'','evidence/route.json':'{}','evidence/api-tests.txt':'ok','reports/evidence/api.json':'{}'})
  assert.deepEqual(inspect(root).surfaces,['sql'])
  assert.deepEqual(draft(root,'booking').skill.scenarios[0].source,['db/schema.sql'])
  const real=fixture(t,{'evidence/api/report.ts':'','api/route.json':'{}','openapi.json':'{}'})
  assert.deepEqual(inspect(real).signals.api,['api/route.json','evidence/api/report.ts','openapi.json'])
})
