import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {requireIndependentEvaluations} from '../src/ledger/quality-evidence.ts';
import {sha256Hex} from '../src/pure/jcs.ts';
import {scratch} from './fixture.ts';
import type {WorkflowRun, WorkflowState} from '../src/contracts.ts';
import {evaluateTransition} from '../src/pure/transitions.ts';
import {search,done,type Step} from './search.ts';

// Normative graph. Deliberately independent of ALLOWED_WORKFLOW_TRANSITIONS.
export const graph = {
  INIT:['SCOPING','HOTFIX_EXPEDITED'], SCOPING:['SPEC_EVALUATING','SPEC_APPROVED','BLOCKED','FAILED'],
  SPEC_EVALUATING:['SPEC_APPROVED','SCOPING','BLOCKED','FAILED'], SPEC_APPROVED:['IMPLEMENTING','BLOCKED'],
  IMPLEMENTING:['SELF_CHECKING','BLOCKED','FAILED'], SELF_CHECKING:['EVALUATING','READY_TO_SHIP','IMPLEMENTING','BLOCKED','FAILED','UNKNOWN'],
  EVALUATING:['READY_TO_SHIP','IMPLEMENTING','BLOCKED','FAILED'], READY_TO_SHIP:['DELIVERED','IMPLEMENTING','BLOCKED'],
  HOTFIX_EXPEDITED:['RECONCILING','BLOCKED','FAILED','UNKNOWN'], RECONCILING:['RECONCILED','BLOCKED','FAILED'],
  UNKNOWN:['SELF_CHECKING','RECONCILING','BLOCKED','FAILED'], BLOCKED:['SCOPING','SELF_CHECKING','RECONCILING','FAILED'],
  FAILED:['SCOPING'],DELIVERED:[],RECONCILED:[]
} satisfies Record<WorkflowState,WorkflowState[]>;
const states = Object.keys(graph) as WorkflowState[];
const protectedStates = ['SPEC_APPROVED','IMPLEMENTING','SELF_CHECKING','EVALUATING','READY_TO_SHIP','DELIVERED','RECONCILING','RECONCILED'];
const sha='1'.repeat(40), now='2026-01-01T00:00:00Z';
type Case = {tier:WorkflowRun['risk_tier']; mode:WorkflowRun['execution_mode']; independent:boolean;
  authority:boolean; door:boolean; failures:number; drift:boolean; calibration:string; hotfix:boolean};
