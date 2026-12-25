import {search,done,type Step} from './search.ts';
import {runSandboxedCommand} from '../src/packs/support.ts';
import {validBrokerSocket} from '../src/packs/seatbelt-broker.ts';
import {evaluatePreToolHook} from '../src/security/hook-guard.ts';
import type {HostId} from '../src/contracts.ts';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {internals,scratch} from './fixture.ts';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {copyFileSync,realpathSync,mkdirSync} from 'node:fs';

// Bits 0..6 select read-only, isolated inputs, localhost, deny-loopback,
// model CLI access, workspace write target, additional read target.
function rights(options:number) {
  const read=1 | ((options&2)?0:2) | ((options&64)?4:0);
  const write=(!(options&1) && (options&32))?8:0;
  const net=(options&4) && !(options&8)?16:0;
  return read | write | net | ((options&16)?32:0);
}
export async function privileges() {
  type State={outer:number;effective:number;root:boolean};
  const roots=Array.from({length:128},(_,outer)=>({outer,effective:rights(outer),root:true}));
  const report=search<State>('SeatbeltPrivilegeLattice',roots,s=>{
    const edges:Step<State>[]=[];
    for(let child=0;child<128;child++) {
      // A model CLI session has no nested broker. Brokers refuse model CLI children.
      if((s.outer&16) || (child&16)) continue;
      const effective=s.effective & rights(child);
      edges.push({action:'nest '+child,to:{outer:s.outer,effective,root:false},
        violation:(effective & ~s.effective)?'ImmediateContainment':undefined});
    }
    if(!edges.length) edges.push(done(s));
    return edges;
  },s=>(s.effective & ~rights(s.outer))?'AncestorContainment':undefined);
  const cwd=mkdtempSync(join(tmpdir(),'forge-formal-policy-'));
  try {
    if(validBrokerSocket(cwd)) report.violations.BrokerSocketType=['ordinary fixture directory accepted as socket'];
    const control=process.platform==='win32'?[process.execPath,'-e','process.exit(0)']:['/usr/bin/true'];
    const r=await runSandboxedCommand(control,{cwd,readOnlyWorktree:true,isolatedInputs:true,requireOsSandbox:true});
    if(r.exitCode!==0) report.violations.KernelControl=['launch read-only control'];
    report.checks=2;
    const {validRequest}=await internals('../src/packs/seatbelt-broker.ts',['validRequest']);
    const {sandboxPrefix}=await internals('../src/packs/support.ts',['sandboxPrefix']);
    const root=realpathSync(cwd), extra=join(root,'extra'), scratch=join(root,'scratch');
    mkdirSync(extra);mkdirSync(scratch);
    const options=(n:number)=>({cwd:root,readOnlyWorktree:!!(n&1),isolatedInputs:!!(n&2),allowLocalhost:!!(n&4),
      denyLoopback:!!(n&8),allowModelCliAccess:!!(n&16),allowedWriteDir:(n&32)?root:scratch,allowedReadDirs:(n&64)?[extra]:[]});
    for(let outer=0;outer<128;outer++) {
      const parent=options(outer);
      type Scope={readLimit:string;writes:string[];denied:string[];masks:string[];localhost:boolean};
      const ancestors:Scope[]=[];
      if(process.platform==='darwin') sandboxPrefix(parent.readOnlyWorktree?scratch:parent.allowedWriteDir,scratch,parent,undefined,ancestors);
      for(let child=0;child<128;child++) {
        const opts=options(child), allowed=validRequest({argv:['/usr/bin/true'],opts,temp:scratch,path:'/usr/bin'});
        report.checks++;
        if(allowed===opts.allowModelCliAccess) report.violations.ModelCliAdmission=['outer '+outer,'child '+child];
        if(!allowed || parent.allowModelCliAccess || process.platform!=='darwin') continue;
        const profile:string=sandboxPrefix(opts.readOnlyWorktree?scratch:opts.allowedWriteDir,scratch,opts,
          {directory:scratch,firstSocket:join(scratch,'one'),socket:join(scratch,'two'),ancestors})[2];
        const [ancestor]=ancestors;
        const parentReads='(deny file-read-data (require-not '+ancestor.readLimit+'))';
        const pathRule=(p:string)=>'(subpath '+JSON.stringify(p)+')';
        const parentWrites='(deny file-write* (require-not (require-any '+ancestor.writes.map(pathRule).join(' ')+' (literal "/dev/null"))))';
        const network=profile.includes('(allow network-outbound (remote ip "localhost:*"))');
        const inherited=[parentReads,parentWrites,...ancestor.masks,...(ancestor.denied.length?
          ['(deny file-write* '+ancestor.denied.map(pathRule).join(' ')+')']:[])];
        report.checks++;
        if(!inherited.every(rule=>profile.split('\n').includes(rule)) || network!==(ancestor.localhost && opts.allowLocalhost && !opts.denyLoopback))
          report.violations.CompiledInheritance=['outer '+outer,'child '+child];
      }
    }
  } finally {rmSync(cwd,{recursive:true,force:true});}
  return report;
}
const hosts:HostId[]=['claude-code','codex','copilot','antigravity'];
const outcomes=['allow','policyDeny','daemonTimeout','childHang','malformedStdout','pipeFull'];
export function hooks() {
  type State={host:HostId;boundary:boolean;outcome:string;phase:string;danger:boolean;allow:boolean;grant:boolean;frame:boolean;exit:number};
  const roots:State[]=hosts.flatMap(host=>[false,true].flatMap(boundary=>outcomes.flatMap(outcome=>
    [false,true].map(danger=>({host,boundary,outcome,danger,phase:'request',allow:false,grant:false,frame:false,exit:-1})))));
  let checks=0;
  const report=search('HostHookFailClosed',roots,s=>{
    if(s.phase==='returned') return [done(s)];
    const allow=!s.danger && s.outcome==='allow', frame=s.outcome!=='pipeFull';
    const exit=frame && (allow || s.host==='antigravity')?0:2;
    const next={...s,phase:'returned',allow,frame,exit,grant:s.boundary || !['antigravity','copilot'].includes(s.host)};
    let violation;
    if(['allow','policyDeny'].includes(s.outcome)) {
      // Policy-only calls. No command from a hook payload is executed.
      const name=allow?'Read':'Bash', args=allow?{file_path:'fixture.txt'}:{command:'git push --force origin main'};
      const payload=s.host==='antigravity'?{toolCall:{name,args}}:s.host==='copilot'?{toolName:name,toolArgs:args}:
        {tool_name:name,tool_input:args,...(s.host==='codex'?{client:'codex'}:{})};
      const r=evaluatePreToolHook(JSON.stringify(payload),{forceHost:s.host,env:{}});
      checks++;
      if(r.allowed!==allow || r.exitCode!==exit || (s.host==='antigravity' &&
        (!/^[\x20-\x7e]+\n$/.test(r.stdout) || Buffer.byteLength(r.stdout)>512 ||
        JSON.parse(r.stdout).decision!==(allow?'allow':'deny')))) violation='HookPolicyOrEnvelope';
    }
    return [{action:'resolve '+s.outcome,to:next,violation}];
  },s=>s.phase==='returned' && ((s.allow && s.danger) || (s.host==='antigravity' && s.exit===0 && !s.frame) ||
    (s.grant && !s.boundary && ['antigravity','copilot'].includes(s.host)))?'UnsafeResult':undefined);
  const fixture=scratch();
  try {
    if(process.platform==='win32') {
      const hook=join(fixture.root,'forge-hook.mjs');
      copyFileSync(new URL('../bin/forge-hook.mjs',import.meta.url),hook);
      // A detached Node launcher must emit the host's deny envelope even when its imports fail.
      for(const host of hosts) {
        const result=spawnSync(process.execPath,[hook,'--host',host],{cwd:fixture.root,input:'{}',encoding:'utf8',timeout:10000});
        if(result.error) throw result.error;
        const payload=JSON.parse(result.stdout);
        const decision=payload.decision ?? payload.permissionDecision ?? payload.hookSpecificOutput?.permissionDecision;
        if(result.status!==(host==='antigravity'?0:2) || decision!=='deny' ||
           !/^[\x20-\x7e]+\n$/.test(result.stdout) || Buffer.byteLength(result.stdout)>512)
          report.violations.NodeOutput=[host,'missing imports'];
        checks++;
      }
      report.checks=checks;
      return report;
    }
    const bin=join(fixture.root,'envelope');
    execFileSync('cc',[fileURLToPath(new URL('./hook-envelope.c',import.meta.url)),'-o',bin]);
    for(const host of hosts) for(const reason of ['fail','timeout','error','expiredWrite']) {
      const result=spawnSync(bin,[host,reason],{encoding:'utf8',timeout:2000});
      if(result.error) throw result.error;
      // Antigravity reads a denial only from exit 0, so it gets one even after the deadline. The other hosts read exit 2.
      const writable=reason!=='expiredWrite' || host==='antigravity';
      const payload=writable?JSON.parse(result.stdout):undefined;
      const decision=payload?.decision ?? payload?.permissionDecision ?? payload?.hookSpecificOutput?.permissionDecision;
      if(result.status!==(host==='antigravity' && writable?0:2) ||
          (writable?decision!=='deny' || !/^[\x20-\x7e]+\n$/.test(result.stdout) || Buffer.byteLength(result.stdout)>512:result.stdout!==''))
        report.violations.NativeOutput=['host '+host,reason];
      checks++;
    }
    for(const [input,valid] of [['{"decision":"allow"}',true],['{"decision":"deny","reason":"fixture"}\n',true],
      ['',false],['unfinished',false],['{"decision":"deny","reason":"日本語"}',false],[' '.repeat(16384),false]] as const) {
      const result=spawnSync(bin,['antigravity','frame'],{input,timeout:2000});
      if(result.error) throw result.error;
      if(result.status!==(valid?0:2)) report.violations.NativeFrame=['validate '+input.slice(0,40)];
      checks++;
    }
  } finally {fixture.close();}
  report.checks=checks;
  return report;
}
