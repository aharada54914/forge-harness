import {unlinkSync,readFileSync,lstatSync,realpathSync,renameSync,writeFileSync,mkdirSync,mkdtempSync,readdirSync} from 'node:fs'
import {resolve,join,relative,sep,isAbsolute} from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {draft,maintain,validate,renderSkill,renderFeature,renderFeatureIndex,json} from './index.mjs'

export const HOST_SKILL_ROOTS=[['.cursor','skills'],['.claude','skills'],['.agents','skills'],['.github','skills']]

function hostFiles(skill){
  const files=new Map([['SKILL.md',renderSkill(skill)],['features/README.md',renderFeatureIndex(skill)]])
  for(const scenario of skill.scenarios) files.set('features/'+scenario.id+'.md',renderFeature(skill,scenario.id))
  return files
}

function hostWritable(path,content,previous){
  const current=lstatSync(path,{throwIfNoEntry:false})
  if(!current)return
  if(!current.isFile())throw Error('HOST_SKILL_EXISTS')
  const body=readFileSync(path,'utf8')
  if(body===content)return
  if(typeof previous==='string'&&body===previous)return
  throw Error('HOST_SKILL_EXISTS')
}

function writeHost(path,content,previous){
  hostWritable(path,content,previous)
  const current=lstatSync(path,{throwIfNoEntry:false})
  if(current){
    if(readFileSync(path,'utf8')===content)return
    writeFileSync(path,content)
    return
  }
  writeFileSync(path,content,{flag:'wx'})
}

function preflightDir(root,...parts){
  let target=realpathSync.native(root)
  for(const name of parts){
    target=join(target,name)
    const stat=lstatSync(target,{throwIfNoEntry:false})
    if(!stat)return null
    if(!stat.isDirectory()||realpathSync.native(target)!==target)throw Error('UNSAFE_DIRECTORY')
  }
  return target
}

function preflightHostSkill(root,app,skill,previousSkill=null){
  const next=hostFiles(skill)
  const prior=previousSkill?hostFiles(previousSkill):null
  for(const parts of HOST_SKILL_ROOTS){
    const folder=preflightDir(root,...parts,'verify-'+app)
    if(!folder)continue
    const features=preflightDir(folder,'features')
    for(const [rel,content] of next){
      if(rel.startsWith('features/')&&!features)continue
      hostWritable(join(folder,rel),content,prior?.get(rel)??null)
    }
  }
}

export function publishHostSkill(root,app,skill,previousSkill=null){
  preflightHostSkill(root,app,skill,previousSkill)
  const published=[]
  const next=hostFiles(skill)
  const prior=previousSkill?hostFiles(previousSkill):null
  for(const parts of HOST_SKILL_ROOTS){
    const folder=dir(root,...parts,'verify-'+app)
    dir(folder,'features')
    for(const [rel,content] of next) writeHost(join(folder,rel),content,prior?.get(rel)??null)
    published.push(parts.join('/')+'/verify-'+app)
  }
  return published
}

export function discoverVerificationSkills(root){
  const found=[]
  for(const parts of HOST_SKILL_ROOTS){
    const base=join(root,...parts)
    if(!lstatSync(base,{throwIfNoEntry:false}))continue
    for(const name of readdirSync(base)){
      if(!/^verify-[a-z][a-z0-9-]{0,62}$/.test(name))continue
      const skill=join(base,name,'SKILL.md')
      const features=join(base,name,'features')
      if(!lstatSync(skill,{throwIfNoEntry:false})||!lstatSync(features,{throwIfNoEntry:false}))continue
      const body=readFileSync(skill,'utf8')
      if(body.includes('## Launch')&&body.includes('## Drive'))found.push(parts.join('/')+'/'+name)
    }
  }
  return found
}

