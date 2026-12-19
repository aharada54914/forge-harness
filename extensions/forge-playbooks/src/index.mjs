import {readFileSync, readdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {matchesGlob,join} from 'node:path'
import Ajv from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import * as app from './domains/app.mjs'
import * as cloud from './domains/cloud.mjs'
import * as data from './domains/data.mjs'
import * as ui from './domains/ui.mjs'
import * as release from './domains/release.mjs'
import {prove} from './prove.mjs'
export * from './skills.mjs'
export {prove}
export {resolveComponents,contrast} from './domains/ui.mjs'

const domains={cloud,data,app,ui,release}
const here=join(import.meta.dirname,'..')
const schemas=new Map()
const ajv=new Ajv({strict:true,allowUnionTypes:true,ownProperties:true})
formats(ajv)
for(const f of readdirSync(join(here,'contracts')).filter(x=>x.endsWith('.schema.json'))){
  const source=JSON.parse(readFileSync(join(here,'contracts',f),'utf8'))
  schemas.set(f.split('.')[0],ajv.compile(source))
}
export function validate(type,value){
  const v=schemas.get(type)
  if(!v || !v(value))throw Error('INVALID_'+type.toUpperCase()+' '+(v?ajv.errorsText(v.errors):'schema'))
  return value
}
export const json=value=>JSON.stringify(value,null,2)+'\n'
const sha=text=>createHash('sha256').update(text).digest('hex')
function canonical(v){
  if(Array.isArray(v))return '['+v.map(canonical).join(',')+']'
  if(v&&typeof v==='object')return '{'+Object.keys(v).sort().map(k=>canonical(k)+':'+canonical(v[k])).join(',')+'}'
  if((typeof v==='number'&&!Number.isFinite(v))||JSON.stringify(v)===undefined)throw Error('NON_JSON')
  return JSON.stringify(v)
}
export const digest=value=>sha(canonical(value))
const artifacts=dir=>readdirSync(join(here,dir),{recursive:true,withFileTypes:true}).filter(x=>x.isFile()).map(x=>[join(x.parentPath,x.name).slice(here.length).replaceAll('\\','/'),sha(readFileSync(join(x.parentPath,x.name)))]).sort(([a],[b])=>a<b?-1:a>b?1:0)
const pluginHash=digest(['src','bin','playbooks','contracts'].flatMap(artifacts))
const policyHash=digest(artifacts('profiles'))
export function assess(book,input){
  if(!Object.hasOwn(domains,book))throw Error('UNKNOWN_DOMAIN')
  const result=domains[book].assess(input)
  const severity=new Set(result.findings.map(f=>f.severity))
  const status=severity.has('unknown')?'UNKNOWN':severity.has('blocked')?'BLOCKED':severity.has('fail')?'FAIL':'PASS'
  return {book,status,...result}
}
export function route({goal='',paths=[],books=[],mode='change',project,independent}){
  if(!['change','design'].includes(mode)||!Array.isArray(books)||!Array.isArray(paths)||!paths.every(x=>typeof x==='string'))throw Error('INVALID_SCOPE')
  const selected=new Map()
  function add(book,signal){
    if(!Object.hasOwn(domains,book))throw Error('UNKNOWN_DOMAIN')
    if(!selected.has(book))selected.set(book,signal)
  }
  books.forEach(k=>add(k,'explicit'))
  for(const owner of project?.owners??[])if(paths.some(p=>matchesGlob(p,owner.glob)))owner.books.forEach(k=>add(k,'owner'))
  for(const [key,domain] of Object.entries(domains))if(domain.detect({paths,goal}))add(key,'detected')
  if(!selected.size)throw Error('NEEDS_SCOPE')
  if(selected.size>1&&!(typeof independent==='string'&&independent.trim()))add('release','cross-domain')
  const list=Object.keys(domains).filter(x=>selected.has(x))
  return {books:list,mode,reasons:list.map(book=>({book,signal:selected.get(book)}))}
}
function idx(list,key='id'){
  const map=new Map(list.map(x=>[x[key],x]))
  if(list.length!==map.size)throw Error('DUPLICATE_'+key)
  return map
}
function need(map,id){if(!map.has(id))throw Error('MISSING_REFERENCE '+id);return map.get(id)}
const phases=['local','preview','postdeploy']
export function plan({goal,project,skill,base,paths=[],books=[],mode='change',independent}){
  validate('goal',goal);validate('project',project);validate('skill',skill)
  if(new Set([goal.app,project.app,skill.app]).size!==1)throw Error('APP_MISMATCH')
  const r=route({goal:goal.outcome,paths,books,mode,project,independent})
  const routes=idx(project.routes,'book'),scenarios=idx(skill.scenarios),drivers=idx(project.drivers)
  const ids=new Set()
  if(mode==='change')for(const book of r.books)for(const id of need(routes,book).scenarios)ids.add(id)
  const checks=[...ids].sort().map(id=>{
    const s=need(scenarios,id), driver=need(drivers,s.driver)
    return {id:'check.'+id,scenario:id,driver:s.driver,phase:driver.phase,requires:[]}
  })
  for (const c of checks)c.requires=checks.filter(x=>phases.indexOf(x.phase)<phases.indexOf(c.phase)).map(x=>x.id)
  if(mode==='change'&&!checks.length)throw Error('EMPTY_PLAN')
  return validate('plan',{schema:'forge-pb/plan/v1',app:goal.app,base,...r,...(independent?{independent}:{}),checks,pluginSha256:pluginHash,projectSha256:digest(project),skillSha256:digest(skill),registrySha256:digest(project.drivers),policySha256:policyHash})
}
export function revise({goal,plan:next,bindings,reason,observations,previous}){
  validate('goal',goal);validate('plan',next)
  if(next.mode!=='change'||goal.app!==next.app)throw Error('READ_ONLY_OR_WRONG_APP')
  const goals=idx(goal.obligations), checks=idx(next.checks)
  if(previous){
    validate('revision',previous)
    if(previous.goalSha256!==digest(goal))throw Error('GOAL_CHANGED')
  }
  const retired=(previous?.bindings??[]).filter(b=>!checks.has(b.check)).map(b=>({check:b.check,why:reason}))
  const proposal=validate('revision',{schema:'forge-pb/revision/v1',goalSha256:digest(goal),planSha256:digest(next),parent:previous?digest(previous):null,
    revision:(previous?.revision??0)+1,reason,observations,bindings,retired})
  const links=idx(proposal.bindings,'check')
  if(!reason.trim()||observations.some(x=>!x.trim())||links.size!==checks.size)throw Error('MISSING_BINDINGS_OR_REASON')
  const covered=new Set()
  for(const key of checks.keys())for(const id of need(links,key).covers){need(goals,id);covered.add(id)}
  if(covered.size!==goals.size)throw Error('GOAL_NOT_COVERED')
  return proposal
}
// Only evidence obtained inside the caller's trusted driver boundary enters this path.
export async function execute({goal,project,skill,plan:p,revision:r,change,head,treeSha256,subjectSha256,run},drivers){
  validate('plan',p);validate('revision',r);validate('goal',goal);validate('project',project);validate('skill',skill)
  if(r.planSha256!==digest(p)||r.goalSha256!==digest(goal)||p.projectSha256!==digest(project)||p.skillSha256!==digest(skill)||
    p.pluginSha256!==pluginHash||p.policySha256!==policyHash||p.registrySha256!==digest(project.drivers))throw Error('STALE_INPUT')
  const canonical=plan({goal,project,skill,base:p.base,books:p.books,independent:p.independent})
  if(p.mode!=='change'||digest(canonical.checks)!==digest(p.checks)||p.app!==goal.app)throw Error('PLAN_SCOPE_MISMATCH')
  revise({goal,plan:p,bindings:r.bindings,reason:r.reason,observations:r.observations})
  const byDriver=idx(project.drivers), receipts=[]
  for(const check of p.checks)if(!goal.authority.includes(need(byDriver,check.driver).env))throw Error('ENV_OUTSIDE_GOAL')
  const draft={schema:'forge-pb/result/v1',change,head,treeSha256,subjectSha256,run,planSha256:digest(p),revisionSha256:digest(r)}
  validate('result',{...draft,environment:'preflight',phase:'local',observedAt:new Date().toISOString(),checks:[{id:'preflight',verdict:'BLOCKED',cleanup:'clean',proofSha256:digest(null)}]})
  for (const phase of phases) {
    const rows=p.checks.filter(x=>x.phase===phase)
    for(const environment of new Set(rows.map(x=>byDriver.get(x.driver).env))){
      const batch=rows.filter(x=>byDriver.get(x.driver).env===environment)
      const proof=await prove(skill,drivers,{ids:batch.map(x=>x.scenario)})
      if(!proof.checks.length)throw Error('NO_PROOF')
      receipts.push(validate('result',{...draft,environment,phase,observedAt:new Date().toISOString(),
        checks:proof.checks.map(c=>({...c,id:'check.'+c.id}))}))
      if(proof.status!=='PASS')return {status:proof.status,receipts}
    }
  }
  return {status:'PASS',receipts}
}
