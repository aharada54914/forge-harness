import {linkSync,rmSync,unlinkSync,readFileSync,lstatSync,realpathSync,renameSync,writeFileSync,mkdirSync,mkdtempSync,readdirSync} from 'node:fs'
import {basename,dirname,resolve,join,relative,sep,isAbsolute} from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {draft,maintain,validate,renderSkill,renderFeature,renderFeatureIndex,json} from './index.mjs'

export const HOST_SKILL_ROOTS=[['.cursor','skills'],['.claude','skills'],['.agents','skills'],['.github','skills']]

function hostFiles(skill){
  const files=new Map([['SKILL.md',renderSkill(skill)],['features/README.md',renderFeatureIndex(skill)]])
  for(const scenario of skill.scenarios) files.set('features/'+scenario.id+'.md',renderFeature(skill,scenario.id))
  return files
}

function hostState(path,content,previous){
  const current=lstatSync(path,{throwIfNoEntry:false})
  if(!current)return 'missing'
  if(current.isFile()&&current.nlink===1){
    const body=readFileSync(path,'utf8')
    if(body===content)return 'ready'
    if(body===previous)return 'replace'
  }
  throw Error('HOST_SKILL_EXISTS')
}

function publishFile(path,content,check){
  const parent=dirname(path)
  const stage=mkdtempSync(join(parent,'.publish-'))
  const tmp=join(stage,basename(path))
  let committed=false
  try{
    const mode=lstatSync(path,{throwIfNoEntry:false})?.mode
    writeFileSync(tmp,content,{flag:'wx',mode})
    if(realpathSync.native(tmp)!==tmp)throw Error('UNSAFE_DIRECTORY')
    if(readFileSync(tmp,'utf8')!==content)throw Error('STAGED_CONTENT_MISMATCH')
    const action=check()
    if(action==='replace')renameSync(tmp,path)
    // An exclusive link also protects a new file created since preflight.
    if(action==='missing')linkSync(tmp,path)
    committed=action==='replace'||action==='missing'
  }finally{
    try{rmSync(stage,{recursive:true,force:true})}
    catch(error){
      if(!committed)throw error
      throw new PublishedFileCleanup(stage,error)
    }
  }
}

class PublishedFileCleanup extends Error {
  constructor(stage,error){
    super('STAGE_CLEANUP_REQUIRED '+stage,{cause:error})
    this.stage=stage
  }
}

class IncompletePublication extends Error {
  constructor(target,error){
    super('PUBLISH_INCOMPLETE '+target+' '+(error.code||error.message),{cause:error})
  }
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
      hostState(join(folder,rel),content,prior?.get(rel)??null)
    }
  }
}

export function publishHostSkill(root,app,skill,previousSkill=null){
  preflightHostSkill(root,app,skill,previousSkill)
  const published=[]
  const next=hostFiles(skill)
  const prior=previousSkill?hostFiles(previousSkill):null
  for(const parts of HOST_SKILL_ROOTS){
    const target=parts.join('/')+'/verify-'+app
    try{
      const folder=dir(root,...parts,'verify-'+app)
      dir(folder,'features')
      for(const [rel,content] of next){
        const path=join(folder,rel)
        const check=()=>hostState(path,content,prior?.get(rel))
        if(check()!=='ready')publishFile(path,content,check)
      }
    }catch(error){throw new IncompletePublication(target,error)}
    published.push(target)
  }
  return published
}

function verifyHosts(root,app,skill){
  const next=hostFiles(skill)
  for(const parts of HOST_SKILL_ROOTS){
    try{
      const folder=preflightDir(root,...parts,'verify-'+app)
      if(!folder||!preflightDir(folder,'features'))throw Error('MISSING_DIRECTORY')
      for(const [rel,content] of next){
        if(hostState(join(folder,rel),content)!=='ready')throw Error('MISSING_HOST_FILE')
      }
    }catch(error){throw new IncompletePublication(parts.join('/')+'/verify-'+app,error)}
  }
}

export function discoverVerificationSkills(root){
  const found=[]
  for(const parts of HOST_SKILL_ROOTS){
    const base=preflightDir(root,...parts)
    if(!base)continue
    for(const name of readdirSync(base)){
      if(!/^verify(?:-[a-z][a-z0-9-]{0,62})?$/.test(name))continue
      if(!lstatSync(join(base,name)).isDirectory())continue
      const skill=join(base,name,'SKILL.md')
      const features=join(base,name,'features')
      if(!lstatSync(skill,{throwIfNoEntry:false})?.isFile()||!lstatSync(features,{throwIfNoEntry:false})?.isDirectory())continue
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
  preflightHostSkill(root,app,skill,priorPublished)
  const location=dir(root,'.forge-pb','skills',app)
  const lock=join(location,'write.lock')
  writeFileSync(lock,randomUUID(),{flag:'wx'})
  try{
    function checkBase(){
      if(!refresh&&lstatSync(join(root,pointer),{throwIfNoEntry:false}))throw Error('EXISTS_USE_REFRESH')
      if(refresh&&(digest(local(root,pointer))!==digest(prior)||digest(local(root,join(folder,prior.version,'skill.json')))!==priorSkill))throw Error('STALE')
    }
    checkBase()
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
      try{
        publishFile(join(location,'current.json'),json(next),()=>{
          verifyHosts(root,app,skill)
          checkBase()
          return refresh?'replace':'missing'
        })
      }catch(error){
        if(error instanceof IncompletePublication)throw error
        if(!(error instanceof PublishedFileCleanup))throw new IncompletePublication(pointer,error)
        out.cleanupRequired={stage:error.stage,reason:error.cause.code||error.cause.message}
      }
      out.written=true
    }else verifyHosts(root,app,skill)
    out.folder=join(folder,version)
    out.deliverable=false
    return out
  }finally{unlinkSync(lock)}
}