const digest=x=>createHash('sha256').update(json(x)).digest('hex')
function dir(root,...parts){
  let target=realpathSync.native(root)
  for(const name of parts){
    target=join(target,name)
    if(!lstatSync(target,{throwIfNoEntry:false}))mkdirSync(target)
    if(realpathSync.native(target)!==target||!lstatSync(target).isDirectory())throw Error('UNSAFE_DIRECTORY')
  }
  return target
}
export function local(root,name){
  const base=realpathSync.native(root),file=resolve(base,name),rel=relative(base,file)
  if(!rel||isAbsolute(rel)||rel.split(sep).some(k=>k==='..'||k==='.git'||k.startsWith('.env'))||realpathSync.native(file)!==file)throw Error('UNSAFE_INPUT')
  const s=lstatSync(file)
  if(!s.isFile()||s.nlink!==1||s.size>4*1024*1024)throw Error('INVALID_INPUT')
  return JSON.parse(readFileSync(file,'utf8'))
}
export function generate(root,app,{refresh=false,write=false,paths=[]}={}){
  if(!/^[a-z][a-z0-9-]{0,62}$/.test(app??''))throw Error('INVALID_APP')
  const {project,skill:generated}=draft(root,app)
  const overrides=join('.forge-pb','overrides',app+'.json')
  if(lstatSync(join(root,overrides),{throwIfNoEntry:false})){
    const map=local(root,overrides)
    if(!map||typeof map!=='object'||Array.isArray(map))throw Error('INVALID_OVERRIDES')
    for(const [id,entry] of Object.entries(map)){
      const target=project.drivers.find(x=>x.id===id)
      if(!target||!entry||typeof entry!=='object'||Array.isArray(entry)||
         Object.keys(entry).some(k=>!['runner','env'].includes(k)))throw Error('INVALID_DRIVER_OVERRIDE')
      Object.assign(target,entry)
    }
  }
  validate('project',project);validate('skill',generated)
  const folder=join('.forge-pb','skills',app)
  const pointer=join(folder,'current.json')
  let result={skill:generated,conflicts:[],reverify:generated.scenarios.map(x=>x.id)}
  let prior=null, priorSkill=null, priorPublished=null
  if(refresh){
    prior=local(root,pointer)
    if(!/^[a-f0-9]{64}$/.test(prior.version))throw Error('INVALID_VERSION')
    const f=join(folder,prior.version)
    const base=validate('skill',local(root,join(f,'generated.json')))
    const ours=validate('skill',local(root,join(f,'skill.json')))
    priorPublished=ours
    priorSkill=digest(ours)
    const oldProject=validate('project',local(root,join(f,'project.json')))
    if(digest(base)!==prior.base||digest(oldProject)!==prior.project)throw Error('BASE_CHANGED')
    result=maintain(base,ours,generated,paths)
    if(digest(ours)!==prior.skill||digest(project)!==prior.project)result.reverify=result.skill.scenarios.map(x=>x.id)
  }
  const skill=validate('skill',result.skill)
  const version=digest({generated,skill,project})
  const out={...result,project,version,status:result.conflicts.length?'BLOCKED':'DRAFT',written:false,deliverable:false}
  if(result.conflicts.length||!write)return out
  const location=dir(root,'.forge-pb','skills',app)
  const lock=join(location,'write.lock')
  writeFileSync(lock,randomUUID(),{flag:'wx'})
  try{
    if(!refresh&&lstatSync(join(root,pointer),{throwIfNoEntry:false}))throw Error('EXISTS_USE_REFRESH')
    if(refresh&&(digest(local(root,pointer))!==digest(prior)||digest(local(root,join(folder,prior.version,'skill.json')))!==priorSkill))throw Error('STALE')
    preflightHostSkill(root,app,skill,priorPublished)
    const files={'project.json':json(project),'generated.json':json(generated),'skill.json':json(skill),'SKILL.md':renderSkill(skill)}
    const target=join(location,version)
    if(lstatSync(target,{throwIfNoEntry:false})){
      dir(location,version)
      for(const [name,content] of Object.entries(files)){
        const path=join(target,name)
        if(!lstatSync(path).isFile()||readFileSync(path,'utf8')!==content)throw Error('VERSION_CONFLICT')
      }
    }else{
      const staging=mkdtempSync(join(location,'stage-'))
      for(const [name,content] of Object.entries(files))writeFileSync(join(staging,name),content,{flag:'wx'})
      renameSync(staging,target)
    }
    out.published=publishHostSkill(root,app,skill,priorPublished)
    const next={version,base:digest(generated),project:digest(project),skill:digest(skill)}
    if(digest(next)!==digest(prior)){
      const tmp=join(location,'current-'+randomUUID())
      writeFileSync(tmp,json(next),{flag:'wx'})
      renameSync(tmp,join(root,pointer));out.written=true
    }
    out.folder=join(folder,version)
    out.deliverable=false
    return out
  }finally{unlinkSync(lock)}
}
