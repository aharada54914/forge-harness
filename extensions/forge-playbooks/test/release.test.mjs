import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { assess, detect } from '../src/domains/release.mjs'
const example = JSON.parse(readFileSync(new URL('../examples/release.json', import.meta.url),'utf8'))
function run(edit) {
  const data = structuredClone(example)
  edit(data)
  const snapshot = structuredClone(data)
  const result = assess(data)
  assert.deepEqual(snapshot,data)
  return result
}
test('release detects CI configuration and deployment goals only when relevant',()=>{
  for (const goal of ['CI/CDの構築','段階的公開','release change','切り戻し','障害復旧','rollback']) assert.ok(detect({goal}))
  for (const path of ['.github/workflows/build.yml','src\\deploy\\release.yml','azure-pipelines.yaml','.gitlab-ci.yml','Jenkinsfile']) assert.ok(detect({paths:[path]}))
  assert.equal(detect({paths:['src/view.tsx'],goal:'見出し文言を更新'}),false)
})
test('release accepts threshold boundary and full coverage',()=>{
  assert.deepEqual(assess(example),{findings:[],metrics:{phase:'postdeploy',validatedWeight:100,evaluatedStages:2,worstErrorBps:50,worstP95Ms:300}})
})
test('release distinguishes coverage of preview, canary and postdeploy',()=>{
  const preview = run(x=>{x.phase='preview'; delete x.stages})
  assert.deepEqual(preview.findings,[])
  assert.equal(preview.metrics.validatedWeight,0)
  const partial = run(x=>{x.phase='rollout';x.stages.pop()})
  assert.deepEqual(partial.findings,[])
  assert.equal(partial.metrics.validatedWeight,5)
})
function retire(x) {
  x.compatibility={mode:'contract',newReadsOld:true,oldReaders:0,oldWriters:0,remainingRows:0,contentMatches:true}
  x.recovery.strategy='forward'
}
test('release admits a tested forward fix after old clients retire',()=>{
  assert.deepEqual(run(retire).findings,[])
})
for (const [reason,edit,code,severity] of [
  ['unknown side effect even when CI failed',x=>{x.ci.checks.smoke='fail';x.stages[0].state='unknown'},'STATE','unknown'],
  ['broken reverse migration',x=>{retire(x);x.recovery.strategy='rollback';x.recovery.reverseMigrationTested=false},'REVERSE','fail'],
  ['old writer',x=>{retire(x);x.compatibility.oldWriters=1},'RETIREMENT','fail'],
  ['incomplete data',x=>{retire(x);x.compatibility.contentMatches=false},'RECONCILIATION','fail'],
  ['old version cannot read new record',x=>x.compatibility.oldReadsNew=false,'OLD_READS_NEW','fail'],
  ['missing CI',x=>delete x.ci,'CI_EVIDENCE','blocked'],
  ['CI skipped',x=>x.ci.checks.smoke='skipped','CI_CHECK','blocked'],
  ['CI failed',x=>x.ci.checks.contract='fail','CI_CHECK','fail'],
  ['another commit',x=>x.ci.revision='0'.repeat(40),'CI_TARGET','fail'],
  ['rebuild during promotion',x=>x.stages[1].artifactSha256='b'.repeat(64),'PROMOTION','fail'],
  ['stale run',x=>x.stages[0].runId='old','PROMOTION','fail'],
  ['wrong environment',x=>x.stages[0].environment='production','PROMOTION','fail'],
  ['promotion too early',x=>x.stages[1].startSeconds=280,'SEQUENCE','fail'],
  ['adverse canary despite healthy final',x=>x.stages[0].errors++,'ERROR_RATE','fail'],
  ['irrelevant low volume',x=>x.stages[0].requests=100,'SAMPLE','blocked'],
  ['lag',x=>x.stages[0].p95Ms++,'LATENCY','fail'],
  ['insufficient wait',x=>x.stages[0].endSeconds--,'WINDOW','blocked'],
  ['broken business path',x=>x.stages[1].businessPassed=false,'BUSINESS','fail'],
  ['metrics absent',x=>delete x.stages[1].errors,'TELEMETRY','blocked'],
  ['weight omitted',x=>x.stages.pop(),'INCOMPLETE','blocked'],
  ['weight skipped',x=>x.stages.shift(),'WEIGHT','fail'],
  ['no stages',x=>x.stages=[],'MISSING','blocked'],
  ['wrong order',x=>x.policy.weights=[50,10,100],'PLAN','blocked'],
  ['missing target',x=>delete x.policy.maxP95Ms,'LIMITS','blocked'],
  ['recovery time',x=>x.recovery.durationSeconds=601,'RTO','fail'],
  ['data loss',x=>x.recovery.lostSeconds=31,'RPO','fail'],
  ['no drill',x=>delete x.recovery.drillPassed,'DRILL','blocked']
]) test('release rejects '+reason,()=>{
  const {findings,metrics}=run(edit)
  assert.ok(findings.some(f=>f.code==='RELEASE_'+code && f.severity===severity),JSON.stringify(findings))
  assert.ok(metrics.validatedWeight < 100)
})
test('release rejects invalid JSON shapes without throwing',()=>{
  for(const data of [undefined,null,false,{},[],{phase:'preview'},{phase:'rollout',stages:[null,1,'x',{}]}]){
    assert.ok(assess(data).findings.some(f=>f.severity==='blocked'))
  }
})
test('release does not confuse ordinary navigation with a cutover',()=>{
  assert.equal(detect({goal:'検証項目の切り替えボタン'}),false)
  assert.equal(detect({goal:'本番切替の計画'}),true)
})
test('release allows a documented isolated launch, preserving the single stage warning',()=>{
  const change=x=>{
    x.compatibility={mode:'isolated',isolationEvidence:'isolation-test',noSharedClients:true,noSharedState:true}
    x.policy.weights=[100]
    x.policy.singleStageReason='Private isolated trial'
    x.stages.shift()
  }
  const out=run(change)
  assert.deepEqual(out.findings.map(f=>f.severity),['warn'])
  assert.equal(out.metrics.validatedWeight,100)
  const incomplete=run(x=>{change(x);delete x.compatibility.isolationEvidence})
  assert.ok(incomplete.findings.some(f=>f.code==='RELEASE_ISOLATION' && f.severity==='blocked'))
})
