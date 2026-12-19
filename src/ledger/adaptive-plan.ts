import {execFileSync} from 'node:child_process';
import {existsSync,lstatSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {ForgeError,type WorkflowRun} from '../contracts.ts';
import {jcsSha256} from '../pure/jcs.ts';

type Gate = {id:string; command:string; covers:string[]; phase?:string; driver?:string; env?:string};
type Goal = {schema:string;app:string;outcome:string;authority:string[];obligations:{id:string}[]};
type Bundle = {
  goal:Goal;
  project:{schema:string;app:string;drivers:{id:string;env:string;phase:string}[]};
  skill:{schema:string;app:string;scenarios:{id:string;driver:string}[]};
  plan:{schema:string;app:string;base:string;mode:string;projectSha256:string;skillSha256:string;registrySha256:string;
    checks:{id:string;scenario:string;driver:string;phase:string}[]};
  revision:{schema:string;goalSha256:string;planSha256:string;parent:string|null;revision:number;reason:string;bindings:{check:string;covers:string[]}[]};
};
type Selection = {bundle?:Bundle;revisionSha256?:string;schema:string; change:string; goal:string; planSha256:string; revision:number; parent:string|null; checks:string[]; reason:string};
type Revision = {postdeploy?:string[];selection:Selection; run:string; registry:string; commands:string[]; covers:string[]};
const id = /^[a-z][a-z0-9.-]{0,79}$/;
const hash = /^[0-9a-f]{64}$/;
function stop(code:string):never { throw new ForgeError(code,2,'Verification plan rejected'); }
function ids(x:unknown): x is string[] {
  return Array.isArray(x) && x.length>0 && x.length<=256 && x.every(k=>typeof k==='string' && id.test(k)) && new Set(x).size===x.length;
}
function registry(root:string,run:WorkflowRun) {
  if(!run.git_base_sha || !/^[a-f0-9]{40}$/.test(run.git_base_sha))stop('PLAN_BASE_REQUIRED');
  let raw;
  try {
    raw=execFileSync('git',['show',run.git_base_sha+':.forge-pb/gates.json'],{cwd:root,encoding:'utf8',maxBuffer:262144,stdio:['ignore','pipe','pipe']});
  } catch {stop('PLAN_REGISTRY_REQUIRED');}
  const doc=JSON.parse(raw) as {schema:string;required:string[];gates:Gate[];goal?:Goal};
  if(!['forge-pb/gates/v1','forge-pb/gates/v2'].includes(doc?.schema)||!ids(doc.required)||!Array.isArray(doc.gates)||!ids(doc.gates.map(g=>g?.id)))stop('PLAN_REGISTRY_INVALID');
  const bound=doc.schema==='forge-pb/gates/v2';
  if(bound && (doc.goal?.schema!=='forge-pb/goal/v1'||!ids(doc.goal.authority)||!ids(doc.goal.obligations?.map(x=>x.id))))stop('PLAN_GOAL_INVALID');
  const gates=new Map<string,Gate>();
  for(const g of doc.gates){
    if(bound){
      if(!ids(g.covers)||!g.driver||!id.test(g.driver)||!g.env||!doc.goal?.authority.includes(g.env)||
         !['local','preview','postdeploy'].includes(g.phase??''))stop('PLAN_DRIVER_INVALID');
      if(g.phase==='postdeploy'){
        if(g.command!==undefined)stop('PLAN_POSTDEPLOY_COMMAND');
        gates.set(g.id,g);
        continue;
      }
    }
    if(!ids(g.covers)||typeof g.command!=='string'||!/^(?:npm test|npm run [a-zA-Z0-9_][a-zA-Z0-9:_-]{0,79}|node --test(?: (?:[\w][\w.-]*\/)*[\w][\w.-]*\.(?:mjs|js|cjs|ts))?|python3? -m unittest(?: discover -s tests| [a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*)?|python3? -m pytest(?: -q)?)$/.test(g.command)||g.command.includes('..')||g.command.length>256||/[\r\n]/.test(g.command))stop('PLAN_COMMAND_INVALID');
    gates.set(g.id,g);
  }
  return {bound,goal:doc.goal,gates,required:doc.required,digest:jcsSha256(doc)};
}
function checkBundle(doc:ReturnType<typeof registry>,run:WorkflowRun,s:Selection){
  const b=s.bundle;
  if(!b||!doc.goal||b.goal?.outcome!==s.goal||jcsSha256(b.goal)!==jcsSha256(doc.goal))stop('PLAN_GOAL_CHANGED');
  const {plan:p,revision:r,project,skill}=b;
  if(p?.schema!=='forge-pb/plan/v1'||r?.schema!=='forge-pb/revision/v1'||p.mode!=='change'||p.base!==run.git_base_sha||
     project?.schema!=='forge-pb/project/v1'||skill?.schema!=='forge-pb/skill/v1'||[p,project,skill].some(x=>x.app!==b.goal.app)||
     jcsSha256(p)!==s.planSha256||jcsSha256(r)!==s.revisionSha256||r.planSha256!==s.planSha256||
     r.goalSha256!==jcsSha256(b.goal)||r.revision!==s.revision||r.reason!==s.reason||
     p.skillSha256!==jcsSha256(skill)||p.projectSha256!==jcsSha256(project)||p.registrySha256!==jcsSha256(project.drivers))stop('PLAN_PAYLOAD_INVALID');
  if(!ids(p.checks.map(x=>x.id))||!ids(r.bindings.map(x=>x.check))||!ids(project.drivers.map(x=>x.id))||
     !ids(skill.scenarios.map(x=>x.id))||p.checks.length!==r.bindings.length)stop('PLAN_BINDINGS_INVALID');
  const achieved=new Set<string>(), before:string[]=[];
  for(const c of p.checks){
    const gate=doc.gates.get(c.id), driver=project.drivers.find(x=>x.id===c.driver);
    const covers=r.bindings.find(x=>x.check===c.id)?.covers;
    if(!gate||!driver||c.id!=='check.'+c.scenario||skill.scenarios.find(x=>x.id===c.scenario)?.driver!==driver.id||
       gate.driver!==driver.id||gate.env!==driver.env||gate.phase!==c.phase||driver.phase!==c.phase||
       !ids(covers)||covers.some(v=>!gate.covers.includes(v)))stop('PLAN_BINDINGS_INVALID');
    if(c.phase!=='postdeploy')before.push(c.id);
    for(const key of covers)achieved.add(key);
  }
  if(jcsSha256(before)!==jcsSha256(s.checks)||doc.goal.obligations.some(x=>!achieved.has(x.id)))stop('PLAN_SCOPE_MISMATCH');
}
function materialize(doc:ReturnType<typeof registry>,run:WorkflowRun,s:Selection):Revision{
  const keys=doc.bound?'bundle,change,checks,goal,parent,planSha256,reason,revision,revisionSha256,schema':'change,checks,goal,parent,planSha256,reason,revision,schema';
  if(!s||s.schema!==(doc.bound?'forge-pb/selection/v2':'forge-pb/selection/v1')||Object.keys(s).sort().join(',')!==keys||
    s.change!==run.change_id||s.goal!==run.exit_predicate?.summary||!ids(s.checks)||typeof s.planSha256!=='string'||!hash.test(s.planSha256)||
    !Number.isSafeInteger(s.revision)||s.revision<1||s.revision>1024||typeof s.reason!=='string'||!s.reason.trim()||s.reason.length>1000||
    (s.revision===1?s.parent!==null:typeof s.parent!=='string'||!hash.test(s.parent)))stop('PLAN_SELECTION_INVALID');
  if(doc.bound)checkBundle(doc,run,s);
  const selected=s.checks.map(k=>doc.gates.get(k)??stop('PLAN_GATE_UNREGISTERED'));
  const covers=[...new Set(selected.flatMap(g=>g.covers))].sort();
  if(doc.required.some(x=>!covers.includes(x)))stop('PLAN_COVERAGE_LOST');
  const postdeploy=s.bundle?.plan.checks.filter(x=>x.phase==='postdeploy').map(x=>x.id);
  return {...(postdeploy?{postdeploy}:{}),run:run.run_id,selection:s,registry:doc.digest,covers,commands:[...new Set(selected.map(g=>g.command))]};
}
function directory(root:string,run:WorkflowRun,create=false){
  let dir=realpathSync.native(root);
  for(const part of ['changes',run.change_id,'evidence','plans']){
    const next=join(dir,part);
    if(create&&!existsSync(next))mkdirSync(next);
    if(!lstatSync(next).isDirectory()||realpathSync.native(next)!==next)stop('PLAN_PATH_INVALID');
    dir=next;
  }
  return dir;
}
export function activePlan(root:string,run:WorkflowRun){
  if(!run.plan_revision_sha256)return null;
  const dir=directory(root,run), doc=registry(root,run);
  let ptr:string|null=run.plan_revision_sha256, latest:Revision|null=null, child:Revision|null=null;
  while(ptr){
    if(!hash.test(ptr))stop('PLAN_DIGEST_INVALID');
    const file=join(dir,ptr+'.json');
    if(!existsSync(file)||!lstatSync(file).isFile()||realpathSync.native(file)!==file)stop('PLAN_ARCHIVE_MISSING');
    const data:Revision=JSON.parse(readFileSync(file,'utf8'));
    if(jcsSha256(data)!==ptr||jcsSha256(materialize(doc,run,data.selection))!==ptr)stop('PLAN_DIGEST_INVALID');
    if(child && (child.selection.revision!==data.selection.revision+1||
        (doc.bound?child.selection.bundle?.revision.parent!==data.selection.revisionSha256:data.covers.some(x=>!child!.covers.includes(x)))))stop('PLAN_CHAIN_INVALID');
    if(doc.bound&&data.selection.revision===1&&data.selection.bundle?.revision.parent!==null)stop('PLAN_CHAIN_INVALID');
    latest??=data;child=data;ptr=data.selection.parent;
  }
  return latest;
}
export function effectiveChecks(root:string,run?:WorkflowRun){
  const active=run?.plan_revision_sha256?activePlan(root,run):null;
  return [...new Set([...(run?.exit_predicate?.check_commands??[]),...(active?.commands??[])])];
}
export function revisePlan(root:string,run:WorkflowRun,request:unknown){
  if(!['SCOPING','SPEC_EVALUATING','SPEC_APPROVED','IMPLEMENTING','SELF_CHECKING'].includes(run.state)||run.execution_mode!=='overdrive')stop('PLAN_PHASE_CLOSED');
  const prior=activePlan(root,run);
  const next=materialize(registry(root,run),run,request as Selection);
  if (new Set([...run.exit_predicate!.check_commands,...next.commands]).size>8) stop('PLAN_CHECK_LIMIT');
  if(next.selection.parent!==(run.plan_revision_sha256??null)||next.selection.revision!==(prior?.selection.revision??0)+1)stop('PLAN_STALE');
  if(next.selection.bundle){
    if(prior?.postdeploy?.some(x=>!next.postdeploy?.includes(x)))stop('PLAN_POSTDEPLOY_DROPPED');
    if(next.selection.bundle.revision.parent!==(prior?.selection.revisionSha256??null))stop('PLAN_STALE');
  }else if(prior?.covers.some(x=>!next.covers.includes(x)))stop('PLAN_COVERAGE_LOST');
  if(run.last_failed_gate_id&&prior?.commands.some(x=>!next.commands.includes(x)))stop('PLAN_UNRESOLVED_FAILURE');
  const digest=jcsSha256(next);
  if(JSON.stringify(next).length>1000000)stop('PLAN_TOO_LARGE');
  const file=resolve(directory(root,run,true),digest+'.json');
  if(!existsSync(file))writeFileSync(file,JSON.stringify(next)+'\n',{flag:'wx'});
  const updated={...run,plan_revision_sha256:digest};
  activePlan(root,updated);
  return updated;
}
