import {opendirSync, lstatSync, openSync, readSync, closeSync, fstatSync, constants} from 'node:fs'
import {join, resolve, matchesGlob} from 'node:path'
import {isDeepStrictEqual as same} from 'node:util'

const skip = /^(node_modules|dist|target|build|out|obj|bin-debug|coverage|vendor|venv|__pycache__|tmp|temp|logs|cache|generated|artifacts|reports)$/i
const privateName = /(?:^|[._-])(?:env|secrets?|tokens?|keys?|credentials?|passwords?|passwd|authinfo|kubeconfig|id_rsa|id_ed25519|private|vault|keystore|pem|pfx|p12|tfstate|crt|cer|der)(?:$|[._-])/i
const validId = /^[a-z][a-z0-9.-]{0,79}$/
const source = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_.\/ -]{0,199}$/u
const testFile = /(?:^|\/)(?:tests?|e2e|specs?|__tests__)\/|(?:^|[./_-])(?:spec|test|cy)(?:[._-]|$)/i
const markers = {
  web: /\.(?:jsx|tsx|vue|svelte|html?|astro|css|scss)$|(?:^|\/)(?:vite|next|playwright|cypress)\.config\.[cm]?[jt]s$/i,
  api: /(?:^|\/)(?:api|routes?|controllers?|openapi|swagger|server|graphql)(?:[.\/_-]|$)|\.graphql$/i,
  job: /(?:^|\/)(?:jobs?|workers?|batch|cron|consumers?|queues?|functions?)(?:[.\/_-]|$)/i,
  sql: /\.(?:sql|prisma|sqlproj)$|(?:^|\/)(?:migrations?|liquibase|flyway|alembic)(?:[.\/_-]|$)/i,
  iac: /\.(?:bicep|bicepparam|tf|tfvars\.example|cdk\.[jt]s)$|(?:^|\/)(?:cdk\.json|cloudformation|k8s|kubernetes|pulumi|terraform)(?:[.\/_-]|$)/i,
  powerapps: /(?:\.msapp|\.pa\.ya?ml|canvasmanifest\.json|\.powerapps\.ya?ml)$|(?:^|\/)canvasapps?\//i,
  device: /(?:^|\/)(?:ios|android|androidmanifest\.xml|appium|xcodeproj)(?:[.\/_-]|$)|\.(?:swift|xcodeproj|kt)$/i,
  integration: /(?:^|\/)(?:integrations?|connectors?|webhooks?|sharepoint|adapters?)(?:[.\/_-]|$)/i,
  release: /(?:^|\/)(?:azure-pipelines|deploy|rollout|release|jenkinsfile|dockerfile)(?:[.\/_-]|$)/i
}
const packages = {
  web:['react','vue','next','@angular/core','svelte'],
  api:['express','fastify','koa','@nestjs/core','hono'],
  job:['bullmq','node-cron','@azure/functions'],
  sql:['pg','mssql','mysql2','@prisma/client','better-sqlite3'],
  iac:['aws-cdk-lib','@pulumi/pulumi'],
  device:['react-native','expo']
}
const books={web:'ui',api:'app',job:'app',sql:'data',iac:'cloud',powerapps:'ui',device:'ui',integration:'app',release:'release'}
const entriesLimit=6000, packageLimit=32, packageSize=131072
const sorted = a=>[...a].sort()

// Read manifest keys only. Never return command text, package data or file contents.
function packageHints(path) {
  const fd=openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const st=fstatSync(fd)
    if(!st.isFile() || st.nlink!==1 || st.size>packageSize) return null
    const bytes=Buffer.alloc(st.size)
    if(readSync(fd,bytes,0,st.size,0)!==st.size) return null
    const meta=JSON.parse(bytes.toString())
    const names=new Set([meta?.dependencies,meta?.devDependencies].flatMap(o=>Object.keys(o??{})))
    const surfaces=Object.keys(packages).filter(s=>packages[s].some(k=>names.has(k)))
    return {surfaces, cli:typeof meta?.bin==='string'||(meta?.bin!=null&&typeof meta.bin==='object'&&Object.keys(meta.bin).length>0),
      test:typeof meta?.scripts?.test==='string' && meta.scripts.test.trim().length>0}
  } finally { closeSync(fd) }
}

