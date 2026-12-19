import {validate,digest,revise} from './index.mjs'
export function selection({goal,plan,revision,state,gates,project,skill}){
  for(const [name,x] of Object.entries({goal,plan,revision,project,skill}))validate(name,x)
  if(!/^CHG-[0-9]{3,}$/.test(state.change)||state.status!=='PASS'||!Number.isSafeInteger(state.revision)||
     state.revision<0||(state.revision===0?state.digest!==null:!(/^[a-f0-9]{64}$/.test(state.digest))))throw Error('INVALID_FORGE_STATE')
  if(revision.revision!==state.revision+1||revision.goalSha256!==digest(goal)||revision.planSha256!==digest(plan)||
      plan.projectSha256!==digest(project)||plan.skillSha256!==digest(skill))throw Error('STALE_REVISION')
  if((state.active?.selection.revisionSha256??null)!==revision.parent)throw Error('STALE_PARENT')
  revise({goal,plan,bindings:revision.bindings,reason:revision.reason,observations:revision.observations})
  if(gates.schema!=='forge-pb/gates/v2'||!Array.isArray(gates.gates)||digest(goal)!==digest(gates.goal))throw Error('INVALID_REGISTRY')
  const checks=[]
  for(const check of plan.checks){
    const gate=gates.gates.find(g=>g.id===check.id)
    const driver=project.drivers.find(x=>x.id===check.driver)
    const needed=revision.bindings.find(b=>b.check===check.id).covers
    if(!gate||gate.driver!==driver?.id||gate.phase!==check.phase||gate.env!==driver?.env||
       !needed.every(x=>gate.covers.includes(x)))throw Error('UNBOUND_GATE '+check.id)
    if(check.phase!=='postdeploy')checks.push(check.id)
  }
  if(!checks.length||!gates.required.every(o=>gates.gates.some(g=>checks.includes(g.id)&&g.covers.includes(o))))throw Error('GATE_COVERAGE')
  return {schema:'forge-pb/selection/v2',goal:goal.outcome,change:state.change,revision:revision.revision,parent:state.digest,
    reason:revision.reason,planSha256:digest(plan),revisionSha256:digest(revision),checks,bundle:{goal,plan,revision,project,skill}}
}
