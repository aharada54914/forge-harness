#!/usr/bin/env node
import {parseArgs} from 'node:util'
import {readFileSync} from 'node:fs'
import {inspect,assess,route,plan,revise,execute,validate,json,resolveComponents} from '../src/index.mjs'
import {generate,local} from '../src/workspace.mjs'
import {selection} from '../src/bridge.mjs'
const cli=parseArgs
const pkg=name=>JSON.parse(readFileSync(new URL('../examples/'+name+'.json',import.meta.url),'utf8'))
const root=process.cwd()
async function main(){
  const [cmd,...args]=process.argv.slice(2)
  if(!cmd||cmd==='--help'||cmd==='help')return {usage:[
    'inspect','route --goal TEXT [--path FILE]... [--book NAME]... [--design] [--independent REASON]',
    'skill draft|refresh --app ID [--path FILE]... [--write]',
    'plan --input REQUEST.json','revise --input REQUEST.json','bridge --input REQUEST.json',
    'assess BOOK --input OBSERVATION.json','validate TYPE --input FILE.json','components ID...','demo']}
  const options={input:{type:'string'},app:{type:'string'},write:{type:'boolean'},goal:{type:'string'},path:{type:'string',multiple:true},book:{type:'string',multiple:true},design:{type:'boolean'},independent:{type:'string'}}
  const {values:v,positionals:a}=cli({args,options,allowPositionals:true,strict:true})
  const allowed={inspect:[],demo:[],components:[],skill:['app','write','path'],route:['goal','path','book','design','independent'],plan:['input'],revise:['input'],bridge:['input'],assess:['input'],validate:['input']}
  if(!Object.hasOwn(allowed,cmd)||Object.keys(v).some(k=>!allowed[cmd].includes(k))||(cmd!=='components'&&a.length!==(['skill','assess','validate'].includes(cmd)?1:0)))throw Error('USAGE')
  const read=()=>local(root,v.input)
  switch(cmd){
    case 'inspect':return inspect(root)
    case 'route':return route({goal:v.goal,paths:v.path,books:v.book,independent:v.independent,mode:v.design?'design':'change'})
    case 'components':return {components:resolveComponents(a)}
    case 'skill':
      if(!['draft','refresh'].includes(a[0]))throw Error('INVALID_ACTION')
      return generate(root,v.app,{refresh:a[0]==='refresh',write:v.write,paths:v.path})
    case 'plan':return plan(read())
    case 'revise':return revise(read())
    case 'bridge':return selection(read())
    case 'assess':return assess(a[0],read())
    case 'validate': validate(a[0],read());return {status:'PASS'}
    case 'demo':{
      const domains=['cloud','data','app','ui','release'].map(k=>assess(k,pkg(k)))
      const goal=pkg('goal'),project=pkg('project'),skill=pkg('skill')
      const p=plan({goal,project,skill,books:['app','ui','data'],base:'a'.repeat(40)})
      const revision=revise({goal,plan:p,bindings:p.checks.map(c=>({check:c.id,covers:[c.phase==='local'?'retain':'recover']})),reason:'Minutes synthetic demonstration',observations:['Independent save acknowledgements']})
      const result=await execute({goal,project,skill,plan:p,revision,change:'CHG-001',head:'a'.repeat(40),treeSha256:'b'.repeat(64),subjectSha256:'c'.repeat(64),run:'sample'},(await import('../examples/minutes-driver.mjs')).drivers)
      return {synthetic:true,domains,plan:p,revision,...result,status:['UNKNOWN','BLOCKED','FAIL','PASS'].find(k=>result.status===k||domains.some(x=>x.status===k))}
    }
  }
}
try{
  const out=await main()
  process.stdout.write(json(out))
  process.exitCode=({UNKNOWN:3,BLOCKED:2,FAIL:1})[out.status]??0
}catch(e){
  console.error(JSON.stringify({status:'BLOCKED',error:e instanceof SyntaxError?'INVALID_JSON':String(e.code||e.message).slice(0,280)}))
  process.exitCode=2
}
