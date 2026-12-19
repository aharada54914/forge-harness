import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {prove} from '../src/prove.mjs'
import {drivers} from '../examples/minutes-driver.mjs'
const skill=JSON.parse(readFileSync(new URL('../examples/skill.json',import.meta.url)))
const one=(fn,s=skill)=>prove(s,{'driver.partial':fn},{ids:['partial']})
const event=(override={})=>({probes:{'audio-retained':true},effects:[],
  evidence:{'redacted-events':'test-private','state-digest':'test-private'},cleanup:'clean',...override})

test('Minutes runs baseline and four controls with sanitized outputs and isolated runs',async()=>{
  const r=await prove(skill,drivers)
  assert.equal(r.status,'PASS')
  assert.equal(r.checks.length,4)
  assert.ok(r.checks.every(c=>c.verdict==='PASS'&&c.cleanup==='clean'&&/^[a-f0-9]{64}$/.test(c.proofSha256)))
  assert.notDeepEqual(r,await prove(skill,drivers))
})
test('Minutes only removes audio after both confirmed writes and keeps one export on replay',async()=>{
  for(const s of skill.scenarios){
    const res=await drivers[s.driver](s,{mutant:false,runId:'minutes'})
    assert.equal(res.probes['audio-retained'],s.id!=='replay')
    assert.equal(res.probes.exports,s.id==='replay'?1:0)
    assert.deepEqual(res.effects,s.id==='replay'?['delete-audio']:[])
  }
})
test('unresolved, duplicate or empty selections cannot pass',async()=>{
  for(const ids of [[],['absent'],['partial','partial']])assert.equal((await prove(skill,drivers,{ids})).status,'BLOCKED')
  assert.equal((await prove(skill,{})).status,'BLOCKED')
  assert.equal((await prove({...skill,scenarios:[...skill.scenarios,skill.scenarios[0]]},drivers)).status,'BLOCKED')
})
test('selection controls execution and preserves ordering',async()=>{
  const ids=['recover','partial']
  assert.deepEqual((await prove(skill,drivers,{ids})).checks.map(c=>c.id),ids)
})
test('normal forbidden effect or failed probe fails without mutation',async()=>{
  for(const out of [{effects:['delete-audio']},{probes:{'audio-retained':false}}]){
    let n=0
    const r=await one(async()=>{n++;return event(out)})
    assert.equal(r.status,'FAIL')
    assert.equal(n,1)
  }
})
test('unavailable evidence and surviving controls cannot pass',async()=>{
  for(const item of [{},{probes:{}},{probes:{'audio-retained':0}},{evidence:{}},{cleanup:'failed'},{effects:null}]){
    assert.equal((await one(async(s,{mutant})=>event(mutant?item:{}))).status,'BLOCKED')
  }
})
test('throws and unresolved cleanup are UNKNOWN and never leak errors',async()=>{
  for(const fn of [async(s,{mutant})=>{if(mutant)throw Error('test-private');return event()},async()=>event({cleanup:'unknown'})]){
    const r=await one(fn)
    assert.equal(r.status,'UNKNOWN')
    assert.doesNotMatch(JSON.stringify(r),/test-private/)
  }
})
test('a defined control target rules out unrelated failures',async()=>{
  const fn=async(s,{mutant})=>event({effects:mutant?['delete-audio']:[]})
  fn.targets={'premature-delete':['probe:audio-retained']}
  assert.equal((await one(fn)).status,'BLOCKED')
  fn.targets={'premature-delete':['effect:delete-audio']}
  assert.equal((await one(fn)).status,'PASS')
})
test('checks inclusive numerical bounds and never mutates skill',async()=>{
  const local=structuredClone(skill)
  local.scenarios[0].assertions=[{probe:'rows',op:'gte',value:1},{probe:'rows',op:'lte',value:2}]
  const original=structuredClone(local)
  for (const n of [0,3]){
    const fn=async(s,{mutant})=>{s.assertions.length=0;return event({probes:{rows:mutant?n:1}})}
    fn.targets={'premature-delete':['probe:rows']}
    const r=await one(fn,local)
    assert.equal(r.status,'PASS')
    assert.doesNotMatch(JSON.stringify(r),/test-private/)
    assert.deepEqual(local,original)
  }
})

test('a negative control without an explicit detector cannot pass',async()=>{
  const fn=async(s,{mutant})=>event({effects:mutant?['delete-audio']:[]})
  assert.equal((await one(fn)).status,'BLOCKED')
})
