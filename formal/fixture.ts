import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerHooks} from 'node:module';

// Read-only test visibility for module-private predicates; imports and function bodies
// are unchanged. Only this uniquely addressed instance gets the extra named exports.
export async function internals(relative:string, names:string[]) {
  const url=new URL(relative,import.meta.url);
  const source=readFileSync(url,'utf8')+'\nexport { '+names.join(', ')+' };\n';
  url.searchParams.set('formal',names.join(','));
  const hook=registerHooks({load(id,context,next) {
    if(id===url.href) return {format:'module-typescript',source,shortCircuit:true};
    return next(id,context);
  }});
  try {return await import(url.href);} finally {hook.deregister();}
}
export function scratch() {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'forge-formal-')));
  return {root,close:()=>rmSync(root,{recursive:true,force:true,maxRetries:5})};
}
export function git(root:string,args:string[],input?:string) {
  return execFileSync('git',args,{cwd:root,input,encoding:'utf8',stdio:['pipe','pipe','pipe'],env:{
    PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',GIT_CONFIG_COUNT:'1',
    GIT_CONFIG_KEY_0:'core.autocrlf',GIT_CONFIG_VALUE_0:'false',
    GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@localhost',GIT_COMMITTER_NAME:'Fixture',
    GIT_COMMITTER_EMAIL:'fixture@localhost',GIT_AUTHOR_DATE:'2026-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-01-01T00:00:00Z'
  }}).trim();
}
export function commitTree(root:string,tree:string,label:string,parent?:string) {
  return git(root,['commit-tree',tree,'-m',label,...(parent?['-p',parent]:[])]);
}
