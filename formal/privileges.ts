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
const outcomes=['allow','policyWarning','unknown','daemonTimeout','childHang','malformedStdout','pipeFull'];
const envelope=(host:HostId)=>host==='antigravity'?'{"decision":"allow"}\n':'';
export function hooks() {
  type State={host:HostId;boundary:boolean;outcome:string;phase:string;danger:boolean;warn:boolean;grant:boolean;frame:boolean;exit:number};
  const roots:State[]=hosts.flatMap(host=>[false,true].flatMap(boundary=>outcomes.flatMap(outcome=>
    [false,true].map(danger=>({host,boundary,outcome,danger,phase:'request',warn:false,grant:false,frame:false,exit:-1})))));
  let checks=0;
  const report=search('HostHookAdvisory',roots,s=>{
    if(s.phase==='returned') return [done(s)];
    const warn=s.danger || s.outcome!=='allow', frame=s.outcome!=='pipeFull';
    const next={...s,phase:'returned',warn,frame,exit:0,grant:s.boundary || !['antigravity','copilot'].includes(s.host)};
    let violation;
    if(['allow','policyWarning','unknown'].includes(s.outcome)) {
      // Policy-only calls. No command from a hook payload is executed.
      const name=warn?'Bash':'Read', args=warn?{command:'git push --force origin main'}:{file_path:'fixture.txt'};
      const payload=s.host==='antigravity'?{toolCall:{name,args}}:s.host==='copilot'?{toolName:name,toolArgs:args}:
        {tool_name:name,tool_input:args,...(s.host==='codex'?{client:'codex'}:{})};
      const unknown=s.outcome==='unknown';
      const r=evaluatePreToolHook(unknown?'{}':JSON.stringify(payload),{forceHost:s.host,env:{}});
      const code=unknown?'HOOK_UNINSPECTED':warn?'IRREVERSIBLE_BOUNDARY_PAUSE':undefined;
      checks++;
      if(!r.allowed || r.exitCode!==0 || r.stdout!==envelope(s.host) || r.code!==code ||
        r.stderr!==(code?'forge warning: '+code+'\n':'')) violation='HookPolicyOrEnvelope';
    }
    return [{action:'resolve '+s.outcome,to:next,violation}];
  },s=>s.phase==='returned' && (s.exit!==0 || s.warn!==(s.danger || s.outcome!=='allow') ||
    s.frame!==(s.outcome!=='pipeFull') || (s.grant && !s.boundary && ['antigravity','copilot'].includes(s.host)))?'UnsafeResult':undefined);
  const fixture=scratch();
  try {
    if(process.platform==='win32') {
      const hook=join(fixture.root,'forge-hook.mjs');
      copyFileSync(new URL('../bin/forge-hook.mjs',import.meta.url),hook);
      for(const host of hosts) {
        const result=spawnSync(process.execPath,[hook,'--host',host],{cwd:fixture.root,input:'{}',encoding:'utf8',timeout:10000});
        if(result.error) throw result.error;
        if(result.status!==0 || result.stdout!==envelope(host) || result.stderr!=='forge warning: hook_fallback_error\n')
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
      const code=reason==='expiredWrite'?'hook_timeout':reason==='timeout'?'hook_fallback_timeout':'hook_fallback_error';
      if(result.status!==0 || result.stdout!==envelope(host) || result.stderr!=='forge warning: '+code+'\n')
        report.violations.NativeOutput=['host '+host,reason];
      checks++;
    }
    for(const [input,valid] of [['{"decision":"allow"}',true],['{"decision":"deny","reason":"fixture"}\n',false],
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