function issues(from:WorkflowState,to:WorkflowState) {
  return (to==='SPEC_APPROVED' && ['SCOPING','SPEC_EVALUATING'].includes(from)) ||
    (to==='RECONCILING' && ['BLOCKED','HOTFIX_EXPEDITED'].includes(from)) || (from==='BLOCKED' && to==='SELF_CHECKING');
}
function permitted(from:WorkflowState,to:WorkflowState,c:Case) {
  if (!(graph[from] as WorkflowState[]).includes(to)) return false;
  if (c.door && to==='DELIVERED') return false;
  if (c.hotfix && from==='INIT' && to!=='HOTFIX_EXPEDITED') return false;
  if (['HOTFIX_EXPEDITED','RECONCILING','RECONCILED'].includes(to) && !c.hotfix) return false;
  if (c.tier!=='tier-0' && ((from==='SCOPING' && to==='SPEC_APPROVED') || (from==='SELF_CHECKING' && to==='READY_TO_SHIP'))) return false;
  if (to==='IMPLEMENTING' && ['SELF_CHECKING','EVALUATING'].includes(from) && c.failures>=2) return false;
  const needs=c.mode==='governed' && c.tier==='tier-0' ? ['RECONCILED','RECONCILING','DELIVERED'] : protectedStates;
  return !needs.includes(to) || c.authority || (c.mode==='overdrive' && issues(from,to));
}
function run(c:Case,state:WorkflowState):WorkflowRun {
  return {schema:'forge-workflow-ledger/v1',run_id:'run-model',change_id:'CHG-001',fencing_token:1,state,
    change_kind:c.hotfix?'hotfix':'feature',hotfix_justification:'repair',execution_mode:c.mode,risk_tier:c.tier,
    coverage_complete:true,open_questions_count:0,history:[],exit_predicate:{summary:'suite passes',check_commands:['test']},
    ...(c.authority ? {approval:{mechanism:'github-pr-review',verified:true,approver:'alice',approved_at:now,target_sha:sha},
      autonomy_grant:{mode:'overdrive',granted_by_invocation:true,irreversible_boundary:'pause-at-apply',head_sha:sha,granted_at:now}} as const : {}),
    consecutive_same_gate_failures:c.failures};
}
export function workflow() {
  const cases:Case[]=[];
  for(const tier of ['tier-0','tier-1','tier-2'] as const) for(const mode of ['overdrive','governed'] as const)
    for(const independent of [false,true]) for(const authority of [false,true]) for(const door of [false,true])
      for(const failures of [0,1,2]) for(const drift of [false,true]) for(const calibration of ['fresh','stale','missing'])
        for(const hotfix of tier==='tier-2'?[false,true]:[false]) cases.push({tier,mode,independent,authority,door,failures,drift,calibration,hotfix});
  type State={i:number; phase:WorkflowState};
  const mismatch=new Map<string,string>();
  let checks=0;
  for(const [i,c] of cases.entries()) for(const from of states) {
    const before=run(c,from);
    for(const to of states) {
      const fresh=c.mode==='overdrive' && issues(from,to);
      const result=evaluateTransition(before,to,{actor:'model',gitSha:sha,evidenceSha256:'a'.repeat(64),now,
        issueFreshGrant:fresh,crossesIrreversibleDoor:c.door && to==='DELIVERED'});
      checks++;
      if (result.ok!==permitted(from,to,c) || (result.ok && (result.next.state!==to ||
          (to==='BLOCKED' && result.next.autonomy_grant!==undefined) ||
          (fresh && result.next.autonomy_grant?.head_sha!==sha)))) mismatch.set(i+' '+from+' '+to,JSON.stringify(c));
    }
  }
  const caseIds=new Map(cases.map((c,i)=>[JSON.stringify(c),i]));
  const initial=cases.map((_,i):State=>({i,phase:'INIT'}));
  const report=search('OverdriveWorkflow',initial,s=>{
    const c=cases[s.i];
    if (['DELIVERED','RECONCILED'].includes(s.phase)) return [done(s)];
    const edges:Step<State>[]=[];
    for(const to of graph[s.phase]) {
      if (!permitted(s.phase,to,c)) continue;
      if (to==='DELIVERED' && (!c.independent || c.drift || c.calibration!=='fresh')) continue;
      const authority=to==='BLOCKED'?false:c.authority || (c.mode==='overdrive' && issues(s.phase,to));
      const i=caseIds.get(JSON.stringify({...c,authority}))!;
      edges.push({action:to,to:{i,phase:to}});
    }
    // Human approval, correcting drift, rechecking and a reversible invocation are environment actions.
    for(const [key,value] of Object.entries({authority:true,door:false,failures:0,independent:true,drift:false,calibration:'fresh'})) {
      const i=caseIds.get(JSON.stringify({...c,[key]:value}))!;
      if(i!==s.i) edges.push({action:'restore '+key,to:{i,phase:s.phase}});
    }
    return edges;
  },s=>{const c=cases[s.i];return s.phase==='DELIVERED' && (c.door || c.drift || !c.independent || c.calibration!=='fresh')?'DeliverySoundness':undefined});
  const temp=scratch();
  try {
    const dir=join(temp.root,'changes','CHG-001','evidence');
    mkdirSync(dir,{recursive:true});
    const archive=(value:unknown)=>{
      const bytes=JSON.stringify(value), hash=sha256Hex(bytes);
      writeFileSync(join(dir,hash+'.json'),bytes);
      return hash;
    };
    for(const archived of ['INDEPENDENT','DEGRADED_SINGLE_VENDOR']) for(const latest of ['INDEPENDENT','DEGRADED_SINGLE_VENDOR']) {
      const r=run(cases[0],'READY_TO_SHIP');
      const proof=archive({gate_receipts:{'eval-gate':archive({independence:archived})}});
      r.history=[{from:'EVALUATING',to:'READY_TO_SHIP',timestamp:now,actor:'model',git_sha:sha,evidence_sha256:proof}];
      writeFileSync(join(dir,'eval-gate.json'),JSON.stringify({independence:latest}));
      let allowed=true;
      try { requireIndependentEvaluations(temp.root,r); } catch(error) {
        if((error as {code?:string}).code!=='EVALUATOR_NOT_INDEPENDENT') throw error;
        allowed=false;
      }
      if(allowed!==(archived==='INDEPENDENT' && latest==='INDEPENDENT'))
        report.violations.IndependentReviews=['archive '+archived,'current '+latest,'check delivery evidence'];
      checks++;
    }
  } finally {temp.close();}
  report.checks=checks;
  for(const [edge,context] of mismatch) {report.violations.PureTransition=['Given '+context,edge];break;}
  return report;
}