export function inspect(root) {
  const dir=resolve(root)
  if(!lstatSync(dir).isDirectory()) throw Error('INVALID_ROOT')
  const paths=[], tests=new Set(), hints=new Map(), cliPackages=[]
  let truncated=false,ignored=0, entries=0, manifests=0, ci=false
  function visit(folder,depth){
    const handle=opendirSync(join(dir,folder))
    try {
      for(let item; (item=handle.readSync())!==null;){
        if(++entries>entriesLimit){truncated=true;break}
        const name=item.name, path=folder?folder+'/'+name:name
        if(item.isSymbolicLink() || privateName.test(name) || skip.test(name) ||
          (name.startsWith('.') && path!=='.github' && path!=='.gitlab-ci.yml')){
          ignored++;continue
        }
        if(item.isDirectory()){
          if(depth>=12){truncated=true;continue}
          visit(path,depth+1)
          if(entries>entriesLimit) break
        } else if(item.isFile()){
          if(/^(?:\.github\/workflows\/.*\.ya?ml|\.gitlab-ci\.yml)$/i.test(path)){ci=true;continue}
          // Saved observations such as evidence/route.json describe a run, not an API.
          if(/(?:^|\/)evidence\/.*\.(?:jsonl?|txt|log)$/i.test(path)){ignored++;continue}
          if(!source.test(path)){ignored++;continue}
          paths.push(path)
          if(testFile.test(path))tests.add(path)
          if(name==='package.json'){
            if(++manifests>packageLimit){truncated=true;continue}
            let meta
            try{meta=packageHints(join(dir,path))}catch{meta=null}
            if(!meta){truncated=true;continue}
            if(meta.test)tests.add(path)
            if(meta.cli)cliPackages.push(path)
            hints.set(path,meta.surfaces)
          }
        }
      }
    } finally { handle.closeSync() }
  }
  visit('',0)
  paths.sort()
  const signals={}
  for(const [s,re] of Object.entries(markers)){
    const matches=paths.filter(p=>re.test(p)||hints.get(p)?.includes(s))
    if(matches.length)signals[s]=matches
  }
  const cliOnly=!signals.job&&cliPackages.length>0
  if(cliOnly)signals.job=cliPackages
  const surfaces=Object.keys(signals).filter(s=>s!=='release')
  return {paths,surfaces,tests:sorted(tests),signals,cliOnly,ci,truncated,ignored}
}

