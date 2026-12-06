import {existsSync,mkdirSync,readFileSync,symlinkSync,statSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join,relative,sep} from 'node:path';
import {computeInputContentDigests,seatbeltInputMask} from '../src/ledger/worktree-digest.ts';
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
    symlinkSync('tracked',join(root,'link-relative'));symlinkSync(join(root,'tracked'),join(root,'link-absolute'));
    const {linuxInputMasks}=await internals('../src/packs/support.ts',['linuxInputMasks']);
    const mask=seatbeltInputMask(root).match(/#"\/([^"]+)"/)?.[1];
    if(!mask) throw Error('Unrecognized Seatbelt mask');
    const seatbelt=new RegExp('^'+mask);
    const masks=join(tmp.root,'masks'); mkdirSync(masks);
    const args:string[]=linuxInputMasks([root],masks,[root]), masked:string[]=[];
    for(let i=0;i<args.length;i+=3) masked.push(relative(root,args[i+2]));
    const copied=await inVerificationCopy(root,head,async cwd=>files.map(([p])=>existsSync(join(cwd,p)) && readFileSync(join(cwd,p),'utf8')==='sample'));
    const results=files.map(([p,expected],i)=>{
      const file=join(root,p), before=JSON.stringify(computeInputContentDigests(root));
      // A link entry binds its destination. Remove just the alias to measure its own membership.
      if(p.startsWith('link-')) unlinkSync(file);else writeFileSync(file,'different bytes');
      const hashed=before!==JSON.stringify(computeInputContentDigests(root));
      if(p.startsWith('link-')) symlinkSync(p==='link-relative'?'tracked':join(root,'tracked'),file);else writeFileSync(file,'sample');
      return {p,expected,hashed,copied:copied[i],seatbelt:!seatbelt.test(p),bwrap:!masked.some(m=>p===m || p.startsWith(m+sep))};
    });
    const external=join(tmp.root,'outside');writeFileSync(external,'sample');symlinkSync(external,join(root,'link-external'));
    let digestError='',copyError='';
    try {computeInputContentDigests(root);} catch(e) {digestError=String((e as {code?:string}).code);}
    try {await inVerificationCopy(root,head,async()=>true);} catch(e) {copyError=String((e as {code?:string}).code);}
    const roots=results.map(r=>({path:r.p,checked:false})).concat([{path:'link-external',checked:false}]);
    const report=search('InputScopeEquivalence',roots,s=>{
      if(s.checked) return [done(s)];
      const r=results.find(r=>r.p===s.path);
      const valid=r?[r.hashed,r.copied,r.seatbelt,r.bwrap].every(x=>x===r.expected):
        digestError==='EXTERNAL_WORKTREE_SYMLINK' && copyError===digestError;
      return [{action:r?'compare original input bytes':'reject external input',to:{...s,checked:true},violation:valid?undefined:'InputScope'}];
    });
    for (let i=0; i<args.length; i+=3) {
      const source=args[i+1], path=args[i+2];
      const envFile=path.split(sep).at(-1)!.startsWith('.env') && statSync(path).isFile();
      const valid=envFile ? source==='/dev/null' : (statSync(source).mode & 0o777)===0 &&
        statSync(source).isDirectory()===statSync(path).isDirectory();
      if (!valid) report.violations.BwrapPathReadability=['mask '+relative(root,path)];
    }
    report.checks=4*files.length+3;
    return report;
  } finally {
    const mask=join(tmp.root,'masks','dir');
    if (existsSync(mask)) rmdirSync(mask);
    tmp.close();
  }
}
