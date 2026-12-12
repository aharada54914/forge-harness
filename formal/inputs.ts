import {closeSync,existsSync,fstatSync,mkdirSync,mkdtempSync,readFileSync,symlinkSync,statSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join,relative,sep} from 'node:path';
import {computeInputContentDigests,seatbeltInputMask} from '../src/ledger/worktree-digest.ts';
import {runSandboxedCommand} from '../src/packs/support.ts';
import {inVerificationCopy} from '../src/ledger/quality-evidence.ts';
import {commitTree,git,internals,scratch} from './fixture.ts';
import {search,done} from './search.ts';

const files:[string,boolean][]=[
  ['tracked',true],['untracked',true],['.git/formal-sample',false],['nested/.git/sample',false],
  ['.DS_Store',false],['sub/.env.example',false],['.forge/bin/tool',false],['.forge/cache/n',false],
  ['.forge/run/n',false],['.forge/staged-plugins/n',false],['.forge/evidence/receipt',false],
  ['changes/CHG-001/state.json',false],['changes/CHG-001/runtime',true],
  ['node_modules/lib/file',true],['node_modules/.cache/file',true],['link-relative',true],['link-absolute',true],
];
export async function inputs() {
  const tmp=scratch();
  try {
    const root=join(tmp.root,'repo');
    mkdirSync(root);git(root,['init','-q','-b','main']);
    for(const [path] of files.filter(([p])=>!p.startsWith('link-'))) {
      mkdirSync(dirname(join(root,path)),{recursive:true});writeFileSync(join(root,path),'sample');
    }
    git(root,['add','tracked']);
    const head=commitTree(root,git(root,['write-tree']),'fixture');git(root,['update-ref','HEAD',head]);
    const windows=process.platform==='win32';
    const link=(name:string)=>{
      if(windows) symlinkSync(join(root,'linked'),join(root,name),'junction');
      else symlinkSync(name==='link-relative'?'tracked':join(root,'tracked'),join(root,name));
    };
    if(windows) {
      mkdirSync(join(root,'linked'));
      writeFileSync(join(root,'linked','tracked'),'sample');
    }
    link('link-relative');link('link-absolute');
    const {linuxInputMasks,sandboxPrefix}=await internals('../src/packs/support.ts',['linuxInputMasks','sandboxPrefix']);
    const mask=seatbeltInputMask(root).match(/#"\/([^"]+)"/)?.[1];
    if(!mask) throw Error('Unrecognized Seatbelt mask');
    const seatbelt=new RegExp('^'+mask);
    const masks=join(tmp.root,'masks'); mkdirSync(masks);
    const bindings:Map<string,string>=windows?new Map():linuxInputMasks([root],masks,[root]);
    const masked=[...bindings.keys()].map(path=>relative(root,path));
    const paths=files.map(([p])=>windows && p.startsWith('link-')?join(p,'tracked'):p);
    const copied=await inVerificationCopy(root,head,async cwd=>paths.map(p=>existsSync(join(cwd,p)) && readFileSync(join(cwd,p),'utf8')==='sample'));
    let visible:boolean[]=[];
    if(windows) {
      const probe="const fs=require('node:fs');console.log(JSON.stringify(JSON.parse(process.argv[1]).map(p=>{"+
        "try{return fs.readFileSync(p,'utf8')==='sample'}catch(e){if(!['ENOENT','EACCES','EPERM'].includes(e.code))throw e;return false}})))";
      const trial=await runSandboxedCommand([process.execPath,'-e',probe,JSON.stringify(paths)],
        {cwd:root,readOnlyWorktree:true,isolatedInputs:true,requireOsSandbox:true});
      if(trial.exitCode!==0) throw Error(trial.stderr);
      visible=JSON.parse(trial.stdout);
    }
    const results=files.map(([p,expected],i)=>{
      const file=join(root,p), before=JSON.stringify(computeInputContentDigests(root));
      // A link entry binds its destination. Remove just the alias to measure its own membership.
      if(p.startsWith('link-')) unlinkSync(file);else writeFileSync(file,'different bytes');
      const hashed=before!==JSON.stringify(computeInputContentDigests(root));
      if(p.startsWith('link-')) link(p);else writeFileSync(file,'sample');
      // MXC masks reparse points even when the verified private copy can safely relocate them.
      const isolated=windows?visible[i]===(expected && !p.startsWith('link-')):masked.some(m=>p===m || p.startsWith(m+sep))!==expected;
      return {p,expected,hashed,copied:copied[i],seatbelt:!seatbelt.test(p),isolated};
    });
    const external=join(tmp.root,'outside');
    if(windows) {mkdirSync(external);symlinkSync(external,join(root,'link-external'),'junction');}
    else {writeFileSync(external,'sample');symlinkSync(external,join(root,'link-external'));}
    let digestError='',copyError='';
    try {computeInputContentDigests(root);} catch(e) {digestError=String((e as {code?:string}).code);}
    try {await inVerificationCopy(root,head,async()=>true);} catch(e) {copyError=String((e as {code?:string}).code);}
    const roots=results.map(r=>({path:r.p,checked:false})).concat([{path:'link-external',checked:false}]);
    const report=search('InputScopeEquivalence',roots,s=>{
      if(s.checked) return [done(s)];
      const r=results.find(r=>r.p===s.path);
      const valid=r?r.isolated && [r.hashed,r.copied,r.seatbelt].every(x=>x===r.expected):
        digestError==='EXTERNAL_WORKTREE_SYMLINK' && copyError===digestError;
      return [{action:r?'compare original input bytes':'reject external input',to:{...s,checked:true},violation:valid?undefined:'InputScope'}];
    });
    for (const [path,source] of bindings) {
      const envFile=path.split(sep).at(-1)!.startsWith('.env') && statSync(path).isFile();
      const valid=envFile ? source==='/dev/null' : (statSync(source).mode & 0o777)===0 &&
        statSync(source).isDirectory()===statSync(path).isDirectory();
      if (!valid) report.violations.BwrapPathReadability=['mask '+relative(root,path)];
    }
    report.checks=4*files.length+3;
    if (process.platform==='linux') {
      // /etc/hosts is visible through the implicit / bind. Private /tmp is hidden
      // except for directories explicitly mounted back into the namespace.
      const broker=join(tmp.root,'broker'), socket=join(broker,'sock');
      const hidden=join(tmp.root,'hidden'), missing=join(root,'missing');
      const file=join(masks,'file'), dir=join(masks,'dir');
      for (const [target,expected,source] of [['/etc/hosts','bound',file],[hidden,'hidden',file],[missing,'refused',file],
        [join(root,'link-relative'),'refused',file],[join(root,'sub'),'refused',file],[join(root,'tracked'),'refused',dir]]) {
        const parent={denied:[],linux:{reads:['/'], files:[], protectedRoots:[], isolated:false, masks:new Map([[target,source]])}};
        const context={directory:broker,firstSocket:socket,socket,ancestors:[parent]};
        const childMasks=mkdtempSync(join(tmp.root,'child-masks-')), fds:number[]=[], checks:string[]=[];
        let actual;
        try {
          const args:string[]=sandboxPrefix(root,root,{cwd:root},context,[],undefined,childMasks,fds,checks);
          const pinned=(fd:string)=>fstatSync(fds[Number(fd)-3]!).ino===statSync(source).ino;
          const bound=args.some((arg,i)=>arg==='--ro-bind-fd' && pinned(args[i+1]!) && args[i+2]===target);
          actual=bound && checks.some(check=>check.endsWith(':'+target))?'bound':'hidden';
        } catch(error) {
          if ((error as {code?:string}).code!=='SANDBOX_UNAVAILABLE') throw error;
          actual='refused';
        } finally {
          fds.forEach(closeSync);
          rmdirSync(join(childMasks,'dir'));
        }
        report.checks++;
        if(actual!==expected) report.violations.InheritedMask=[target,expected,actual];
      }
    }
    return report;
  } finally {
    const mask=join(tmp.root,'masks','dir');
    if (existsSync(mask)) rmdirSync(mask);
    tmp.close();
  }
}