// Candidate probes have no execution privileges. A project maps IDs to its own drivers.
const candidates={
  web:['journey','primary-task','browser','complete-task','seeded-user','task-completed',true,'lost-input','hide-main-action'],
  api:['contract','accepted-once','api-probe','request-twice','same-request-id','effects',1,'duplicate-write','repeat-write'],
  cli:['usage','help-exit','cli-probe','show-usage','empty-workspace','exit-code',0,'workspace-write','bad-exit'],
  job:['retry','resume-once','job-probe','restart-after-ack','pending-job','completed-jobs',1,'duplicate-job','duplicate-delivery'],
  sql:['integrity','data-preserved','sql-probe','migrate-and-resume','seeded-db','lost-rows',0,'partial-copy','drop-row'],
  iac:['preview','preserve-resources','plan-reader','compare-plans','managed-stack','unplanned-replacements',0,'apply','replace-resource'],
  powerapps:['recover','input-preserved','device-test','retry-after-timeout','unsaved-form','input-retained',true,'lost-input','clear-input'],
  device:['interaction','main-action-reachable','device-test','exercise-main-action','mobile-screen','reachable',true,'hidden-action','obscure-action'],
  integration:['timeout','reconcile-first','integration-probe','resume-after-timeout','ack-lost','effects',1,'duplicate-call','replay-before-lookup'],
  release:['promotion','same-artifact','release-reader','compare-artifacts','candidate-build','same-artifact',true,'production-write','switch-artifact']
}
export function draft(root,app){
  if(typeof app!=='string'||!validId.test(app))throw Error('INVALID_APP')
  const {surfaces,signals,cliOnly,ci,truncated,tests}=inspect(root)
  if(truncated||!surfaces.length) throw Error('NEEDS_SCOPE')
  const sources=surfaces.flatMap(s=>signals[s])
  if(ci||signals.release||new Set(surfaces.map(s=>books[s])).size>1){
    signals.release??=sorted(new Set(sources))
  }
  const drivers=[],scenarios=[], routes=new Map(), owners=new Map()
  for(const [surface,refs] of Object.entries(signals)){
    const book=books[surface]
    for(const ref of refs){
      if(!owners.has(ref))owners.set(ref,new Set())
      owners.get(ref).add(book)
    }
    const [kind,rule,runner,action,fixture,probe,value,forbidden,negativeControl]=candidates[surface==='job'&&cliOnly?'cli':surface]
    const id=surface+'.'+kind, driver='driver.'+surface
    const preview=['powerapps','device','iac','release'].includes(surface)
    drivers.push({id:driver,phase:preview?'preview':'local',runner,env:preview?'staging':'sandbox'})
    // Keep unclassified tests local to their package. Match explicit surface tests first.
    const linkedTests=tests.filter(t=>{
      if(markers[surface].test(t))return true
      if(Object.values(markers).some(re=>re.test(t))) return false
      const prefix=t.split('/')[0]
      return !t.includes('/')||/^(?:test|tests|spec|e2e|__tests__)$/i.test(prefix)||
        refs.some(ref=>ref.startsWith(prefix+'/'))
    })
    const references=sorted(new Set([...refs,...linkedTests]))
    scenarios.push({id,feature:surface,requirement:surface+'.'+rule,source:references,
      role:'tester',preconditions:['専用の隔離環境と合成データを使用する。'],
      steps:[{action,fixture}],assertions:[{probe,op:'eq',value}],forbidden:[forbidden],
      driver,cleanup:'remove-test-records',evidence:['state-digest','redacted-events'],negativeControl})
    if(!routes.has(book))routes.set(book,[])
    routes.get(book).push(id)
  }
  return {project:{schema:'forge-pb/project/v1',app,surfaces,drivers,
    owners:[...owners].map(([glob,b])=>({glob,books:sorted(b)})),
    routes:[...routes].map(([book,scenarios])=>({book,scenarios}))},
    skill:{schema:'forge-pb/skill/v1',app,scenarios}}
}

function index(doc){
  if(doc?.schema!=='forge-pb/skill/v1'||typeof doc.app!=='string'||!validId.test(doc.app)||!Array.isArray(doc.scenarios)) throw Error('INVALID_SKILL')
  const byId=new Map()
  for(const s of doc.scenarios){
    if(typeof s?.id!=='string'||!validId.test(s.id)||byId.has(s.id))throw Error('INVALID_OR_DUPLICATE_ID')
    byId.set(s.id,s)
  }
  return byId
}

function preserves(k,prev,next){
  if(['requirement','role','negativeControl','cleanup','feature'].includes(k)) return same(prev,next)
  if(['forbidden','preconditions','evidence'].includes(k))return Array.isArray(next)&&prev.every(x=>next.includes(x))
  if(k!=='assertions')return true
  return Array.isArray(next)&&prev.every(a=>next.some(b=>{
    if(same(a,b))return true
    if(a.probe!==b.probe||a.op!==b.op||!Number.isSafeInteger(a.value)||!Number.isSafeInteger(b.value))return false
    return (a.op==='gte'&&b.value>a.value)||(a.op==='lte'&&b.value<a.value)
  }))
}

export function maintain(base,ours,theirs,changedPaths=[]){
  const [prior,local,generated]=[base,ours,theirs].map(index)
  if(base.app!==ours.app||base.app!==theirs.app)throw Error('APP_MISMATCH')
  const scenarios=[],conflicts=[],reverify=new Set()
  const ids=new Set([...local.keys(),...prior.keys(),...generated.keys()])
  for(const id of ids){
    const before=prior.get(id),mine=local.get(id),next=generated.get(id)
    let item
    if(!before){
      item=mine??next
      if(mine&&next&&!same(mine,next))conflicts.push(id+':add/add')
      reverify.add(id)
    }else if(!mine||!next){
      item=before
      conflicts.push(id+':delete')
      reverify.add(id)
      if(mine){
        item={...before}
        for(const key of Object.keys(before)){
          if(Object.hasOwn(mine,key)&&preserves(key,before[key],mine[key]))item[key]=mine[key]
        }
      }
    }else{
      item={...before}
      for(const key of Object.keys(before)){
        const old=before[key], a=mine[key], b=next[key]
        const okA=Object.hasOwn(mine,key)&&preserves(key,old,a)
        const okB=Object.hasOwn(next,key)&&preserves(key,old,b)
        if(!okA||!okB||(!same(a,b)&&!same(a,old)&&!same(b,old))){
          conflicts.push(id+':'+key)
          if(okA)item[key]=a
          reverify.add(id)
        }else{
          item[key]=same(a,old)?b:a
        }
      }
      if(!same(item,before))reverify.add(id)
    }
    if(changedPaths.some(p=>item.source.some(pattern=>matchesGlob(p,pattern))))reverify.add(id)
    scenarios.push(item)
  }
  return {skill:structuredClone({...ours,scenarios}),conflicts,reverify:sorted(reverify)}
}

