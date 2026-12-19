import test from 'node:test'
import assert from 'node:assert/strict'
import { assess, detect } from '../src/domains/app.mjs'
import fixture from '../examples/app.json' with { type: 'json' }

test('App routes by path and explicit task', () => {
  for (const path of ['src/api/index.ts','backend/routes.py','src\\workers\\retry.cs','openapi.yaml','domain/Service.kt'])
    assert.equal(detect({paths:[path]}),true)
  for (const goal of ['API契約を調べる','重複実行の防止','Improve webhook retry'])
    assert.equal(detect({goal}),true)
  assert.equal(detect({paths:['docs/capital.md'],goal:'ボタンの文言のみ'}),false)
})

// Real local execution through a Request/Response boundary and a simulated remote queue.
async function exercise(caseId, role) {
  const jobs = new Map()
  const states = ['new'], events = []
  const key = caseId === 'lost-response' ? 'j1' : 'j2'
  const payload = key === 'j1' ? 'digest-a' : 'digest-b'
  const req = new Request('https://test.invalid/jobs', {method:'POST',headers:{'x-test-role':role}})
  async function handle(request) {
    if (request.headers.get('x-test-role') !== 'engineer') return new Response(null,{status:403})
    states.push('pending')
    return Response.json({id:key,queued:true},{status:202})
  }
  const response = await handle(req)
  const trace = {id:caseId,role,status:response.status,states,events}
  if (response.ok) {
    trace.body = await response.json()
    const enqueue = async (lost) => {
      if (!lost || caseId === 'lost-response') jobs.set(key,payload)
      if (lost) throw new Error('response dropped')
      events.push({kind:'send',result:'committed',key,payload})
    }
    try { await enqueue(true) }
    catch (error) {
      assert.equal(error.message,'response dropped')
      events.push({kind:'send',result:'unknown',key,payload})
      const found = jobs.has(key)
      events.push({kind:'lookup',result:found?'committed':'absent',key,payload})
      if (!found) await enqueue(false)
    }
    if (jobs.has(key)) states.push('complete')
  }
  return {...trace,writes:states.length-1,effects:jobs.size}
}
test('App runs async requests, recovers after both timeout modes and denies writes', async()=>{
  const observations = await Promise.all(fixture.cases.map(c=>exercise(c.id,c.role)))
  assert.deepEqual(observations, fixture.observations)
  const report=assess({...fixture,observations})
  assert.deepEqual(report.findings,[])
  assert.deepEqual(report.metrics,{cases:3,evaluated:3,retries:1,lookups:2,unresolved:0,denied:1})
})
for(const [code,severity,edit] of [
  ['APP_BREAKING_API','fail',x=>x.operation.method='PATCH'],
  ['APP_RESPONSE','fail',x=>x.observations[0].body.queued='true'],
  ['APP_EXTERNAL_COVERAGE','blocked',x=>x.cases.forEach(c=>c.effects=0)],
  ['APP_DENIAL_COVERAGE','blocked',x=>x.cases.pop()],
  ['APP_MISSING_CASE','blocked',x=>x.observations.pop()],
  ['APP_TRACE_SET','blocked',x=>x.observations.push(x.observations[0])],
  ['APP_ACCESS','fail',x=>x.observations[2].writes++],
  ['APP_TRANSITION','fail',x=>x.observations[0].states.splice(1,1)],
  ['APP_FINAL','fail',x=>x.observations[0].states.pop()],
  ['APP_IDEMPOTENCY','fail',x=>x.observations[1].events[2].payload='other'],
  ['APP_BLIND_RETRY','fail',x=>x.observations[1].events.splice(1,1)],
  ['APP_OUTCOME_UNKNOWN','unknown',x=>x.observations[0].events.pop()],
  ['APP_RESEND','fail',x=>x.observations[1].events[1].result='committed'],
  ['APP_EFFECTS','fail',x=>x.observations[1].effects++],
  ['APP_OBSERVATIONS','blocked',x=>delete x.observations[1].events],
  ['APP_CONTRACT','blocked',x=>x.operation.allowedRoles=42]
]) test('App detects '+code,()=>{
  const x=structuredClone(fixture)
  edit(x)
  const before=structuredClone(x)
  assert.ok(assess(x).findings.some(f=>f.code===code&&f.severity===severity))
  assert.deepEqual(x,before)
})
test('App supports public read-only contract without queue or forced writes',()=>{
  const r=assess({
    operation:{method:'GET',path:'/jobs',responseFields:{jobs:'array'},allowedRoles:[],external:false,transitions:[]},
    cases:[{id:'items',from:'ready',to:'ready',role:'public',status:200,effects:0}],
    observations:[{id:'items',role:'public',states:['ready'],status:200,body:{jobs:[]},writes:0,effects:0,events:[]}]
  })
  assert.deepEqual(r.findings,[])
})
test('App handles malformed or empty reports',()=> {
  for (const item of [null,{},undefined,42,[],{operation:null}]) assert.equal(assess(item).findings[0].severity,'blocked')
})
