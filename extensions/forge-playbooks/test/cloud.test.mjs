import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assess, detect } from '../src/domains/cloud.mjs'
import fixture from '../examples/cloud.json' with { type: 'json' }

function azure() { return structuredClone(fixture) }
function aws() {
  return {...azure(),provider:'aws',preview:{
    complete:true,Status:'CREATE_COMPLETE',ExecutionStatus:'AVAILABLE',
    Changes:[{ResourceChange:{LogicalResourceId:'Jobs',Action:'Modify',Replacement:'False'}}]
  }}
}

test('cloud: signals distinguish IaC and unrelated browser work',()=>{
  assert.equal(detect({paths:['product\\infra\\resources.json']}),true)
  assert.equal(detect({paths:['src/main.bicep']}),true)
  assert.equal(detect({goal:'AWSの実行IDと可用性を変える'}),true)
  assert.equal(detect({goal:'文章を短くする',paths:['src/label.ts']}),false)
})

test('cloud: postdeploy authorized and denied probes use the same target',()=>{
  for(const source of [azure(),aws()]){
    const result=assess(source)
    assert.deepEqual(result.findings,[])
    assert.equal(result.metrics.estimatedMonthlyCost,4500)
    assert.equal(result.metrics.budgetHeadroom,500)
    assert.ok(result.metrics.availabilityPct>99.9)
    assert.equal(result.metrics.previewResources,1)
  }
})

test('cloud: design, preview and postdeploy each require their own observations',()=>{
  const example=azure()
  delete example.observation
  example.phase='preview'
  assert.deepEqual(assess(example).findings,[])
  example.phase='design'
  delete example.preview
  assert.deepEqual(assess(example).findings,[])
  assert.equal(assess({...example,phase:'preview'}).findings[0].code,'CLOUD_PREVIEW_INCOMPLETE')
  for(const bad of [undefined,null,{},false,{provider:'aws',phase:'postdeploy'}]){
    assert.ok(assess(bad).findings.some(f=>f.severity==='blocked'))
  }
})

for(const [code,severity,create,edit] of [
  ['CLOUD_DOMAINS','fail',azure,v=>v.architecture.failureDomains=1],
  ['CLOUD_BUDGET','fail',azure,v=>v.cost.monthlyBudget=3000],
  ['CLOUD_COST_INPUT','blocked',aws,v=>v.cost.items[0].monthlyQuantity=-1],
  ['CLOUD_COST_RANGE','blocked',azure,v=>v.cost.items[0].monthlyQuantity=1e308],
  ['CLOUD_OBJECTIVES','blocked',aws,v=>v.objectives.availabilityPct=100.1],
  ['CLOUD_PREVIEW_INCOMPLETE','blocked',aws,v=>v.preview.NextToken='second-page'],
  ['CLOUD_PREVIEW_INCOMPLETE','blocked',aws,v=>v.preview.ExecutionStatus='OBSOLETE'],
  ['CLOUD_PREVIEW_INCOMPLETE','blocked',azure,v=>v.preview.complete=false],
  ['CLOUD_DESTRUCTIVE','fail',azure,v=>v.preview.changes[0].changeType='Delete'],
  ['CLOUD_INDETERMINATE','blocked',azure,v=>v.preview.changes[0].changeType='Ignore'],
  ['CLOUD_INDETERMINATE','blocked',azure,v=>v.preview.changes[0].changeType='Unsupported'],
  ['CLOUD_DESTRUCTIVE','fail',aws,v=>v.preview.Changes[0].ResourceChange.Replacement='True'],
  ['CLOUD_DESTRUCTIVE','fail',aws,v=>v.preview.Changes[0].ResourceChange.Action='Remove'],
  ['CLOUD_INDETERMINATE','blocked',aws,v=>v.preview.Changes[0].ResourceChange.Replacement='Conditional'],
  ['CLOUD_INDETERMINATE','blocked',aws,v=>v.preview.Changes[0].ResourceChange.Action='Dynamic'],
  ['CLOUD_WRONG_TARGET','blocked',azure,v=>v.observation.environment='other'],
  ['CLOUD_WRONG_TARGET','blocked',aws,v=>v.observation.artifactSha256='b'.repeat(64)],
  ['CLOUD_APPLY_UNKNOWN','unknown',aws,v=>v.observation.applyState='unknown'],
  ['CLOUD_WINDOW','blocked',azure,v=>v.observation.windowMinutes=10],
  ['CLOUD_SLO','fail',azure,v=>v.observation.downtimeMinutes=2],
  ['CLOUD_RECOVERY','fail',aws,v=>v.observation.rpoMinutes=10],
  ['CLOUD_RECOVERY','blocked',aws,v=>delete v.observation.rtoMinutes],
  ['CLOUD_FUNCTIONAL','fail',azure,v=>v.observation.probes.readBackMatches=false],
  ['CLOUD_AUTHORIZATION','fail',aws,v=>v.observation.probes.deniedWrites=1],
  ['CLOUD_AUTHORIZATION','fail',aws,v=>v.observation.probes.denyStatus=200],
  ['CLOUD_MONITOR','fail',azure,v=>v.observation.probes.alertFired=false],
  ['CLOUD_PROBE_MISSING','blocked',azure,v=>delete v.observation.probes]
]) {
  test('cloud: '+code+' / '+edit.toString().slice(3),()=>{
    const source=create()
    edit(source)
    const {findings}=assess(source)
    assert.ok(findings.some(f=>f.code===code && f.severity===severity),JSON.stringify(findings))
  })
}

test('cloud: invalid and incomplete IaC rows never pass',()=>{
  for (const row of [null,{}, {changeType:'Modify'}, {ResourceChange:{LogicalResourceId:'Demo',Action:'Add',Replacement:'Conditional'}}]) {
    const a=azure(), b=aws()
    a.preview.changes=[row]
    b.preview.Changes=[row]
    for(const s of [a,b])assert.ok(assess(s).findings.some(x=>x.severity==='blocked'))
  }
})
test('cloud: not executed does not count as evidence of a successful deployment',()=>{
  const source=aws()
  source.observation.applyState='failed'
  assert.deepEqual(assess(source).findings.map(x=>x.code),['CLOUD_NOT_APPLIED'])
  assert.equal(assess(source).metrics.availabilityPct,undefined)
})
