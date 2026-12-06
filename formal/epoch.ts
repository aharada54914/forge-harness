import {mkdtempSync,rmSync,readFileSync,unlinkSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {acquireLock,initChangeLedger,writeStateAtomic,readState,repairProjectionUnderLock} from '../src/ledger/epoch-store.ts';
import {jcsSha256} from '../src/pure/jcs.ts';
import {search,done,type Step} from './search.ts';

type State={slots:string; lease:string; expired:boolean; phase:string; projection:number; seq:number; stagedA:number; stagedB:number};
const MAX_LEASES=5;
const lastCommit=(slots:string)=>Math.max(slots.lastIndexOf('A'),slots.lastIndexOf('B'))+1;
export function epoch() {
  const initial:State={slots:'',lease:'',expired:false,phase:'idle',projection:0,seq:0,stagedA:0,stagedB:0};
  const report=search('FencedEpochProtocol',[initial],s=>{
    const edges:Step<State>[]=[];
    function edge(action:string,patch:Partial<State>,rule?:string) {
      const to={...s,...patch};
      const violation=!to.slots.startsWith(s.slots) || lastCommit(to.slots)<lastCommit(s.slots)?'MonotonicRecovery':rule;
      edges.push({action,to,violation});
    }
    // token.seq is the high-water mark of issued lease tokens; an acquisition reserves max(seq, slots)+1.
    if(!s.lease && s.slots.length<3 && s.seq<MAX_LEASES) for(const w of ['A','B']) {
      const key=w==='A'?'stagedA':'stagedB';
      const token=Math.max(s.seq,s.slots.length)+1;
      if(!s[key]) edge('acquire '+w+' -> token '+token,{lease:w,phase:'held',seq:token},
        token<=s.seq || token<=s.slots.length?'UniqueAcquisitionToken':undefined);
    }
    for(const w of ['A','B']) {
      const key=w==='A'?'stagedA':'stagedB';
      if(s[key] && s.lease!==w) edge('reject stale publication '+w,{[key]:0},s[key]>s.slots.length?'MissingEvictionFence':undefined);
    }
    const stage=s.lease==='A'?'stagedA':'stagedB';
    if(s.lease && !s.expired) edge('expire',{expired:true});
    if(s.expired && s.slots.length<3) edge('evict',{lease:'',phase:'idle',slots:s.slots+'X',expired:false});
    if(s.phase==='held' && !s.expired) edge('stageEpoch',{phase:'staged',[stage]:s.slots.length+1});
    if(s.phase==='staged') {
      edge('crashBeforeLink',{phase:'crashed',expired:true,[stage]:0});
      if(!s.expired && s.slots.length<3) edge('linkEpoch '+s.lease,{slots:s.slots+s.lease,phase:'linked',[stage]:0});
    }
    if(s.phase==='linked') {
      edge('crashAfterLink',{phase:'crashed',expired:true,[stage]:0});
      if(!s.expired) edge('writeState',{phase:'idle',lease:'',projection:lastCommit(s.slots)});
    }
    if(s.phase==='held') edge('release '+s.lease,{phase:'idle',lease:'',expired:false});
    if(!s.lease && s.projection<lastCommit(s.slots)) edge('recover',{projection:lastCommit(s.slots)});
    if((s.slots.length===3 || s.seq===MAX_LEASES) && !edges.length) edges.push(done(s));
    return edges;
  },s=>s.projection>lastCommit(s.slots)?'ProjectionAheadOfLog':undefined);
  const root=mkdtempSync(join(tmpdir(),'forge-formal-epoch-')), id='CHG-001', leases='CHG-002';
  try {
    // Replay acquire A, release A, acquire B (another process) against the real lease store.
    const owner=join(root,'changes',leases,'state.lock','owner.json');
    function claim() {
      const lock=acquireLock(root,leases);
      try {return JSON.parse(readFileSync(owner,'utf8'));} finally {lock.release();}
    }
    const a=claim();
    const moduleUrl=new URL('../src/ledger/epoch-store.ts',import.meta.url).href;
    const child="import {acquireLock} from "+JSON.stringify(moduleUrl)+";import {readFileSync} from 'node:fs';"+
      "const lock=acquireLock(process.argv[1],'"+leases+"');try{process.stdout.write(readFileSync(process.argv[2]));}finally{lock.release();}";
    const b=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',child,root,owner],{encoding:'utf8'}));
    if(a.nonce===b.nonce || a.pid===b.pid) throw Error('Lease replay did not observe two distinct acquisitions');
    if(!(b.fencing_token>a.fencing_token) || a.next_epoch!==1 || b.next_epoch!==1) {
      report.violations.UniqueAcquisitionToken=['Init','acquire A -> token '+a.fencing_token,'release A','acquire B -> token '+b.fencing_token];
    }
    const first=initChangeLedger(root,{schema:'forge-workflow-ledger/v1',change_id:id,run_id:'run-model',state:'SCOPING',
      execution_mode:'overdrive',risk_tier:'tier-0',change_kind:'feature',git_base_sha:'1'.repeat(40),feature:'formal',
      fencing_token:1,coverage_complete:false,open_questions_count:0,history:[{from:'INIT',to:'SCOPING',timestamp:'2026-01-01T00:00:00Z',actor:'kernel',git_sha:'1'.repeat(40)}]});
    const second=writeStateAtomic(root,id,r=>({...r,open_questions_count:1}));
    const slot=(n:number)=>JSON.parse(readFileSync(join(root,'changes',id,'.epochs','epoch-'+String(n).padStart(20,'0')+'.json'),'utf8'));
    const s1=slot(1), s2=slot(2);
    if(first.fencing_token!==1 || second.fencing_token!==2 || s2.base_fencing_token!==1 ||
      s2.prev_state_sha256!==jcsSha256(s1.state) || s2.prev_runtime_sha256!==jcsSha256(s1.runtime)) {
      report.violations.CommittedChain=['initChangeLedger','writeStateAtomic'];
    }
    if(s1.prev_epoch_sha256!==null || s2.prev_epoch_sha256!==jcsSha256(s1)) {
      report.violations.WholeEpochHash=['commit epoch 1','commit epoch 2','inspect epoch 2 predecessor digest'];
    }
    unlinkSync(join(root,'changes',id,'state.json'));
    if(readState(root,id).fencing_token!==2 || repairProjectionUnderLock(root,id).fencing_token!==2)
      report.violations.ProjectionRecovery=['commit #2','lose projection','recover'];
    report.checks=4;
    return report;
  } finally {rmSync(root,{recursive:true,force:true});}
}