export function renderSkill(skill){
  const rows=index(skill)
  const features=sorted(rows.keys())
  const out=['---','name: verify-'+skill.app,'description: Drive '+skill.app+' the way a user does and capture evidence.','---','',
    '# Verify '+skill.app,'',
    'This skill is a draft until Launch, Doctor, Drive of one mapped feature, Evidence and Cleanup have run once and the evidence still exists after cleanup.','',
    '## Launch','',
    'Start '+skill.app+' with the project documented local command. Ready means a usable state, not only a live process. Tear down only the instance this run started.','',
    '## Doctor','',
    'Run one read-only check: process or fixture is up, the expected build is in use, and this run owns the instance.','',
    '## Drive','',
    'Drive one mapped feature from features/ using the project harness. Prefer stable handles over coordinates.','',
    '| Scenario | Requirement | Driver | Probe |','|---|---|---|---|']
  for(const id of features){
    const s=rows.get(id)
    const cells=[id,s.requirement,s.driver,...s.assertions.map(a=>a.probe)]
    if(cells.some(x=>typeof x!=='string'||!validId.test(x)))throw Error('INVALID_SKILL_LABEL')
    out.push('| '+[id,s.requirement,s.driver,cells.slice(3).join(', ')].join(' | ')+' |')
  }
  out.push('','## Evidence','',
    'Record the action and the resulting state. Keep proof artifacts in a named location that Cleanup does not delete.','',
    '## Cleanup','',
    'Stop only instances this run started. Never kill by process name. Never delete evidence.','',
    '## Helpers','',
    'No helper script ships with this draft. If a later edit adds one, make it executable and show the invocation here.','',
    '## Features','')
  for(const id of features) out.push('- ['+id+'](features/'+id+'.md)')
  return out.join('\n')+'\n'
}

export function renderFeature(skill,id){
  const s=index(skill).get(id)
  if(!s)throw Error('INVALID_OR_DUPLICATE_ID')
  return ['# '+id,'',
    s.feature+' for '+skill.app+'.','',
    '## Sub-features','',
    '- '+id+': '+s.requirement,'',
    '### Smoke','',
    '- Open the '+s.feature+' entry and confirm it loads without error and the primary control is present.','',
    '### Journey','',
    '- Drive the mapped user journey to completion and observe '+s.assertions.map(a=>a.probe).join(', ')+'.','',
    '### Failure and recovery','',
    '- Exercise '+s.negativeControl+' and confirm rejection or recovery without weakening the journey.','',
    '## How to get to it (user POV)','',
    '- Use the project surface named by '+s.feature+'.','',
    '## Driving it with '+s.driver,'',
    'Preconditions: isolated fixture and synthetic data.','',
    '- Run '+s.steps[0].action+' with '+s.steps[0].fixture+' and observe '+s.assertions.map(a=>a.probe).join(', ')+'.','',
    '## Gotchas','',
    '- A generated draft is unverified until this journey has been driven once.',
    '- Do not weaken the journey to make it pass.',
    ''].join('\n')
}

export function renderFeatureIndex(skill){
  const ids=sorted(index(skill).keys())
  return ['# '+skill.app+' verification map','',
    'Read this index before driving the app, then use the matching feature file.','',
    '## Features','',
    ...ids.map(id=>'- ['+id+'](./'+id+'.md)'),
    ''].join('\n')
}
