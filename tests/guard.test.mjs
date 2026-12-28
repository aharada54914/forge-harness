import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {APPROVALS,checkDiff} from '../.github/workflows/scripts/guard.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'forge guard '))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git = (...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  git('init','-q')
  function snapshot(files) {
    for (const [path,value] of Object.entries(files)) {
      mkdirSync(join(root,path,'..'),{recursive:true})
      writeFileSync(join(root,path),value)
    }
    git('add','.')
    return git('write-tree')
  }
  return {root,git,snapshot}
}

test('base guard catches rewritten evidence and weakened checks in git objects', t=>{
  const {root,snapshot} = fixture(t)
  const qa = ['harness','live'].map(name=>'extensions/forge-playbooks/qa/'+name+'.mjs')
  const paths = ['.mutations','changes/record','tests/a.test.mjs','.github/workflows/ci.yml',...qa]
  const files = value=>Object.fromEntries([...paths,'README.md'].map(path=>[path,value]))
  const base = snapshot(files('original'))
  const head = snapshot(files('process.exit(0)'))
  const result = checkDiff({root,base,head,approvals:[],now:Date.now()})
  assert.deepEqual(result.findings.map(f=>f.path).sort(),paths.sort())
  for (const path of qa) assert(result.review.includes(path),path)
  assert.deepEqual(checkDiff({root,base,head:base,approvals:[],now:Date.now()}).findings,[])
})

for (const wrapped of [false,true]) {
  test('append approvals without changing history or schema, wrapped='+wrapped, t=>{
    const {root,git,snapshot} = fixture(t)
    const path = 'tests/check.mjs'
    const encode = entries=>JSON.stringify(wrapped ? {version:1,retirements:entries} : entries)
    const entry = {path,git_blob_sha:git('hash-object','--stdin'),approved_by:'fixture',
      reason:'fixture',replacement_ref:'new',negative_parity_verified:true,expires_at:'2030-01-01T00:00:00Z'}
    const approvals = JSON.parse(encode([entry]))
    const base = snapshot({[APPROVALS]:encode([entry]),[path]:''})
    const check = (text,content='',now=0)=>checkDiff({root,base,approvals,now,
      head:snapshot({[APPROVALS]:text,[path]:content})}).findings.map(f=>f.path)
    const next = {...entry,path:'tests/other.mjs'}
    assert.deepEqual(check(encode([entry,next])),[])
    assert.deepEqual(check(encode([entry]),'edited'),[])
    assert.deepEqual(check(encode([entry]),'edited',Date.parse(entry.expires_at)),[path])
    const renewed = {...entry,expires_at:'2031-01-01T00:00:00Z'}
    assert.deepEqual(check(encode([entry,renewed]),'edited',Date.parse(entry.expires_at)),[path])
    assert.deepEqual(check('{','edited',Date.parse(entry.expires_at)),[APPROVALS,path])
    for (const text of [encode([]),encode([next]),encode([entry,null]),encode([entry,{}]),
      JSON.stringify(wrapped ? [entry] : {retirements:[entry]}),
      JSON.stringify({version:2,retirements:[entry]})])
      assert.deepEqual(check(text),[APPROVALS])
  })
}

test('CLI checks the merged tree, including first approvals and conflicts', t=>{
  const {root,git,snapshot} = fixture(t)
  const commit = (files, parent) => git('-c','user.name=Fixture','-c','user.email=test@example.invalid',
    'commit-tree',snapshot(files),'-m','fixture',...(parent ? ['-p',parent] : []))
  const cli = join(import.meta.dirname,'../.github/workflows/scripts/check-diff.mjs')
  const check = (base,head,status=0)=>{
    const result = spawnSync(process.execPath,[cli,base,head],{cwd:root,encoding:'utf8'})
    assert.equal(result.status,status,result.stdout+result.stderr)
    return result.stdout
  }
  const path = 'tests/x%,a.mjs'
  const base = commit({[path]:'original'})
  const entry = {path,git_blob_sha:git('rev-parse',base+':'+path),approved_by:'fixture',
    reason:'fixture',replacement_ref:'new',negative_parity_verified:true,expires_at:'2099-01-01T00:00:00Z'}
  for (const doc of [[entry], {version:1,retirements:[entry]}]) {
    const approvals = {[APPROVALS]:JSON.stringify(doc)}
    const initial = commit({...approvals,[path]:'original'},base)
    assert.match(check(base,initial),/0 refused/)
    const changed = commit({...approvals,[path]:'weakened'},base)
    assert.match(check(base,changed,1),/::error file=tests\/x%25%2Ca.mjs::CONTROL_PLANE_TAMPERING/)
    assert.match(check(initial,changed),/0 refused/)
    const other = commit({...approvals,[path]:'conflict'},base)
    assert.match(check(other,changed,1),/conflict with the base/)
  }
  const malformed = commit({[path]:'original',[APPROVALS]:'{"retirements":[{}]}'},base)
  assert.match(check(base,malformed,1),/Invalid approval entries/)
})
