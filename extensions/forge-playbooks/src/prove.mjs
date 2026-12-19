import {createHash,randomUUID} from 'node:crypto'

const id = s => typeof s === 'string' && /^[a-z][a-z0-9.-]{0,79}$/.test(s)
const record = o => !!o && typeof o === 'object' && !Array.isArray(o)
const uniqueIds = a => Array.isArray(a) && a.every(id) && new Set(a).size===a.length
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const scalar = v => ['boolean','string'].includes(typeof v) || Number.isFinite(v)

function usable(s) {
  return id(s.driver) && id(s.negativeControl) && id(s.cleanup) && uniqueIds(s.forbidden) &&
    uniqueIds(s.evidence) && s.evidence.length && Array.isArray(s.assertions) && s.assertions.length &&
    s.assertions.every(a=>id(a?.probe) && (a.op==='eq' ? scalar(a.value) :
      ['lte','gte'].includes(a.op) && Number.isFinite(a.value)))
}

async function trial(s,driver,mutant) {
  const runId='proof-'+randomUUID()
  const blocked={runId,cleanup:'unknown',state:'BLOCKED'}
  try {
    const out=await driver(structuredClone(s),{mutant,runId})
    if (!record(out) || !['clean','failed','unknown'].includes(out.cleanup)) return blocked
    if(out.cleanup!=='clean') return {...blocked,cleanup:out.cleanup,state:out.cleanup==='unknown'?'UNKNOWN':'BLOCKED'}
    blocked.cleanup='clean'
    if(!record(out.probes) || !record(out.evidence) || !Array.isArray(out.effects) || !out.effects.every(id) ||
        s.evidence.some(k=>!Object.hasOwn(out.evidence,k) || typeof out.evidence[k]!=='string' || !out.evidence[k].trim()))
      return blocked
    const failed=new Set()
    const observed=[]
    for (const a of s.assertions) {
      const actual=out.probes[a.probe]
      if(!Object.hasOwn(out.probes,a.probe) || !scalar(actual) || typeof actual!==typeof a.value) return blocked
      const ok=a.op==='eq' ? actual===a.value : a.op==='gte' ? actual>=a.value : actual<=a.value
      observed.push([a.probe,actual])
      if(!ok) failed.add('probe:'+a.probe)
    }
    for(const effect of out.effects) if(s.forbidden.includes(effect)) failed.add('effect:'+effect)
    // A driver can restrict which violated conditions count as a kill for this mutation.
    const targets=driver.targets
    let killed=false
    if(mutant){
      if(!record(targets)||!Object.hasOwn(targets,s.negativeControl)||!Array.isArray(targets[s.negativeControl])) return blocked
      killed=targets[s.negativeControl].some(k=>failed.has(k))
    }
    const digest=hash([runId,observed,out.effects,s.evidence.map(k=>[k,out.evidence[k]])])
    return {runId,cleanup:'clean',state:mutant ? (killed?'PASS':'BLOCKED') : (failed.size?'FAIL':'PASS'),digest}
  } catch {
    // A throw leaves side effects uncertain. Never count a broken driver as a detected mutation.
    return {runId,cleanup:'unknown',state:'UNKNOWN'}
  }
}

export async function prove(skill,drivers,{ids}={}) {
  const checks=[]
  if(skill?.schema!=='forge-pb/skill/v1'||!id(skill.app)||!Array.isArray(skill.scenarios)||!skill.scenarios.length)
    return {status:'BLOCKED',checks}
  const all=skill.scenarios.map(s=>s?.id)
  const selected=ids===undefined?all:ids
  if(!uniqueIds(all)||!uniqueIds(selected)||!selected.length||selected.some(k=>!all.includes(k)))
    return {status:'BLOCKED',checks}
  const byId=new Map(structuredClone(skill.scenarios).map(s=>[s.id,s]))
  for(const key of selected){
    const s=byId.get(key)
    const driver=record(drivers)&&usable(s)&&Object.hasOwn(drivers,s.driver)?drivers[s.driver]:undefined
    const normal=typeof driver==='function' ? await trial(s,driver,false) : {state:'BLOCKED',cleanup:'clean'}
    const control=normal.state==='PASS' ? await trial(s,driver,true) : null
    const end=control??normal
    const proofSha256=hash(['forge-pb/proof/v1',skill.app,s,normal,control])
    checks.push({id:key,verdict:end.state,proofSha256,cleanup:end.cleanup})
  }
  const status=['UNKNOWN','BLOCKED','FAIL','PASS'].find(v=>checks.some(c=>c.verdict===v))
  return {status,checks}
}
